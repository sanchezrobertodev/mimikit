use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const TRAY: &str = "main-tray";
const SHOW: &str = "tray-show";
const QUIT: &str = "tray-quit";

#[derive(Default)]
pub struct SummonShortcut {
    active: Mutex<Option<Shortcut>>,
}

fn parse_binding(binding: &str) -> Result<Option<Shortcut>, &'static str> {
    if binding.is_empty() {
        return Ok(None);
    }
    let shortcut: Shortcut = binding.parse().map_err(|_| "invalid_shortcut")?;
    // A plain letter (including Shift + letter) would intercept typing in every app.
    if !shortcut.mods.intersects(Modifiers::CONTROL | Modifiers::ALT) {
        return Err("invalid_shortcut");
    }
    Ok(Some(shortcut))
}

#[tauri::command]
pub fn set_summon_shortcut(app: AppHandle, state: State<'_, SummonShortcut>, binding: String) -> Result<(), String> {
    let next = parse_binding(&binding)?;
    let mut active = state.active.lock().unwrap();
    if *active == next {
        return Ok(());
    }
    // Acquire the replacement first: a conflict must leave the working shortcut registered.
    let shortcuts = app.global_shortcut();
    let Some(next) = next else {
        if let Some(old) = *active {
            shortcuts.unregister(old).map_err(super::err)?;
            *active = None;
        }
        return Ok(());
    };
    shortcuts
        .on_shortcut(next, |app, _, event| {
            if event.state == ShortcutState::Pressed
                && let Err(error) = restore(app)
            {
                eprintln!("Summon Mimikit: {error}");
            }
        })
        .map_err(|_| "shortcut_unavailable")?;
    if let Some(old) = *active
        && let Err(error) = shortcuts.unregister(old)
    {
        shortcuts.unregister(next).map_err(super::err)?;
        return Err(error.to_string());
    }
    *active = Some(next);
    Ok(())
}

// Changing the memory target lets WebView2 trim idle caches without suspending
// the IPC loop used by scans, saves and the restore notification.
fn tray_visibility(app: &AppHandle, hidden: bool) {
    if let Err(error) = app.emit("tray-hidden", hidden) {
        eprintln!("Notify tray visibility: {error}");
    }
    if let Some(view) = app.get_webview_window("main") {
        let _ = view.with_webview(move |webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                ICoreWebView2_19,
            };
            use windows::core::Interface;
            // SAFETY: with_webview runs on the owning UI thread. Older runtimes
            // can lack this interface, in which case preview cleanup still runs.
            unsafe {
                let controller = webview.controller();
                // Hiding the top-level HWND alone can leave the child page visible
                // to Chromium. Keep its visibility and timer throttling in sync.
                let _ = controller.SetIsVisible(!hidden);
                if let Ok(core) = controller
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_19>())
                {
                    let _ = core.SetMemoryUsageTargetLevel(if hidden {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    });
                }
            }
        });
    }
}

pub fn restore(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.show()?;
        if app.tray_by_id(TRAY).is_some() {
            tray_visibility(app, false);
        }
        if window.is_minimized()? {
            window.unminimize()?;
        }
        window.set_focus()?;
        app.remove_tray_by_id(TRAY);
    }
    Ok(())
}

pub fn listen(app: &AppHandle) {
    app.on_tray_icon_event(|app, event| {
        if let TrayIconEvent::Click {
            id,
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
            && id.as_ref() == TRAY
            && let Err(error) = restore(app)
        {
            eprintln!("Restore from tray: {error}");
        }
    });
    app.on_menu_event(|app, event| match event.id().as_ref() {
        SHOW => {
            if let Err(error) = restore(app) {
                eprintln!("Restore from tray: {error}");
            }
        }
        QUIT => app.exit(0),
        _ => {}
    });
}

#[tauri::command]
pub fn hide_to_tray(window: Window, show_label: String, quit_label: String) -> Result<(), String> {
    let app = window.app_handle();
    if app.tray_by_id(TRAY).is_none() {
        let show = MenuItem::with_id(app, SHOW, show_label, true, None::<&str>).map_err(super::err)?;
        let quit = MenuItem::with_id(app, QUIT, quit_label, true, None::<&str>).map_err(super::err)?;
        let menu = Menu::with_items(app, &[&show, &quit]).map_err(super::err)?;
        let icon = app
            .default_window_icon()
            .ok_or("Mimikit couldn't find its system tray icon.")?;
        let tray = TrayIconBuilder::with_id(TRAY)
            .icon(icon.clone())
            .menu(&menu)
            .show_menu_on_left_click(false)
            .build(app)
            .map_err(super::err)?;
        // tray-icon can defer NIM_ADD until Explorer starts. NIM_MODIFY must succeed
        // now, even if the shortcut is disabled or another app owns it.
        if tray.set_tooltip(Some("Mimikit")).is_err() {
            app.remove_tray_by_id(TRAY);
            return Err("Mimikit couldn't find its system tray icon.".into());
        }
    }
    // Only hide once the user has a working way back to the window.
    window
        .hide()
        .inspect_err(|_| {
            app.remove_tray_by_id(TRAY);
        })
        .map_err(super::err)?;
    tray_visibility(app, true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_can_be_disabled_but_never_captures_plain_typing() {
        assert_eq!(parse_binding(""), Ok(None));
        for bad in ["m", "Shift+M", "Ctrl+", "Ctrl+M+K", "Ctrl+notakey"] {
            assert_eq!(parse_binding(bad), Err("invalid_shortcut"), "{bad}");
        }
        assert_eq!(parse_binding("Ctrl+Shift+M"), parse_binding("shift+ctrl+m"));
        assert!(parse_binding("Ctrl+Shift+M").unwrap().is_some());
        assert!(parse_binding("Alt+F9").unwrap().is_some());
    }
}
