//! A confirmed, one-shot browser window. Only the checked document travels
//! over stdin. The helper has no library path, asset URL or Tauri channel.
use crate::preview_cache::Source;
use tauri::{AppHandle, State};

#[derive(Default)]
pub(crate) struct Browser {
    #[cfg(windows)]
    slot: std::sync::Arc<std::sync::Mutex<native::Slot>>,
}

#[tauri::command]
pub(crate) async fn run_browser(
    app: AppHandle,
    browser: State<'_, Browser>,
    source: Source,
    text: String,
    session: String,
    ready: tauri::ipc::Channel<()>,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (app, browser, source, text, session, ready);
        Err("unsupported".into())
    }
    #[cfg(windows)]
    {
        let Some(request) = browser.start(session)? else {
            return Ok(());
        };
        tauri::async_runtime::spawn_blocking(move || {
            let result = native::validate(app, source, &text).and_then(|()| request.launch(text, ready));
            if request.stopped() { Ok(()) } else { result }
        })
        .await
        .map_err(crate::err)?
    }
}

#[tauri::command]
pub(crate) fn stop_browser(browser: State<'_, Browser>, session: String) {
    #[cfg(windows)]
    browser.stop(session);
    #[cfg(not(windows))]
    let _ = (browser, session);
}

#[cfg(windows)]
mod native {
    use super::{AppHandle, Browser, Source};
    use crate::{AppState, TEXT_LIMIT, document::read_text};
    use std::{
        collections::VecDeque,
        io::{BufRead, BufReader, Read, Write},
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        process::{Child, Command, Stdio},
        sync::{Arc, Mutex, mpsc},
        time::Duration,
    };
    use tauri::Manager;
    use windows_sys::Win32::System::{JobObjects::*, Threading::CREATE_NO_WINDOW};

    const FAILED: &str = "failed";

    #[derive(Default)]
    pub(super) struct Slot {
        active: Option<String>,
        stopped: bool,
        job: Option<OwnedHandle>,
        // An unmount can reach the sync stop command before the async start.
        cancelled: VecDeque<String>,
    }

    impl Slot {
        fn stop(&mut self) {
            self.stopped = true;
            self.job = None;
        }
    }

    impl Browser {
        pub(super) fn start(&self, session: String) -> Result<Option<Request>, String> {
            if session.is_empty() || session.len() > 128 {
                return Err("session".into());
            }
            let mut slot = self.slot.lock().unwrap();
            if slot.cancelled.contains(&session) {
                return Ok(None);
            }
            if slot.active.is_some() {
                return Err("busy".into());
            }
            slot.active = Some(session);
            slot.stopped = false;
            Ok(Some(Request(self.slot.clone())))
        }

        pub(super) fn stop(&self, session: String) {
            let mut slot = self.slot.lock().unwrap();
            if slot.active.as_ref() == Some(&session) {
                slot.stop();
            } else if !session.is_empty() && session.len() <= 128 {
                if slot.cancelled.len() == 32 {
                    slot.cancelled.pop_front();
                }
                slot.cancelled.push_back(session);
            }
        }
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            self.slot.lock().unwrap().stop();
        }
    }

    pub(super) struct Request(Arc<Mutex<Slot>>);

    impl Drop for Request {
        fn drop(&mut self) {
            let mut slot = self.0.lock().unwrap();
            slot.job = None;
            slot.active = None;
        }
    }

    pub(super) fn validate(app: AppHandle, source: Source, text: &str) -> Result<(), String> {
        let state = app.state::<AppState>();
        let asset = source.current(&state).map_err(|_| "changed")?;
        if !matches!(asset.ext.as_str(), "htm" | "html") {
            return Err("type".into());
        }
        if asset.size > TEXT_LIMIT as i64 || text.len() > TEXT_LIMIT as usize {
            return Err("large".into());
        }
        // read_text is lossy for ordinary previews. Reject replacement characters
        // here so only an exact UTF-8 copy of the approved bytes can run.
        if text.is_empty() || text.contains(['\0', '\u{fffd}']) || asset.size != text.len() as i64 {
            return Err("changed".into());
        }
        let preview = read_text(state, asset.id, Some(source)).map_err(|_| "changed")?;
        if preview.truncated || preview.text != text {
            return Err("changed".into());
        }
        Ok(())
    }

    // The helper blocks on stdin until assignment succeeds. Killing Mimikit
    // also closes this non-inheritable handle and tears down the entire job.
    fn bind(child: &Child) -> Result<OwnedHandle, String> {
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the unnamed job is uniquely owned here. The child and limits
        // remain valid for the duration of the corresponding Win32 calls.
        unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return Err(FAILED.into());
            }
            let job = OwnedHandle::from_raw_handle(raw);
            if SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
            {
                return Err(FAILED.into());
            }
            Ok(job)
        }
    }

    impl Request {
        pub(super) fn stopped(&self) -> bool {
            self.0.lock().unwrap().stopped
        }

        pub(super) fn launch(&self, text: String, ready: tauri::ipc::Channel<()>) -> Result<(), String> {
            let dir = tempfile::Builder::new()
                .prefix("mimikit-browser-")
                .tempdir()
                .map_err(|_| FAILED)?;
            let mut command = Command::new(std::env::current_exe().map_err(|_| FAILED)?);
            for (name, _) in std::env::vars_os() {
                if name.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_") {
                    command.env_remove(name);
                }
            }
            if self.stopped() {
                return Ok(());
            }
            let mut child = command
                .arg("--artifact-window")
                .current_dir(dir.path())
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| FAILED)?;
            let result = self.supervise(&mut child, text, ready);
            self.0.lock().unwrap().job = None;
            if result.is_err() {
                // Also covers failures before assignment to the job.
                let _ = child.kill();
                let _ = child.wait();
            }
            // The runtime may hold its profile lock briefly after the job closes.
            // Retry only this session's private directory on the blocking thread.
            for delay in [30, 100, 300, 700] {
                if std::fs::remove_dir_all(dir.path()).is_ok() || !dir.path().exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(delay));
            }
            result
        }

        fn supervise(&self, child: &mut Child, text: String, ready: tauri::ipc::Channel<()>) -> Result<(), String> {
            let job = bind(child)?;
            {
                let mut slot = self.0.lock().unwrap();
                if slot.stopped {
                    return Err(FAILED.into());
                }
                slot.job = Some(job);
            }
            // A stalled child may block even the first write to its input pipe.
            // Bound both directions of the handshake, then sleep in wait().
            let mut input = child.stdin.take().ok_or(FAILED)?;
            let output = child.stdout.take().ok_or(FAILED)?;
            let (tx, rx) = mpsc::channel();
            std::thread::Builder::new()
                .spawn(move || {
                    let wrote = input.write_all(text.as_bytes()).is_ok();
                    drop(input);
                    let mut line = String::new();
                    let ready = wrote
                        && BufReader::new(output.take(8)).read_line(&mut line).is_ok()
                        && matches!(line.as_str(), "READY\n" | "READY\r\n");
                    let _ = tx.send(ready);
                })
                .map_err(|_| FAILED)?;
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(true) => ready.send(()).map_err(|_| FAILED)?,
                Err(mpsc::RecvTimeoutError::Timeout) => return Err("timeout".into()),
                _ => return Err(FAILED.into()),
            }
            if child.wait().is_ok_and(|status| status.success()) {
                Ok(())
            } else {
                Err(FAILED.into())
            }
        }
    }

    #[test]
    fn cancellation_tracks_the_session_during_and_before_start() {
        let browser = Browser::default();
        browser.stop("early".into());
        assert!(browser.start("early".into()).unwrap().is_none());
        let first = browser.start("a".into()).unwrap().unwrap();
        assert!(browser.start("b".into()).is_err());
        browser.stop("old".into());
        assert!(!first.stopped());
        browser.stop("a".into());
        assert!(first.stopped());
        drop(first);
        let second = browser.start("b".into()).unwrap().unwrap();
        browser.stop("a".into());
        assert!(!second.stopped());
        drop(browser);
        assert!(second.stopped());
    }
}
