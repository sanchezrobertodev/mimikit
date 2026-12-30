//! Windows companion for a single trusted, self-contained canvas. No Tauri runtime or IPC bridge.
use std::{
    cell::Cell,
    error::Error,
    io::{self, Read, Write},
    path::Path,
    sync::mpsc,
};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use webview2_com::{
    CallDevToolsProtocolMethodCompletedHandler, LaunchingExternalUriSchemeEventHandler,
    Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler, NavigationStartingEventHandler,
    WebResourceRequestedEventHandler, take_pwstr, wait_with_pump,
};
use windows::core::{BOOL, HSTRING, Interface, PWSTR, w};
use wry::{
    NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows,
    WebViewExtWindows,
};

const LIMIT: usize = 1 << 20;
const WRAPPER: &str = r#"<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; worker-src 'none'; frame-src about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">
<meta http-equiv="x-dns-prefetch-control" content="off">
<style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0;overflow:hidden}</style>
<iframe sandbox="allow-scripts" allow="autoplay 'none'; camera 'none'; microphone 'none'; clipboard-read 'none'; clipboard-write 'none'" referrerpolicy="no-referrer" srcdoc=""#;

// srcdoc inherits the parent policy but has its own opaque origin. Encode once as a quoted attribute.
// Never concatenate document content into host script, even when the input contains closing tags.
fn wrapper(source: &str) -> Result<String, &'static str> {
    if source.len() > LIMIT || source.trim().is_empty() || source.contains('\0') {
        return Err("invalid document");
    }
    let mut page = String::from(WRAPPER);
    // Also install the restrictions in the child itself. Initialization scripts
    // registered on the parent are not guaranteed to run in an opaque subframe.
    let guard = format!(
        r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'"><script>(()=>{{{ISOLATE}}})();</script>"#
    );
    for ch in guard.chars().chain(source.chars()) {
        match ch {
            '&' => page.push_str("&amp;"),
            '"' => page.push_str("&quot;"),
            '<' => page.push_str("&lt;"),
            '>' => page.push_str("&gt;"),
            _ => page.push(ch),
        }
    }
    page.push_str("\"></iframe>");
    // NavigateToString takes a NUL-terminated UTF-16 string with a 2 MiB limit.
    if page.len() > LIMIT * 2 || page.encode_utf16().count() >= LIMIT {
        return Err("encoded document too large");
    }
    Ok(page)
}

// WebRTC is not governed by connect-src. Remove its entry points in every new document before
// authored script runs. Do not expose file pickers or transfer clipboard data to this viewer.
const ISOLATE: &str = r#"
for (const key of ['RTCPeerConnection','webkitRTCPeerConnection','RTCIceTransport','WebTransport',
                   'showOpenFilePicker','showSaveFilePicker','showDirectoryPicker']) {
    Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false });
}
for (const name of ['paste','drop','dragstart']) addEventListener(name, e => {
    e.preventDefault(); e.stopImmediatePropagation();
}, true);
"#;

// Suppress speculative and background traffic in addition to the policy and request filter.
const BROWSER_ARGS: &str = concat!(
    "--disable-background-networking --disable-sync --dns-prefetch-disable --disable-preconnect ",
    "--disable-quic --force-webrtc-ip-handling-policy=disable_non_proxied_udp ",
    "--host-resolver-rules=\"MAP * ~NOTFOUND\" --autoplay-policy=user-gesture-required"
);

// Configure the blank view using fixed host commands only, with no debugging port.
fn configure(core: &ICoreWebView2, method: &'static str, params: &'static str) -> webview2_com::Result<()> {
    let core = core.clone();
    CallDevToolsProtocolMethodCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler)
                .map_err(Into::into)
        }),
        Box::new(|result, _| result),
    )
}

fn start(view: &WebView, directory: &Path, page: &str) -> Result<(), Box<dyn Error>> {
    let core = view.webview();
    let environment = view.environment();
    let (tx, rx) = mpsc::channel();
    let mut token = 0;
    // All COM objects and callbacks belong to the window's STA. Register them for this one view's
    // lifetime. Missing interfaces on older runtimes must fail initialization before navigation.
    unsafe {
        let mut folder = PWSTR::null();
        environment
            .cast::<ICoreWebView2Environment7>()?
            .UserDataFolder(&mut folder)?;
        let mut private = BOOL::default();
        core.cast::<ICoreWebView2_13>()?
            .Profile()?
            .IsInPrivateModeEnabled(&mut private)?;
        if Path::new(&take_pwstr(folder)).canonicalize()? != directory.canonicalize()? || !private.as_bool() {
            return Err("isolated profile unavailable".into());
        }
        view.controller()
            .cast::<ICoreWebView2Controller4>()?
            .SetAllowExternalDrop(false)?;
        let settings = core.Settings()?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetIsBuiltInErrorPageEnabled(false)?;
        settings
            .cast::<ICoreWebView2Settings4>()?
            .SetIsPasswordAutosaveEnabled(false)?;
        settings
            .cast::<ICoreWebView2Settings9>()?
            .SetIsNonClientRegionSupportEnabled(false)?;

        let blocked =
            environment.CreateWebResourceResponse(None, 403, w!("Forbidden"), w!("Cache-Control: no-store"))?;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    args.SetResponse(&blocked)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        core.cast::<ICoreWebView2_22>()?
            .AddWebResourceRequestedFilterWithRequestSourceKinds(
                w!("*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            )?;
        core.cast::<ICoreWebView2_18>()?.add_LaunchingExternalUriScheme(
            &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetCancel(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        // Wry handles the main document only. Permit just the companion's sole srcdoc child.
        let first = Cell::new(true);
        core.add_FrameNavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    let url = take_pwstr(uri);
                    let allow = url == "about:srcdoc" && first.replace(false);
                    args.SetCancel(!allow)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let mut success = BOOL::default();
                let loaded = args.is_some_and(|a| a.IsSuccess(&mut success).is_ok() && success.as_bool());
                let _ = tx.send(loaded);
                Ok(())
            })),
            &mut token,
        )?;
    }
    configure(
        &core,
        "Page.setInterceptFileChooserDialog",
        r#"{"enabled":true,"cancel":true}"#,
    )?;
    configure(
        &core,
        "Network.emulateNetworkConditions",
        r#"{"offline":true,"latency":0,"downloadThroughput":0,"uploadThroughput":0}"#,
    )?;
    view.load_html(page)?;
    if !wait_with_pump(rx)? {
        return Err("preview navigation failed".into());
    }
    Ok(())
}

pub fn run() -> Result<(), Box<dyn Error>> {
    let mut source = String::new();
    io::stdin().take(LIMIT as u64 + 1).read_to_string(&mut source)?;
    let page = wrapper(&source)?;
    let directory = std::env::current_dir()?;
    let mut context = WebContext::new(Some(directory.clone()));
    let mut events = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("Mimikit · Browser preview")
        .with_inner_size(LogicalSize::new(1150.0, 800.0))
        .with_resizable(true)
        .with_visible(false)
        .build(&events)?;
    let first = Cell::new(true);
    let view = WebViewBuilder::new_with_web_context(&mut context)
        .with_incognito(true)
        .with_additional_browser_args(BROWSER_ARGS)
        .with_devtools(false)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        .with_clipboard(false)
        .with_autoplay(false)
        .with_general_autofill_enabled(false)
        .with_back_forward_navigation_gestures(false)
        .with_permission_handler(|_| PermissionResponse::Deny)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        // NavigateToString reports the supplied document as a data URL on WebView2.
        // Only our first navigation is allowed, before any author code can run.
        .with_navigation_handler(move |url| {
            (url == "about:blank" || url.starts_with("data:text/html;")) && first.replace(false)
        })
        .with_initialization_script_for_main_only(ISOLATE, false)
        .build(&window)?;
    start(&view, &directory, &page)?;
    window.set_visible(true);
    io::stdout().write_all(b"READY\n")?;
    io::stdout().flush()?;
    events.run_return(|event, _, flow| {
        *flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested | WindowEvent::Destroyed,
            ..
        } = event
        {
            *flow = ControlFlow::Exit;
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_stays_in_one_opaque_frame() {
        let source = r#""</iframe><script>draw("&quot;")</script><canvas></canvas>"#;
        let page = wrapper(source).unwrap();
        assert_eq!(page.matches("<iframe").count(), 1);
        assert_eq!(page.matches("</iframe>").count(), 1);
        assert!(page.contains(r#"sandbox="allow-scripts""#));
        assert!(page.contains(r#"&quot;&lt;/iframe&gt;&lt;script&gt;draw(&quot;&amp;quot;&quot;)"#));
        assert!(page.find("RTCPeerConnection").unwrap() < page.find("draw(").unwrap());
        assert!(page.contains("default-src 'none'") && page.contains("connect-src 'none'"));
        assert!(!page.contains("<script>") && !page.contains("allow-same-origin"));
    }

    #[test]
    fn invalid_or_oversized_source_never_navigates() {
        for source in ["", "  ", "a\0b"] {
            assert!(wrapper(source).is_err());
        }
        assert!(wrapper(&"a".repeat(LIMIT + 1)).is_err());
        assert!(wrapper(&"&".repeat(LIMIT / 2)).is_err());
    }
}
