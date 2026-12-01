use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Window};

const TRAY: &str = "main-tray";
const SHOW: &str = "tray-show";
const QUIT: &str = "tray-quit";

fn restore(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.show()?;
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
        let icon = app.default_window_icon().ok_or("Missing Mimikit icon")?;
        TrayIconBuilder::with_id(TRAY)
            .icon(icon.clone())
            .tooltip("Mimikit")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .build(app)
            .map_err(super::err)?;
    }
    // Only hide once the user has a working way back to the window.
    window
        .hide()
        .inspect_err(|_| {
            app.remove_tray_by_id(TRAY);
        })
        .map_err(super::err)
}
