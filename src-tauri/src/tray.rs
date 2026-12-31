use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, Window};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const TRAY: &str = "main-tray";
const SHOW: &str = "tray-show";
const QUIT: &str = "tray-quit";

#[derive(Default)]
pub struct SummonShortcut {
    active: Mutex<Option<Shortcut>>,
}

#[tauri::command]
pub fn set_summon_shortcut(app: AppHandle, state: State<'_, SummonShortcut>, binding: String) -> Result<(), String> {
    let next: Shortcut = binding.parse().map_err(|_| "invalid_shortcut")?;
    let mut active = state.active.lock().unwrap();
    if *active == Some(next) {
        return Ok(());
    }
    // Acquire the replacement first: a conflict must leave the working shortcut registered.
    let shortcuts = app.global_shortcut();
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

pub fn restore(app: &AppHandle) -> tauri::Result<()> {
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
        let icon = app
            .default_window_icon()
            .ok_or("Mimikit couldn't find its system tray icon.")?;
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
