//! Starts, watches and restarts the Node agent sidecar (`localpilot-agent serve`).
//!
//! The sidecar prints `LOCALPILOT_READY {json}` on stdout when it listens; the JSON (port, token)
//! goes to the UI, which connects to it over WebSocket directly. If the process dies unexpectedly
//! it is restarted with backoff. Closing our end of its stdin makes it exit, so it can never
//! outlive the app.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

const READY_PREFIX: &str = "LOCALPILOT_READY ";
const MAX_RESTARTS_IN_WINDOW: usize = 5;
const RESTART_WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyInfo {
    pub port: u16,
    pub token: String,
    pub protocol_version: u32,
    pub workspace: String,
}

#[derive(Default)]
struct Inner {
    /// Bumped on every (re)start request; supervisor threads of older generations stop.
    generation: u64,
    info: Option<ReadyInfo>,
    child: Option<Child>,
}

#[derive(Default, Clone)]
pub struct SidecarState {
    inner: Arc<(Mutex<Inner>, Condvar)>,
}

impl SidecarState {
    pub fn shutdown(&self) {
        let (lock, cv) = &*self.inner;
        if let Ok(mut g) = lock.lock() {
            g.generation += 1;
            g.info = None;
            if let Some(mut child) = g.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        cv.notify_all();
    }
}

/// Finds `packages/agent/dist/cli.js`: an explicit override, the bundled copy, or the repo checkout.
fn find_agent_script(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("LOCALPILOT_AGENT_JS") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Ok(p);
        }
        return Err(format!("LOCALPILOT_AGENT_JS points to a missing file: {}", p.display()));
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    // Where the installer put the bundled resources (differs per platform: exe dir, Contents/Resources, /usr/lib/...).
    if let Ok(res) = app.path().resource_dir() {
        starts.push(res.join("sidecar"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
            starts.push(dir.join("sidecar"));
            starts.push(dir.join("resources").join("sidecar"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in &starts {
        // A packaged install ships one bundled file next to its own Node runtime.
        for name in ["cli.cjs", "cli.js"] {
            let direct = start.join(name);
            if direct.is_file() {
                return Ok(direct);
            }
        }
        for dir in start.ancestors() {
            let candidate = dir.join("packages").join("agent").join("dist").join("cli.js");
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err("Cannot find the agent (packages/agent/dist/cli.js). Run `pnpm build` first, or set LOCALPILOT_AGENT_JS.".into())
}

/// The Node runtime and ripgrep that ship next to the bundled agent; plain `node` from PATH otherwise.
fn bundled_tools(script: &Path) -> (String, Option<PathBuf>) {
    let exe = if cfg!(windows) { ".exe" } else { "" };
    let dir = script.parent();
    let node = dir.map(|d| d.join(format!("node{exe}"))).filter(|p| p.is_file());
    let rg = dir.map(|d| d.join(format!("rg{exe}"))).filter(|p| p.is_file());
    (
        node.map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "node".into()),
        rg,
    )
}

fn spawn_node(script: &Path, workspace: &str) -> std::io::Result<Child> {
    let (node, rg) = bundled_tools(script);
    let node = std::env::var("LOCALPILOT_NODE").unwrap_or(node);
    let mut cmd = Command::new(node);
    if let Some(rg) = rg {
        cmd.env("LOCALPILOT_RG", rg);
    }
    cmd.arg(script)
        .arg("serve")
        .arg("-w")
        .arg(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn()
}

/// Runs one sidecar process to completion. Returns true if it became ready before exiting.
fn run_once(app: &AppHandle, state: &SidecarState, generation: u64, script: &Path, workspace: &str) -> bool {
    let (lock, cv) = &*state.inner;
    let mut child = match spawn_node(script, workspace) {
        Ok(c) => c,
        Err(e) => {
            let _ = app.emit("sidecar-error", format!("Cannot start Node.js ({e}). Install Node 20+ or set LOCALPILOT_NODE."));
            return false;
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    // Keep stdin open for the lifetime of the process; dropping it asks the sidecar to exit.
    let stdin = child.stdin.take();
    if let Ok(mut g) = lock.lock() {
        if g.generation != generation {
            let _ = child.kill();
            return false;
        }
        g.child = Some(child);
    }

    if let Some(err) = stderr {
        let app = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let _ = app.emit("sidecar-log", line);
            }
        });
    }

    let mut became_ready = false;
    if let Some(out) = stdout {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(json) = line.strip_prefix(READY_PREFIX) {
                match serde_json::from_str::<ReadyInfo>(json) {
                    Ok(info) => {
                        became_ready = true;
                        if let Ok(mut g) = lock.lock() {
                            if g.generation == generation {
                                g.info = Some(info.clone());
                            }
                        }
                        cv.notify_all();
                        let _ = app.emit("sidecar-ready", info);
                    }
                    Err(e) => {
                        let _ = app.emit("sidecar-error", format!("Unreadable ready line from the agent: {e}"));
                    }
                }
            } else {
                let _ = app.emit("sidecar-log", line);
            }
        }
    }
    drop(stdin);

    // stdout closed: the process is exiting or gone. Reap it.
    let exit = {
        let child = lock.lock().ok().and_then(|mut g| if g.generation == generation { g.child.take() } else { None });
        child.and_then(|mut c| c.wait().ok())
    };
    if let Ok(mut g) = lock.lock() {
        if g.generation == generation {
            g.info = None;
        }
    }
    let _ = app.emit("sidecar-exit", exit.and_then(|s| s.code()));
    became_ready
}

fn supervise(app: AppHandle, state: SidecarState, generation: u64, script: PathBuf, workspace: String) {
    let mut restarts: Vec<Instant> = Vec::new();
    let mut backoff = Duration::from_millis(400);
    loop {
        let ready = run_once(&app, &state, generation, &script, &workspace);
        let current = state.inner.0.lock().map(|g| g.generation).unwrap_or(u64::MAX);
        if current != generation {
            return; // replaced or shut down on purpose
        }
        let now = Instant::now();
        restarts.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
        restarts.push(now);
        if restarts.len() > MAX_RESTARTS_IN_WINDOW {
            let _ = app.emit("sidecar-error", "The agent keeps crashing; giving up. Check the debug log.");
            return;
        }
        if ready {
            backoff = Duration::from_millis(400);
        }
        let _ = app.emit("sidecar-restarting", backoff.as_millis() as u64);
        thread::sleep(backoff);
        backoff = (backoff * 2).min(Duration::from_secs(5));
    }
}

/// Opens a folder: (re)starts the sidecar for it and returns its connection info once it is listening.
#[tauri::command]
pub async fn open_workspace(
    app: AppHandle,
    state: State<'_, SidecarState>,
    path: String,
) -> Result<ReadyInfo, String> {
    if !Path::new(&path).is_dir() {
        return Err(format!("Not a folder: {path}"));
    }
    let script = find_agent_script(&app)?;
    let state = state.inner().clone();
    let generation = {
        let (lock, _) = &*state.inner;
        let mut g = lock.lock().map_err(|_| "sidecar state poisoned".to_string())?;
        g.generation += 1;
        g.info = None;
        if let Some(mut child) = g.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        g.generation
    };
    {
        let (app, state, script, path) = (app.clone(), state.clone(), script, path.clone());
        thread::spawn(move || supervise(app, state, generation, script, path));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (lock, cv) = &*state.inner;
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut g = lock.lock().map_err(|_| "sidecar state poisoned".to_string())?;
        loop {
            if g.generation != generation {
                return Err("Superseded by another workspace.".to_string());
            }
            if let Some(info) = &g.info {
                return Ok(info.clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("The agent did not start within 20 seconds.".to_string());
            }
            g = cv.wait_timeout(g, deadline - now).map_err(|_| "sidecar state poisoned".to_string())?.0;
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn sidecar_info(state: State<'_, SidecarState>) -> Option<ReadyInfo> {
    state.inner.0.lock().ok().and_then(|g| g.info.clone())
}
