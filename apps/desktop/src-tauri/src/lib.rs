//! Inferazo desktop: a window onto an Inferazo server (like Grok Bot's Mac app). The bots, chats and data live on
//! the server, so teams work as they do in the browser; the app adds what only a program on this computer can do:
//!   - Inferazo Connect (sidecar.rs): the bots' computers browse through this computer's internet connection;
//!   - This computer (approval.rs, exec.rs): a bot may ask to read a file the person picks or run one command,
//!     and every request waits for the person's Allow in this app's own window (off by default);
//!   - a tray icon, notifications for what needs the person, Open at Login, updates.
//! Quitting stops only Connect and This computer: bots keep running on the server. See docs/desktop.md.

pub mod approval;
pub mod bridge;
pub mod config;
pub mod exec;
pub mod keychain;
pub mod local_stack;
pub mod server_api;
pub mod sidecar;

use approval::{Added, Card, Kind, Outcome, Queue};
use config::{ConnectState, Server, ServerKind, Store};
use keychain::{Device, SecretStore};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, BufReader};

pub struct Shared {
    store: Mutex<Store>,
    config_path: PathBuf,
    data_dir: PathBuf,
    log_dir: PathBuf,
    secrets: Arc<dyn SecretStore>,
    approvals: Mutex<Queue>,
    connect: Mutex<sidecar::Status>,
    /// Stops the running Connect supervisor and This computer loop (one generation per selected server).
    stop: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    local_log: Mutex<Vec<String>>,
}

type S<'a> = tauri::State<'a, Arc<Shared>>;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Shared {
    fn save(&self) {
        let s = self.store.lock().unwrap();
        if let Err(e) = s.save(&self.config_path) {
            eprintln!("could not save {}: {e}", self.config_path.display());
        }
    }
    fn selected(&self) -> Option<Server> {
        self.store.lock().unwrap().selected().cloned()
    }
    fn headers(&self, id: &str) -> Vec<(String, String)> {
        keychain::load_headers(self.secrets.as_ref(), id)
    }
    /// One line in this-computer.log for every request and answer (JSON lines; never file contents or output).
    fn audit(&self, v: serde_json::Value) {
        use std::io::Write;
        let _ = std::fs::create_dir_all(&self.log_dir);
        if let Ok(mut f) =
            std::fs::OpenOptions::new().create(true).append(true).open(self.log_dir.join("this-computer.log"))
        {
            let mut v = v;
            v["at"] = serde_json::json!(now_ms());
            let _ = writeln!(f, "{v}");
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Windows

fn open_home(app: &AppHandle, view: &str) {
    if let Some(w) = app.get_webview_window("home") {
        let _ = w.eval(&format!("location.hash = {}", serde_json::to_string(view).unwrap()));
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "home", WebviewUrl::App(format!("index.html#{view}").into()))
        .title("Inferazo")
        .inner_size(720.0, 640.0)
        .min_inner_size(520.0, 480.0)
        .build();
}

fn open_main(app: &AppHandle, shared: &Shared, s: &Server) {
    open_main_at(app, shared, s, &s.url);
}

/// `page`: a page on the server's own origin (only Inferazo Cloud's start page differs from the root).
fn open_main_at(app: &AppHandle, shared: &Shared, s: &Server, page: &str) {
    let url = match url::Url::parse(page).ok().filter(|u| bridge::same_origin(u, &s.url)) {
        Some(u) => u,
        None => return,
    };
    // The server's pages may call the four bridge commands, nothing else (bridge.rs).
    let mut cap = tauri::ipc::CapabilityBuilder::new(format!("server-{}", s.id))
        .remote(format!("{}/*", s.url))
        .window("main");
    for c in bridge::REMOTE_COMMANDS {
        cap = cap.permission(format!("allow-{}", c.replace('_', "-")));
    }
    if let Err(e) = app.add_capability(cap) {
        eprintln!("bridge capability: {e}");
    }
    let title = if config::is_office_http(&s.url) {
        format!("Inferazo — {} ({})", s.name, config::OFFICE_HTTP_NOTE.to_lowercase())
    } else {
        format!("Inferazo — {}", s.name)
    };
    if let Some(w) = app.get_webview_window("main") {
        let same = w.url().map(|u| bridge::same_origin(&u, &s.url)).unwrap_or(false);
        if same {
            let _ = w.set_title(&title);
            let _ = w.show();
            let _ = w.set_focus();
            return;
        }
    }
    let _ = shared;
    let (app, s) = (app.clone(), s.clone());
    tauri::async_runtime::spawn(async move {
        // This computer's server may be stopped: say so and offer Start (the "local" view) instead of an empty
        // window. Seen on 22 Dec 2026: the window stayed blank with nothing to press.
        if s.kind == ServerKind::Local && !server_api::check(&s.url, &[]).await.ok {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
            open_home(&app, "local");
            return;
        }
        // A different server: start a fresh window so its initialization script names the new origin. The old one
        // must be gone first: building "main" while it still exists failed silently and left no window at all
        // (switching servers from the menu closed the window, 22 Dec 2026).
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.destroy();
            for _ in 0..100 {
                if app.get_webview_window("main").is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        // Until the server's first page has loaded the window would be empty (a busy server took a minute):
        // the app's own window says "Opening…" and the server's window shows once its page is in.
        let name: String = url::form_urlencoded::byte_serialize(s.name.as_bytes()).collect();
        open_home(&app, &format!("opening={name}"));
        let shown = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let on_load = shown.clone();
        let built = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(url))
            .title(&title)
            .inner_size(1280.0, 840.0)
            .min_inner_size(720.0, 520.0)
            .visible(false)
            .initialization_script(&bridge::init_script(&s.url, server_api::VERSION, &server_api::platform()))
            .on_page_load(move |w, p| {
                if p.event() == tauri::webview::PageLoadEvent::Finished
                    && !on_load.swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    reveal_main(w.app_handle());
                }
            })
            .build();
        if let Err(e) = built {
            eprintln!("main window: {e}");
            open_home(&app, "choose");
            return;
        }
        // A page that never finishes loading (a stuck request) still gets its window after a while.
        tokio::time::sleep(Duration::from_secs(20)).await;
        if !shown.swap(true, std::sync::atomic::Ordering::SeqCst) {
            reveal_main(&app);
        }
    });
}

fn reveal_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    if let Some(h) = app.get_webview_window("home") {
        let _ = h.hide();
    }
}

/// The approval card window. `focus`: only when the person opened it (menu, tray); a new request shows it in front
/// without taking the keyboard.
fn open_approvals(app: &AppHandle, focus: bool) {
    if let Some(w) = app.get_webview_window("approve") {
        let _ = w.show();
        if focus {
            let _ = w.set_focus();
        }
        let _ = app.emit_to("approve", "approvals-changed", ());
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "approve", WebviewUrl::App("approve.html".into()))
        .title("Inferazo — needs you")
        .inner_size(520.0, 460.0)
        .resizable(false)
        .always_on_top(true)
        // Shown in front but without taking the keyboard: what the person is typing elsewhere stays there.
        .focused(false)
        .build();
}

// ---------------------------------------------------------------------------------------------------------------
// Menus and tray

fn connect_line(st: &sidecar::Status) -> String {
    match st.state {
        sidecar::State::Off => "Connect: off".into(),
        sidecar::State::NotInstalled => "Connect: not included in this build".into(),
        sidecar::State::Starting => "Connect: starting…".into(),
        sidecar::State::Online => format!("Routing bots' traffic · {} connections", st.routed),
        sidecar::State::Reconnecting => "Connect: reconnecting…".into(),
        sidecar::State::Removed => "Connect: removed in Settings".into(),
    }
}

fn server_menu(app: &AppHandle, shared: &Shared) -> tauri::Result<Submenu<tauri::Wry>> {
    let store = shared.store.lock().unwrap().clone();
    let m = Submenu::with_id(app, "server-menu", "Server", true)?;
    for s in &store.servers {
        let checked = store.selected.as_deref() == Some(s.id.as_str());
        m.append(&CheckMenuItem::with_id(app, format!("server:{}", s.id), &s.name, true, checked, None::<&str>)?)?;
    }
    if !store.servers.is_empty() {
        m.append(&PredefinedMenuItem::separator(app)?)?;
    }
    m.append(&MenuItem::with_id(app, "add-server", "Change Server / Add a Server…", true, None::<&str>)?)?;
    m.append(&MenuItem::with_id(app, "add-link", "Add Server from Pairing Link…", true, None::<&str>)?)?;
    m.append(&MenuItem::with_id(app, "forget", "Forget This Server…", store.selected.is_some(), None::<&str>)?)?;
    Ok(m)
}

fn refresh_menus(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    // App menu: the standard menus (Edit is needed for copy and paste in the window) plus Server and Desktop.
    if let Ok(menu) = Menu::default(app) {
        if let Ok(sm) = server_menu(app, &shared) {
            let _ = menu.append(&sm);
        }
        if let Ok(desk) = Submenu::with_id_and_items(
            app,
            "desktop-menu",
            "Desktop",
            true,
            &[
                &MenuItem::with_id(app, "settings", "Desktop Settings…", true, Some("CmdOrCtrl+,")).unwrap(),
                &MenuItem::with_id(app, "approvals", "Requests for This Computer…", true, None::<&str>).unwrap(),
                &MenuItem::with_id(app, "updates", "Check for Updates…", true, None::<&str>).unwrap(),
                &PredefinedMenuItem::separator(app).unwrap(),
                &MenuItem::with_id(app, "hide", "Close Window, Keep Routing", true, Some("CmdOrCtrl+W")).unwrap(),
                &MenuItem::with_id(app, "quit", "Quit (bots keep running on the server)", true, Some("CmdOrCtrl+Q"))
                    .unwrap(),
            ],
        ) {
            let _ = menu.append(&desk);
        }
        let _ = app.set_menu(menu);
    }
    // Tray: what is going on, what needs the person, and the same actions.
    let st = shared.connect.lock().unwrap().clone();
    let waiting = shared.approvals.lock().unwrap().cards.len();
    let tc = shared.store.lock().unwrap().settings.this_computer;
    let items: tauri::Result<Menu<tauri::Wry>> = (|| {
        let m = Menu::new(app)?;
        m.append(&MenuItem::with_id(app, "status", connect_line(&st), false, None::<&str>)?)?;
        m.append(&MenuItem::with_id(
            app,
            "status-tc",
            if tc { "This computer: asks every time" } else { "This computer: off" },
            false,
            None::<&str>,
        )?)?;
        if waiting > 0 {
            m.append(&MenuItem::with_id(app, "approvals", format!("Needs you ({waiting})…"), true, None::<&str>)?)?;
        }
        m.append(&PredefinedMenuItem::separator(app)?)?;
        m.append(&MenuItem::with_id(app, "open", "Open Inferazo", true, None::<&str>)?)?;
        m.append(&server_menu(app, &shared)?)?;
        m.append(&MenuItem::with_id(app, "settings", "Desktop Settings…", true, None::<&str>)?)?;
        m.append(&PredefinedMenuItem::separator(app)?)?;
        m.append(&MenuItem::with_id(app, "quit", "Quit (bots keep running on the server)", true, None::<&str>)?)?;
        Ok(m)
    })();
    if let (Some(tray), Ok(m)) = (app.tray_by_id("tray"), items) {
        let _ = tray.set_menu(Some(m));
        let _ = tray.set_tooltip(Some(if waiting > 0 {
            format!("Inferazo — {waiting} request(s) need you")
        } else {
            format!("Inferazo — {}", connect_line(&st))
        }));
    }
    let _ = app.emit("state-changed", ());
}

fn on_menu(app: &AppHandle, id: &str) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    match id {
        "open" => match shared.selected() {
            Some(s) => open_main(app, &shared, &s),
            None => open_home(app, "choose"),
        },
        "add-server" => open_home(app, "choose"),
        "add-link" => open_home(app, "link"),
        "settings" => open_home(app, "settings"),
        "approvals" => open_approvals(app, true),
        "updates" => open_home(app, "settings"),
        "forget" => open_home(app, "settings"),
        "hide" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        "quit" => quit(app),
        x if x.starts_with("server:") => {
            let id = x.trim_start_matches("server:").to_string();
            let _ = select(app, &shared, &id);
        }
        _ => {}
    }
}

fn quit(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    stop_background(&shared);
    // Answer waiting cards with a No so the bots are not left waiting.
    let cards = shared.approvals.lock().unwrap().deny_all();
    for c in &cards {
        shared.audit(serde_json::json!({"server": c.server, "id": c.request.id, "outcome": "denied", "why": "quit"}));
    }
    app.exit(0);
}

// ---------------------------------------------------------------------------------------------------------------
// Selecting a server, Connect and This computer

fn stop_background(shared: &Shared) {
    if let Some(tx) = shared.stop.lock().unwrap().take() {
        let _ = tx.send(true);
    }
    *shared.connect.lock().unwrap() = sidecar::Status::default();
}

fn select(app: &AppHandle, shared: &Arc<Shared>, id: &str) -> Result<Server, String> {
    select_at(app, shared, id, None)
}

fn select_at(app: &AppHandle, shared: &Arc<Shared>, id: &str, page: Option<&str>) -> Result<Server, String> {
    let s = {
        let mut st = shared.store.lock().unwrap();
        let s = st.get(id).cloned().ok_or("That server is not saved here")?;
        st.selected = Some(s.id.clone());
        s
    };
    shared.save();
    start_background(app, shared);
    open_main_at(app, shared, &s, page.unwrap_or(&s.url));
    refresh_menus(app);
    Ok(s)
}

/// (Re)start Connect and This computer for the selected server.
fn start_background(app: &AppHandle, shared: &Arc<Shared>) {
    stop_background(shared);
    let Some(server) = shared.selected() else { return };
    let Some(device) = keychain::load_device(shared.secrets.as_ref(), &server.id) else {
        refresh_menus(app);
        return;
    };
    let (tx, rx) = tokio::sync::watch::channel(false);
    *shared.stop.lock().unwrap() = Some(tx);
    tauri::async_runtime::spawn(supervise_connect(app.clone(), shared.clone(), server.clone(), device.clone(), rx.clone()));
    tauri::async_runtime::spawn(this_computer_loop(app.clone(), shared.clone(), server, device, rx));
}

fn set_connect(app: &AppHandle, shared: &Shared, f: impl FnOnce(&mut sidecar::Status)) {
    {
        let mut st = shared.connect.lock().unwrap();
        f(&mut st);
    }
    refresh_menus(app);
}

async fn supervise_connect(
    app: AppHandle,
    shared: Arc<Shared>,
    server: Server,
    device: Device,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let Some(bin) = sidecar::find_binary() else {
        set_connect(&app, &shared, |s| {
            s.state = sidecar::State::NotInstalled;
            s.message = "Inferazo Connect is not included in this build".into();
        });
        return;
    };
    let file = shared.data_dir.join("connect").join(format!("{}.json", server.id));
    let mut backoff = sidecar::Backoff::default();
    loop {
        if *stop.borrow() {
            break;
        }
        if let Err(e) = sidecar::write_device_file(&file, &server.url, &device) {
            set_connect(&app, &shared, |s| s.message = format!("Could not start Connect: {e}"));
            break;
        }
        set_connect(&app, &shared, |s| s.state = sidecar::State::Starting);
        let child = tokio::process::Command::new(&bin)
            .args(["run", "--events"])
            .env("INFERAZO_CONNECT_CONFIG", &file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                set_connect(&app, &shared, |s| {
                    s.state = sidecar::State::Reconnecting;
                    s.message = format!("Could not start Connect: {e}");
                });
                tokio::select! {
                    _ = tokio::time::sleep(backoff.next()) => continue,
                    _ = stop.changed() => break,
                }
            }
        };
        for pipe in [child.stdout.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
                     child.stderr.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Send + Unpin>)]
            .into_iter()
            .flatten()
        {
            let (app2, shared2) = (app.clone(), shared.clone());
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    if let Some(e) = sidecar::parse_line(&l) {
                        set_connect(&app2, &shared2, |s| sidecar::apply(s, e));
                    }
                }
            });
        }
        let stopping;
        let code = tokio::select! {
            r = child.wait() => { stopping = false; r.ok().and_then(|s| s.code()) }
            _ = stop.changed() => { stopping = true; let _ = child.kill().await; None }
        };
        if shared.connect.lock().unwrap().state == sidecar::State::Online {
            backoff.reset();
        }
        match sidecar::after_exit(code, stopping) {
            sidecar::AfterExit::Stop => break,
            sidecar::AfterExit::StopRemoved => {
                set_connect(&app, &shared, |s| sidecar::apply(s, sidecar::Event::Removed));
                mark_removed(&app, &shared, &server.id);
                break;
            }
            sidecar::AfterExit::Restart => {
                set_connect(&app, &shared, |s| s.state = sidecar::State::Reconnecting);
                tokio::select! {
                    _ = tokio::time::sleep(backoff.next()) => {},
                    _ = stop.changed() => break,
                }
            }
        }
    }
    let _ = std::fs::remove_file(&file);
}

/// The device was removed in the server's Settings: forget its token, and do not pair again by ourselves.
fn mark_removed(app: &AppHandle, shared: &Shared, server_id: &str) {
    let _ = shared.secrets.delete(&keychain::device_key(server_id));
    if let Some(s) = shared.store.lock().unwrap().get_mut(server_id) {
        s.connect = ConnectState::Removed;
    }
    shared.save();
    refresh_menus(app);
}

async fn this_computer_loop(
    app: AppHandle,
    shared: Arc<Shared>,
    server: Server,
    device: Device,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let headers = shared.headers(&server.id);
    let mut backoff = sidecar::Backoff::default();
    loop {
        if *stop.borrow() {
            break;
        }
        let enabled = shared.store.lock().unwrap().settings.this_computer;
        if !enabled {
            // Off: nothing is asked for and nothing runs; look again in a few seconds (the switch may go on).
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(3)) => continue,
                _ = stop.changed() => break,
            }
        }
        let r = tokio::select! {
            r = server_api::poll(&server.url, &headers, &device, true) => r,
            _ = stop.changed() => break,
        };
        match r {
            Ok(reply) => {
                backoff.reset();
                for req in reply.requests {
                    receive(&app, &shared, &server, &device, &headers, req).await;
                }
            }
            Err(server_api::PollError::Removed) => {
                mark_removed(&app, &shared, &server.id);
                break;
            }
            Err(server_api::PollError::Unavailable) => {
                // An older server without This computer: ask again rarely.
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(300)) => {},
                    _ = stop.changed() => break,
                }
            }
            Err(server_api::PollError::Other(_)) => {
                tokio::select! {
                    _ = tokio::time::sleep(backoff.next()) => {},
                    _ = stop.changed() => break,
                }
            }
        }
    }
}

async fn receive(
    app: &AppHandle,
    shared: &Arc<Shared>,
    server: &Server,
    device: &Device,
    headers: &[(String, String)],
    req: approval::Request,
) {
    let enabled = shared.store.lock().unwrap().settings.this_computer;
    let label = format!("{} ({})", server.name, server.url);
    let added = shared.approvals.lock().unwrap().add(req.clone(), &server.id, &label, enabled, now_ms());
    shared.audit(serde_json::json!({
        "server": server.url, "id": req.id, "bot": req.bot, "kind": req.kind, "command": req.command,
        "cwd": req.cwd, "reason": req.reason, "event": "requested",
        "shown": matches!(added, Added::Shown),
    }));
    match added {
        Added::Duplicate => {}
        Added::Refused(why) => {
            shared.audit(serde_json::json!({"server": server.url, "id": req.id, "outcome": "denied", "why": why}));
            let _ = server_api::answer(
                &server.url,
                headers,
                device,
                &req.id,
                &serde_json::json!({"decision": "denied", "reason": why}),
            )
            .await;
        }
        Added::Shown => {
            open_approvals(app, false);
            let _ = app
                .notification()
                .builder()
                .title("Inferazo needs you")
                .body(format!("{}. Open Inferazo to allow or deny.", approval::title(&req)))
                .show();
            refresh_menus(app);
            let _ = app.emit_to("approve", "approvals-changed", ());
        }
    }
}

/// Expire cards past their deadline (a No), once a second.
async fn sweeper(app: AppHandle, shared: Arc<Shared>) {
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let gone = shared.approvals.lock().unwrap().sweep(now_ms());
        if gone.is_empty() {
            continue;
        }
        for c in gone {
            finish(&app, &shared, c, Outcome::Expired).await;
        }
        refresh_menus(&app);
        let _ = app.emit_to("approve", "approvals-changed", ());
    }
}

/// Carry out the person's answer and tell the server.
async fn finish(app: &AppHandle, shared: &Arc<Shared>, card: Card, outcome: Outcome) {
    let Some(server) = shared.store.lock().unwrap().get(&card.server_id).cloned() else { return };
    let Some(device) = keychain::load_device(shared.secrets.as_ref(), &server.id) else { return };
    let headers = shared.headers(&server.id);
    let r = &card.request;
    let body = match outcome {
        Outcome::Denied => serde_json::json!({"decision": "denied"}),
        Outcome::Expired => serde_json::json!({"decision": "expired"}),
        Outcome::Approved => match r.kind {
            Kind::Run => {
                let cmd = r.command.clone().unwrap_or_default();
                match exec::run(&cmd, r.cwd.as_deref(), Duration::from_secs(exec::RUN_SECONDS)).await {
                    Ok(res) => {
                        shared.audit(serde_json::json!({"server": server.url, "id": r.id, "outcome": "approved",
                            "command": cmd, "exitCode": res.exit_code, "timedOut": res.timed_out}));
                        serde_json::json!({"decision": "approved", "result": res})
                    }
                    Err(e) => serde_json::json!({"decision": "approved", "error": e}),
                }
            }
            Kind::OpenFile => {
                let a = app.clone();
                let picked = tauri::async_runtime::spawn_blocking(move || {
                    a.dialog().file().set_title("Choose the file to share with the bot").blocking_pick_file()
                })
                .await
                .ok()
                .flatten()
                .and_then(|f| f.into_path().ok());
                match picked {
                    None => {
                        shared.audit(serde_json::json!({"server": server.url, "id": r.id, "outcome": "denied", "why": "no file chosen"}));
                        serde_json::json!({"decision": "denied", "reason": "No file was chosen"})
                    }
                    Some(p) => match exec::read_file(&p) {
                        Ok(f) => {
                            shared.audit(serde_json::json!({"server": server.url, "id": r.id, "outcome": "approved",
                                "file": p.to_string_lossy(), "bytes": f.bytes}));
                            serde_json::json!({"decision": "approved", "result": f})
                        }
                        Err(e) => serde_json::json!({"decision": "approved", "error": e}),
                    },
                }
            }
        },
    };
    if outcome != Outcome::Approved {
        shared.audit(serde_json::json!({"server": server.url, "id": r.id, "outcome": outcome}));
    }
    if let Err(e) = server_api::answer(&server.url, &headers, &device, &r.id, &body).await {
        shared.audit(serde_json::json!({"server": server.url, "id": r.id, "event": "answer_failed", "error": e}));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Commands for the app's own pages

#[derive(Serialize)]
struct AppState {
    version: &'static str,
    platform: String,
    servers: Vec<Server>,
    selected: Option<String>,
    settings: config::Settings,
    connect: sidecar::Status,
    connect_bundled: bool,
    waiting: usize,
    cloud_url: &'static str,
    updates_configured: bool,
}

fn updates_configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|p| p.as_str())
        .map(|p| !p.trim().is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn app_state(app: AppHandle, state: S<'_>) -> AppState {
    let st = state.store.lock().unwrap().clone();
    AppState {
        version: server_api::VERSION,
        platform: server_api::platform(),
        servers: st.servers,
        selected: st.selected,
        settings: st.settings,
        connect: state.connect.lock().unwrap().clone(),
        connect_bundled: sidecar::find_binary().is_some(),
        waiting: state.approvals.lock().unwrap().cards.len(),
        cloud_url: config::CLOUD_URL,
        updates_configured: updates_configured(&app),
    }
}

#[tauri::command]
async fn check_server(url: String, headers: String) -> Result<server_api::CheckResult, String> {
    let u = config::normalize_url(&url)?;
    let h = config::parse_headers(&headers)?;
    office_headers_guard(&u, &h)?;
    let mut r = server_api::check(&u, &h).await;
    if r.ok && config::is_office_http(&u) {
        r.message = format!("{} {}: use this address only inside the office.", r.message, config::OFFICE_HTTP_NOTE);
    }
    Ok(r)
}

/// Custom headers carry secrets (proxy tokens): never over plain http to another machine.
fn office_headers_guard(origin: &str, h: &[(String, String)]) -> Result<(), String> {
    if !h.is_empty() && config::is_office_http(origin) {
        return Err("Headers are sent only over https://. Leave them out for an office network address.".into());
    }
    Ok(())
}

#[tauri::command]
async fn add_server(
    app: AppHandle,
    state: S<'_>,
    name: String,
    url: String,
    kind: ServerKind,
    headers: String,
) -> Result<Server, String> {
    let u = config::normalize_url(&url)?;
    let h = config::parse_headers(&headers)?;
    office_headers_guard(&u, &h)?;
    let check = server_api::check(&u, &h).await;
    if !check.ok {
        return Err(check.message);
    }
    let s = {
        let mut st = state.store.lock().unwrap();
        let s = st.upsert(&name, &u, kind);
        let e = st.get_mut(&s.id).unwrap();
        e.has_headers = !h.is_empty();
        e.clone()
    };
    keychain::save_headers(state.secrets.as_ref(), &s.id, &h)?;
    state.save();
    let page = config::first_page(s.kind, &s.url);
    select_at(&app, state.inner(), &s.id, Some(&page))
}

/// "Add Server from Pairing Link": the link names the server and pairs this computer with it.
#[tauri::command]
async fn add_server_from_link(app: AppHandle, state: S<'_>, link: String, headers: String) -> Result<Server, String> {
    let p = config::parse_pairing_link(&link)?;
    let h = config::parse_headers(&headers)?;
    office_headers_guard(&p.app, &h)?;
    let check = server_api::check(&p.app, &h).await;
    if !check.ok {
        return Err(check.message);
    }
    let name = check.health.and_then(|x| x.name).unwrap_or_default();
    let device = server_api::pair(&p.app, &h, &p.code, &computer_name()).await?;
    let s = {
        let mut st = state.store.lock().unwrap();
        let s = st.upsert(&name, &p.app, ServerKind::Existing);
        let e = st.get_mut(&s.id).unwrap();
        e.has_headers = !h.is_empty();
        e.connect = ConnectState::Paired;
        e.clone()
    };
    keychain::save_headers(state.secrets.as_ref(), &s.id, &h)?;
    keychain::save_device(state.secrets.as_ref(), &s.id, &device)?;
    state.save();
    select(&app, state.inner(), &s.id)
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches(".local").chars().take(60).collect())
        .unwrap_or_else(|| "Desktop app".into())
}

#[tauri::command]
fn select_server(app: AppHandle, state: S<'_>, id: String) -> Result<Server, String> {
    select(&app, state.inner(), &id)
}

#[tauri::command]
fn forget_server(app: AppHandle, state: S<'_>, id: String) -> Result<(), String> {
    let was_selected = state.store.lock().unwrap().selected.as_deref() == Some(id.as_str());
    if was_selected {
        stop_background(&state);
    }
    keychain::forget_server(state.secrets.as_ref(), &id)?;
    let next = {
        let mut st = state.store.lock().unwrap();
        st.forget(&id).ok_or("That server is not saved here")?;
        st.selected.clone()
    };
    state.save();
    let _ = std::fs::remove_file(state.data_dir.join("connect").join(format!("{id}.json")));
    if was_selected {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.destroy();
        }
        match next {
            Some(n) => {
                select(&app, state.inner(), &n)?;
            }
            None => open_home(&app, "choose"),
        }
    }
    refresh_menus(&app);
    Ok(())
}

#[tauri::command]
async fn set_this_computer(app: AppHandle, state: S<'_>, on: bool) -> Result<(), String> {
    state.store.lock().unwrap().settings.this_computer = on;
    state.save();
    state.audit(serde_json::json!({"event": if on { "switched_on" } else { "switched_off" }}));
    if !on {
        let cards = state.approvals.lock().unwrap().deny_all();
        for c in cards {
            finish(&app, state.inner(), c, Outcome::Denied).await;
        }
    }
    refresh_menus(&app);
    Ok(())
}

#[tauri::command]
fn set_open_at_login(app: AppHandle, state: S<'_>, on: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if on { al.enable() } else { al.disable() }.map_err(|e| e.to_string())?;
    state.store.lock().unwrap().settings.open_at_login = on;
    state.save();
    Ok(())
}

#[tauri::command]
async fn local_detect() -> local_stack::Detected {
    let home = dirs::home_dir().unwrap_or_default();
    local_stack::Detected { docker: local_stack::docker_state().await, installs: local_stack::find_installs(&home) }
}

fn local_log(app: &AppHandle, shared: &Shared, line: String) {
    {
        let mut l = shared.local_log.lock().unwrap();
        l.push(line.clone());
        let n = l.len();
        if n > 2000 {
            l.drain(..n - 2000);
        }
    }
    let _ = app.emit_to("home", "local-log", line);
}

/// Start the Inferazo install in `dir` with Docker, wait for it to answer, then add it as "This computer".
#[tauri::command]
async fn local_start(
    app: AppHandle,
    state: S<'_>,
    dir: String,
    desktops: local_stack::LocalDesktops,
) -> Result<Server, String> {
    let d = PathBuf::from(dir.trim());
    if !local_stack::is_install(&d) {
        return Err(format!("No Inferazo install in {} (it has {}).", d.display(), local_stack::COMPOSE));
    }
    match local_stack::docker_state().await {
        local_stack::DockerState::Ready => {}
        local_stack::DockerState::NotRunning => return Err("Docker is installed but not running: open Docker Desktop, then try again.".into()),
        local_stack::DockerState::Missing => return Err("Docker is not installed on this computer.".into()),
    }
    local_stack::set_desktops(&d, desktops).map_err(|e| e.to_string())?;
    let shared = state.inner().clone();
    let _ = app.emit_to("home", "local-progress", "Starting Inferazo…");
    let mut child = tokio::process::Command::new(local_stack::docker_bin())
        .args(local_stack::compose_args(&d))
        .current_dir(&d)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run docker: {e}"))?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let (a1, s1) = (app.clone(), shared.clone());
    let t1 = tauri::async_runtime::spawn(async move {
        let mut l = BufReader::new(out).lines();
        while let Ok(Some(x)) = l.next_line().await {
            local_log(&a1, &s1, x);
        }
    });
    let (a2, s2) = (app.clone(), shared.clone());
    let t2 = tauri::async_runtime::spawn(async move {
        let mut l = BufReader::new(err).lines();
        while let Ok(Some(x)) = l.next_line().await {
            local_log(&a2, &s2, x);
        }
    });
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let _ = (t1.await, t2.await);
    if !status.success() {
        return Err("Docker could not start Inferazo: Docker's output is shown below.".into());
    }
    let url = local_stack::local_url(&d);
    let _ = app.emit_to("home", "local-progress", "Waiting for Inferazo to answer…");
    let mut ok = false;
    for _ in 0..120 {
        if server_api::check(&url, &[]).await.ok {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    if !ok {
        return Err(format!("Inferazo started but {url} did not answer within 4 minutes: Docker's output is shown below."));
    }
    let _ = app.emit_to("home", "local-progress", "Inferazo is ready.");
    let s = {
        let mut st = shared.store.lock().unwrap();
        let s = st.upsert("This computer", &url, ServerKind::Local);
        st.get_mut(&s.id).unwrap().local_dir = Some(d.to_string_lossy().into_owned());
        st.get(&s.id).unwrap().clone()
    };
    shared.save();
    select(&app, &shared, &s.id)
}

#[tauri::command]
fn approval_list(state: S<'_>) -> Vec<Card> {
    state.approvals.lock().unwrap().cards.clone()
}

#[tauri::command]
async fn approval_decide(app: AppHandle, state: S<'_>, id: String, allow: bool) -> Result<(), String> {
    let got = state.approvals.lock().unwrap().decide(&id, allow, now_ms());
    let Some((card, outcome)) = got else { return Err("That request is no longer waiting".into()) };
    let left = state.approvals.lock().unwrap().cards.len();
    if left == 0 {
        if let Some(w) = app.get_webview_window("approve") {
            let _ = w.hide();
        }
    }
    refresh_menus(&app);
    finish(&app, state.inner(), card, outcome).await;
    let _ = app.emit_to("approve", "approvals-changed", ());
    Ok(())
}

#[tauri::command]
fn connect_retry(app: AppHandle, state: S<'_>) {
    start_background(&app, state.inner());
}

#[tauri::command]
fn open_docs(app: AppHandle, which: String) -> Result<(), String> {
    let url = match which.as_str() {
        "install" => local_stack::INSTALL_DOCS,
        "docker" => "https://docs.docker.com/get-started/get-docker/",
        _ => "https://github.com/inferazo/inferazo/blob/main/docs/desktop.md",
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_updates(app: AppHandle, install: bool) -> Result<String, String> {
    use tauri_plugin_updater::UpdaterExt;
    if !updates_configured(&app) {
        return Ok("Updates are not set up in this build (no update signing key). See docs/desktop.md.".into());
    }
    let u = app.updater().map_err(|e| e.to_string())?;
    match u.check().await.map_err(|e| e.to_string())? {
        None => Ok("Inferazo is up to date.".into()),
        Some(up) if install => {
            up.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
            app.restart();
        }
        Some(up) => Ok(format!("Inferazo {} is available.", up.version)),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The bridge for the server's own pages (bridge.rs)

fn bridge_server(webview: &tauri::Webview, shared: &Shared) -> Result<Server, String> {
    let s = shared.selected().ok_or("No server is selected")?;
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !bridge::same_origin(&page, &s.url) {
        return Err("Not allowed from this page".into());
    }
    Ok(s)
}

#[derive(Serialize)]
struct DesktopInfo {
    version: &'static str,
    platform: String,
    server: String,
    paired: bool,
    connect: sidecar::Status,
    connect_bundled: bool,
    /// Removed in Settings: the app does not pair again on its own.
    removed: bool,
    this_computer: bool,
}

fn info(shared: &Shared, s: &Server) -> DesktopInfo {
    DesktopInfo {
        version: server_api::VERSION,
        platform: server_api::platform(),
        server: s.url.clone(),
        paired: keychain::load_device(shared.secrets.as_ref(), &s.id).is_some(),
        connect: shared.connect.lock().unwrap().clone(),
        connect_bundled: sidecar::find_binary().is_some(),
        removed: s.connect == ConnectState::Removed,
        this_computer: shared.store.lock().unwrap().settings.this_computer,
    }
}

#[tauri::command]
fn desktop_info(webview: tauri::Webview, state: S<'_>) -> Result<DesktopInfo, String> {
    let s = bridge_server(&webview, &state)?;
    Ok(info(&state, &s))
}

#[tauri::command]
fn desktop_status(webview: tauri::Webview, state: S<'_>) -> Result<DesktopInfo, String> {
    desktop_info(webview, state)
}

/// The signed-in page made a pairing code for this desktop (Settings → Permissions → Network): pair with it. The
/// code must name this same server.
#[tauri::command]
async fn desktop_pair(app: AppHandle, webview: tauri::Webview, state: S<'_>, code: String) -> Result<DesktopInfo, String> {
    let s = bridge_server(&webview, &state)?;
    let p = config::parse_pairing_link(&code)?;
    if p.app != s.url {
        return Err("That pairing code is for another server".into());
    }
    let h = state.headers(&s.id);
    let device = server_api::pair(&s.url, &h, &p.code, &computer_name()).await?;
    keychain::save_device(state.secrets.as_ref(), &s.id, &device)?;
    if let Some(e) = state.store.lock().unwrap().get_mut(&s.id) {
        e.connect = ConnectState::Paired;
    }
    state.save();
    start_background(&app, state.inner());
    let s = state.selected().unwrap_or(s);
    Ok(info(&state, &s))
}

#[tauri::command]
fn open_desktop_settings(app: AppHandle, webview: tauri::Webview, state: S<'_>) -> Result<(), String> {
    bridge_server(&webview, &state)?;
    open_home(&app, "settings");
    Ok(())
}

/// The server's page asked to open one of its own pages in the system browser: Google sign-in, which refuses embedded
/// app windows (desktop handoff, packages/auth/src/handoff.ts).
#[tauri::command]
fn open_in_browser(app: AppHandle, webview: tauri::Webview, state: S<'_>, path: String) -> Result<(), String> {
    let s = bridge_server(&webview, &state)?;
    let u = bridge::browser_url(&s.url, &path).ok_or("Only this server's own pages can be opened")?;
    app.opener().open_url(u.as_str(), None::<&str>).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------------------------------------------

fn handle_deep_link(app: &AppHandle, url: &str) {
    let Ok(u) = url::Url::parse(url) else { return };
    if u.scheme() != "inferazo" {
        return;
    }
    match u.host_str() {
        // inferazo://pair?code=izp1...: show it in the app's own page first; adding a server is the person's click.
        Some("pair") => {
            if let Some((_, code)) = u.query_pairs().find(|(k, _)| k == "code") {
                open_home(app, &format!("link={code}"));
            }
        }
        // inferazo://open?server=https://...: switch to a saved server.
        Some("open") => {
            let shared = app.state::<Arc<Shared>>().inner().clone();
            if let Some((_, srv)) = u.query_pairs().find(|(k, _)| k == "server") {
                if let Ok(n) = config::normalize_url(&srv) {
                    let id = shared.store.lock().unwrap().servers.iter().find(|s| s.url == n).map(|s| s.id.clone());
                    if let Some(id) = id {
                        let _ = select(app, &shared, &id);
                    }
                }
            }
        }
        _ => {}
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A second start (or a deep link on Windows/Linux) comes here.
            for a in argv.iter().filter(|a| a.starts_with("inferazo://")) {
                handle_deep_link(app, a);
            }
            on_menu(app, "open");
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            app_state,
            check_server,
            add_server,
            add_server_from_link,
            select_server,
            forget_server,
            set_this_computer,
            set_open_at_login,
            local_detect,
            local_start,
            approval_list,
            approval_decide,
            connect_retry,
            open_docs,
            check_updates,
            desktop_info,
            desktop_pair,
            desktop_status,
            open_desktop_settings,
            open_in_browser,
        ])
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let data_dir = app.path().app_data_dir()?;
            let log_dir = app.path().app_log_dir()?;
            let config_path = config::config_path(&config_dir);
            let shared = Arc::new(Shared {
                store: Mutex::new(Store::load(&config_path)),
                config_path,
                data_dir,
                log_dir,
                secrets: Arc::new(keychain::OsKeychain),
                approvals: Mutex::new(Queue::default()),
                connect: Mutex::new(sidecar::Status::default()),
                stop: Mutex::new(None),
                local_log: Mutex::new(Vec::new()),
            });
            app.manage(shared.clone());
            let h = app.handle().clone();
            tauri::tray::TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().expect("icon"))
                .tooltip("Inferazo")
                .show_menu_on_left_click(true)
                .build(app)?;
            app.on_menu_event(|app, e| on_menu(app, e.id().as_ref()));
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let h2 = h.clone();
                app.deep_link().on_open_url(move |e| {
                    for u in e.urls() {
                        handle_deep_link(&h2, u.as_str());
                    }
                });
            }
            tauri::async_runtime::spawn(sweeper(h.clone(), shared.clone()));
            let hidden = std::env::args().any(|a| a == "--hidden");
            match shared.selected() {
                Some(s) => {
                    start_background(&h, &shared);
                    if !hidden {
                        open_main(&h, &shared, &s);
                    }
                }
                None => open_home(&h, "choose"),
            }
            refresh_menus(&h);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the server's window keeps the app in the tray (Connect and This computer keep running).
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let _ = window.hide();
                    api.prevent_close();
                }
                if window.label() == "approve" {
                    // Closing the card window answers nothing by itself; the cards still expire to a No.
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Inferazo")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                on_menu(app, "open");
            }
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                // Closing the last window is not quitting: the tray stays and Connect and This computer go on. A
                // quit (our menu, the system's Quit, Cmd+Q) while windows still exist, hidden or not, quits.
                if code.is_none() && app.webview_windows().is_empty() {
                    api.prevent_exit();
                } else {
                    let shared = app.state::<Arc<Shared>>().inner().clone();
                    stop_background(&shared);
                }
            }
            let _ = app;
        });
}
