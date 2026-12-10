//! LocalPilot Rust core. Kept deliberately small: window, PTY, sidecar supervision and
//! native dialogs live here (added in later phases); all business logic stays in TypeScript.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running LocalPilot");
}
