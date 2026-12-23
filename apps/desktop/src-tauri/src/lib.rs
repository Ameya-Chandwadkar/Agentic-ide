//! LocalPilot Rust core. Kept deliberately small: the window, a PTY for the terminal, supervision
//! of the Node agent sidecar, starting Ollama with the right environment, and native dialogs.
//! All business logic stays in TypeScript.

mod ollama;
mod pty;
mod sidecar;

use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(sidecar::SidecarState::default())
        .manage(pty::PtyState::default())
        .manage(ollama::OllamaState::default())
        .invoke_handler(tauri::generate_handler![
            sidecar::open_workspace,
            sidecar::sidecar_info,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            ollama::ensure_ollama,
        ])
        .build(tauri::generate_context!())
        .expect("error while building LocalPilot");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<sidecar::SidecarState>().shutdown();
            handle.state::<pty::PtyState>().close_all();
            handle.state::<ollama::OllamaState>().shutdown();
        }
    });
}
