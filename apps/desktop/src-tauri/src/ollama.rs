//! Starts `ollama serve` with the settings LocalPilot relies on when no server is running yet.

use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

const ADDR: &str = "127.0.0.1:11434";

#[derive(Default)]
pub struct OllamaState {
    child: Mutex<Option<Child>>,
}

impl OllamaState {
    /// Stops the server only if this app started it.
    pub fn shutdown(&self) {
        if let Ok(mut c) = self.child.lock() {
            if let Some(mut child) = c.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[derive(Serialize)]
pub struct OllamaStatus {
    running: bool,
    started_by_us: bool,
    message: String,
}

fn reachable() -> bool {
    ADDR.parse::<SocketAddr>()
        .ok()
        .and_then(|a| TcpStream::connect_timeout(&a, Duration::from_millis(400)).ok())
        .is_some()
}

fn find_ollama() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("LOCALPILOT_OLLAMA") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let exe = if cfg!(windows) { "ollama.exe" } else { "ollama" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(paths) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&paths).map(|d| d.join(exe)));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("Programs").join("Ollama").join(exe));
    }
    candidates.push(PathBuf::from("/usr/local/bin/ollama"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/ollama"));
    candidates.push(PathBuf::from("/usr/bin/ollama"));
    candidates.into_iter().find(|p| p.is_file())
}

/// Makes sure a local Ollama server answers on :11434, starting one with LocalPilot's settings if not.
#[tauri::command]
pub async fn ensure_ollama(state: State<'_, OllamaState>) -> Result<OllamaStatus, String> {
    if reachable() {
        return Ok(OllamaStatus { running: true, started_by_us: false, message: "Ollama is already running.".into() });
    }
    let Some(exe) = find_ollama() else {
        return Ok(OllamaStatus {
            running: false,
            started_by_us: false,
            message: "Ollama is not installed. Run install.ps1 or install it from ollama.com.".into(),
        });
    };
    let mut cmd = Command::new(exe);
    cmd.arg("serve")
        .env("OLLAMA_MAX_LOADED_MODELS", "2")
        .env("OLLAMA_NUM_PARALLEL", "1")
        .env("OLLAMA_FLASH_ATTENTION", "1")
        .env("OLLAMA_KV_CACHE_TYPE", "q8_0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd.spawn().map_err(|e| format!("Could not start Ollama: {e}"))?;
    if let Ok(mut slot) = state.child.lock() {
        *slot = Some(child);
    }
    let up = tauri::async_runtime::spawn_blocking(|| {
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if reachable() {
                return true;
            }
            thread::sleep(Duration::from_millis(250));
        }
        false
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(OllamaStatus {
        running: up,
        started_by_us: true,
        message: if up { "Started Ollama.".into() } else { "Started Ollama but it is not answering yet.".into() },
    })
}
