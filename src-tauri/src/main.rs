// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod artifact_window;

fn main() {
    // The browser companion never boots Tauri, opens a library or installs app commands.
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("--artifact-window") {
        if let Err(error) = artifact_window::run() {
            eprintln!("Browser preview failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    // `mimikit mcp`: an agent app (Claude Code, Claude Desktop) starts this to reach the running Mimikit. It talks MCP
    // on the stdio the agent app gives it, which works for this GUI program too, and opens no window.
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return mimikit_lib::mcp();
    }
    mimikit_lib::run()
}
