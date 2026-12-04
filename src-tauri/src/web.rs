//! 外出先のブラウザーから Notos を使うための Web サーバー。
//!
//! 作品を書き換えるのは PC の画面(WebView)だけにし、ここでは画面のファイルを配ることと、
//! ブラウザーと PC の画面との間でメッセージを受け渡すことだけをする。
//! 待ち受けるのはこの PC の中(127.0.0.1)だけ。外からは Tailscale Serve を通して使う。

use std::{
    collections::HashMap,
    fs,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, Request, State,
    },
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get},
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot};

type Clients = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

#[derive(Default)]
pub struct WebState {
    clients: Clients,
    next: AtomicU64,
    /// 動いているサーバー(ポートと、止めるための合図)
    running: tokio::sync::Mutex<Option<(u16, oneshot::Sender<()>, tauri::async_runtime::JoinHandle<()>)>>,
}

#[derive(Clone)]
struct Shared {
    app: AppHandle,
    http: reqwest::Client,
    /// 止めた後に、残っている接続から使われないようにする
    on: Arc<AtomicBool>,
}

/// 溜まったメッセージがこれを超えたら、つながっていないとみなして切る(つなぎ直すと全体を送り直す)
const QUEUE: usize = 512;

fn lock(clients: &Clients) -> std::sync::MutexGuard<'_, HashMap<u64, mpsc::Sender<String>>> {
    clients.lock().unwrap_or_else(|e| e.into_inner())
}

#[tauri::command]
pub async fn web_start(app: AppHandle, port: u16) -> Result<(), String> {
    let state = app.state::<WebState>();
    let mut running = state.running.lock().await;
    if running.as_ref().is_some_and(|(p, _, _)| *p == port) {
        return Ok(());
    }
    stop(&mut running).await;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("ポート {port} を使えません({e})"))?;
    let shared = Shared {
        app: app.clone(),
        http: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?,
        on: Arc::new(AtomicBool::new(true)),
    };
    let on = shared.on.clone();
    let router = Router::new()
        .route("/api/ws", get(socket))
        .route("/api/stories", get(stories))
        .route("/api/story/{id}", get(story))
        .route("/api/art/{id}/{file}", get(art))
        .route("/api/proxy", any(proxy))
        .fallback(asset)
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(shared.clone(), guard))
        .with_state(shared);
    let (tx, rx) = oneshot::channel::<()>();
    let clients = state.clients.clone();
    let task = tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = axum::serve(listener, router) => {}
            _ = rx => {}
        }
        on.store(false, Ordering::SeqCst);
        // 送り口を捨てると、つながっているブラウザーも切れる
        lock(&clients).clear();
    });
    *running = Some((port, tx, task));
    Ok(())
}

async fn stop(running: &mut Option<(u16, oneshot::Sender<()>, tauri::async_runtime::JoinHandle<()>)>) {
    if let Some((_, tx, task)) = running.take() {
        let _ = tx.send(());
        let _ = task.await;
    }
}

#[tauri::command]
pub async fn web_stop(app: AppHandle) {
    stop(&mut *app.state::<WebState>().running.lock().await).await;
}

/// ブラウザーへ送る。client を省くと、つながっているすべてに送る
#[tauri::command]
pub fn web_send(app: AppHandle, client: Option<u64>, text: String) {
    let state = app.state::<WebState>();
    lock(&state.clients).retain(|id, tx| {
        if client.is_some_and(|c| c != *id) {
            return true;
        }
        tx.try_send(text.clone()).is_ok()
    });
}

fn host_name(value: &str) -> &str {
    // [::1]:8720 のような形にも対応する
    if value.starts_with('[') {
        return value.split(']').next().unwrap_or("").trim_start_matches('[');
    }
    value.split(':').next().unwrap_or("")
}

/// 自分の端末からの正しいアクセスだけを通す。
/// - ほかのサイトが、ブラウザーを経由してこの PC の Notos を操作することを防ぐ(Host と Origin を確かめる)
/// - Tailscale を通るときは、設定したアカウントだけにする(PC をほかの人と共有していても、その人は使えない。
///   Funnel で公開された場合は、アカウントの情報が付かない)
fn allowed(headers: &HeaderMap, user: &str) -> Result<(), String> {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let host = text("host").ok_or("接続先の名前がありません")?;
    let name = host_name(host).to_ascii_lowercase();
    let local = matches!(name.as_str(), "127.0.0.1" | "localhost" | "::1");
    if !local && !name.ends_with(".ts.net") {
        return Err("この名前では接続できません".into());
    }
    let tailscale = !local || headers.keys().any(|k| k.as_str().starts_with("tailscale-")) || headers.contains_key("x-forwarded-for");
    if tailscale {
        let login = text("tailscale-user-login").unwrap_or("").trim();
        if headers.contains_key("tailscale-funnel-request") || login.is_empty() {
            return Err("Tailscale にログインした端末からだけ使えます".into());
        }
        if !login.eq_ignore_ascii_case(user.trim()) {
            return Err(format!("このアカウント({login})は使えません。PC の Notos の「設定」→「外出先から使う(Web版)」で、使う Tailscale のアカウントを確認してください"));
        }
    }
    if let Some(origin) = text("origin") {
        if origin.split("://").nth(1) != Some(host) {
            return Err("ほかのサイトからは使えません".into());
        }
    }
    Ok(())
}

async fn guard(State(s): State<Shared>, req: Request, next: Next) -> Response {
    if !s.on.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    // 設定を読めないときは、外からの接続をすべて断る
    let settings = crate::load_settings(s.app.clone()).unwrap_or_default();
    match allowed(req.headers(), settings["webUser"].as_str().unwrap_or("")) {
        Ok(()) => {
            let mut res = next.run(req).await;
            let h = res.headers_mut();
            h.insert("x-frame-options", header::HeaderValue::from_static("DENY"));
            h.insert("referrer-policy", header::HeaderValue::from_static("no-referrer"));
            h.insert("x-content-type-options", header::HeaderValue::from_static("nosniff"));
            res
        }
        Err(why) => (StatusCode::FORBIDDEN, why).into_response(),
    }
}

fn failed(e: String) -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, e).into_response()
}

fn json_response(v: Value) -> Response {
    ([(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], v.to_string()).into_response()
}

async fn stories(State(s): State<Shared>) -> Response {
    match tauri::async_runtime::spawn_blocking(move || crate::list_stories(s.app)).await {
        Ok(Ok(list)) => json_response(Value::Array(list)),
        Ok(Err(e)) => failed(e),
        Err(e) => failed(e.to_string()),
    }
}

async fn story(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    match crate::load_story(s.app, id) {
        Ok(v) => json_response(v),
        Err(e) => failed(e),
    }
}

async fn art(State(s): State<Shared>, Path((id, file)): Path<(String, String)>) -> Response {
    let read = crate::art_path(&s.app, &id, &file).and_then(|p| fs::read(p).map_err(|e| e.to_string()));
    match read {
        // 画像の名前は作るたびに変わり、中身は変わらない
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "private, max-age=31536000, immutable")], bytes).into_response(),
        Err(e) => (StatusCode::NOT_FOUND, e).into_response(),
    }
}

/// 画面のファイル(アプリに埋め込んだもの)
async fn asset(State(s): State<Shared>, method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let path = if uri.path() == "/" { "/index.html" } else { uri.path() };
    match s.app.asset_resolver().get(path.to_string()) {
        Some(a) => {
            let cache = if path.starts_with("/assets/") { "private, max-age=31536000, immutable" } else { "no-cache" };
            ([(header::CONTENT_TYPE, a.mime_type), (header::CACHE_CONTROL, cache.to_string())], a.bytes).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// 設定してある Ollama の、画面で使う機能にだけつなぐ(モデルの追加や削除、ほかの場所への中継はしない)
fn proxy_target(app: &AppHandle, headers: &HeaderMap, method: &Method) -> Result<reqwest::Url, String> {
    let raw = headers.get("x-notos-url").and_then(|v| v.to_str().ok()).ok_or("missing url")?;
    let url = reqwest::Url::parse(raw).map_err(|e| e.to_string())?;
    if !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
        return Err("この PC の中のものだけを使えます".into());
    }
    if !proxy_allowed(method, &url) {
        return Err("使えない機能です".into());
    }
    let settings = crate::load_settings(app.clone())?;
    let ollama = settings["ollamaUrl"].as_str().unwrap_or("http://127.0.0.1:11434");
    if reqwest::Url::parse(ollama).is_ok_and(|u| u.origin() == url.origin()) {
        return Ok(url);
    }
    Err("設定していない接続先です".into())
}

fn proxy_allowed(method: &Method, url: &reqwest::Url) -> bool {
    matches!((method.as_str(), url.path()), ("GET", "/api/tags") | ("POST", "/api/chat")) && url.query().is_none()
}

async fn proxy(State(s): State<Shared>, method: Method, headers: HeaderMap, body: Bytes) -> Response {
    let url = match proxy_target(&s.app, &headers, &method) {
        Ok(u) => u,
        Err(e) => return (StatusCode::FORBIDDEN, e).into_response(),
    };
    let origin = url.origin().ascii_serialization();
    let mut req = s.http.request(method, url).header("origin", origin).body(body);
    if let Some(t) = headers.get(header::CONTENT_TYPE) {
        req = req.header(header::CONTENT_TYPE, t);
    }
    match req.send().await {
        Ok(r) => {
            let mut out = Response::builder().status(r.status()).header(header::CACHE_CONTROL, "no-store");
            if let Some(t) = r.headers().get(header::CONTENT_TYPE) {
                out = out.header(header::CONTENT_TYPE, t);
            }
            // 届いた分から順に流す。ブラウザーが切れると、Ollama への依頼も取り消される
            out.body(Body::from_stream(r.bytes_stream())).unwrap_or_else(|e| failed(e.to_string()))
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    }
}

async fn socket(State(s): State<Shared>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(64 * 1024 * 1024).on_upgrade(move |socket| serve_socket(s.app, socket))
}

async fn serve_socket(app: AppHandle, socket: WebSocket) {
    let state = app.state::<WebState>();
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, mut rx) = mpsc::channel::<String>(QUEUE);
    lock(&state.clients).insert(id, tx);
    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(20));
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            out = rx.recv() => {
                let Some(text) = out else { break };
                // 電波が切れた端末に送り続けて止まらないようにする
                match tokio::time::timeout(Duration::from_secs(30), sink.send(Message::Text(text.into()))).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
            }
            msg = stream.next() => {
                let Some(Ok(msg)) = msg else { break };
                heard = Instant::now();
                match msg {
                    Message::Text(text) => {
                        let _ = app.emit_to("main", "web-message", json!({ "client": id, "text": text.as_str() }));
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            _ = ping.tick() => {
                if heard.elapsed() > Duration::from_secs(70) { break }
                match tokio::time::timeout(Duration::from_secs(30), sink.send(Message::Ping(Bytes::new()))).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
            }
        }
    }
    lock(&state.clients).remove(&id);
    let _ = app.emit_to("main", "web-closed", json!({ "client": id }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(list: &[(&'static str, &str)]) -> bool {
        check_as(list, "Me@example.com")
    }

    fn check_as(list: &[(&'static str, &str)], user: &str) -> bool {
        let mut h = HeaderMap::new();
        for (k, v) in list {
            h.insert(*k, v.parse().unwrap());
        }
        allowed(&h, user).is_ok()
    }

    #[test]
    fn proxy_only_for_writing() {
        let ok = |m: Method, p: &str| proxy_allowed(&m, &reqwest::Url::parse(&format!("http://127.0.0.1:11434{p}")).unwrap());
        assert!(ok(Method::GET, "/api/tags"));
        assert!(ok(Method::POST, "/api/chat"));
        assert!(!ok(Method::DELETE, "/api/delete"));
        assert!(!ok(Method::POST, "/api/pull"));
        assert!(!ok(Method::POST, "/api/chat/../delete"));
    }

    #[test]
    fn only_own_devices() {
        assert!(check(&[("host", "127.0.0.1:8720")]));
        assert!(check(&[("host", "localhost:8720"), ("origin", "http://localhost:8720")]));
        // ほかのサイトからの操作、名前を偽った接続
        assert!(!check(&[("host", "127.0.0.1:8720"), ("origin", "https://evil.example")]));
        assert!(!check(&[("host", "evil.example:8720")]));
        assert!(!check(&[("host", "127.0.0.1.evil.example")]));
        assert!(!check(&[("host", "evilts.net")]));
        assert!(!check(&[]));
        // Tailscale は、ログインした利用者だけ
        let ts = ("host", "pc.tail1234.ts.net");
        assert!(check(&[ts, ("tailscale-user-login", "me@example.com"), ("origin", "https://pc.tail1234.ts.net")]));
        assert!(!check(&[ts]));
        // 共有などでつながるほかの人と、アカウントを設定していないときは断る
        assert!(!check(&[ts, ("tailscale-user-login", "other@example.com")]));
        assert!(!check_as(&[ts, ("tailscale-user-login", "me@example.com")], ""));
        assert!(check_as(&[("host", "localhost:8720")], ""));
        assert!(!check(&[ts, ("tailscale-user-login", "me@example.com"), ("tailscale-funnel-request", "?1")]));
        assert!(!check(&[("host", "127.0.0.1:8720"), ("x-forwarded-for", "203.0.113.5")]));
    }
}
