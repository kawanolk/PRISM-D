use crate::store::Store;
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::fs::File;
use std::io::{Cursor, Read};
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

include!(concat!(env!("OUT_DIR"), "/assets.rs"));

const MAX_IMPORT: u64 = 1 << 30;
const WORKERS: usize = 8;
const GRACE: Duration = Duration::from_secs(10);
// The sha256 source is the Base64 SHA-256 of the single inline importmap text in
// index.html. Update it whenever that importmap changes; tests/smoke.cjs
// recomputes it from the served HTML.
const CSP: &str = concat!(
    "default-src 'none'; ",
    "script-src 'self' 'sha256-Ar1XcaSDZhGpWRo8pPhhJ5uS97Bw32zSk5BeRXOL6N4=' 'wasm-unsafe-eval'; ",
    "style-src 'self' 'unsafe-inline'; ",
    "img-src 'self' blob: data:; ",
    "connect-src 'self' blob: data:; ",
    "worker-src 'self' blob:; ",
    "font-src 'self'; ",
    "frame-ancestors 'none'; ",
    "base-uri 'none'; ",
    "object-src 'none'; ",
    "form-action 'self'"
);
const SECURITY: [(&str, &str); 6] = [
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Content-Security-Policy", CSP),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
];

pub struct State {
    store: Mutex<Store>,
    port: u16,
    instance: String,
    last: Mutex<Instant>,
    stop: AtomicBool,
    closed: AtomicBool,
    busy: AtomicUsize,
}

impl State {
    pub fn new(store: Store, port: u16, instance: String) -> Self {
        Self {
            store: Mutex::new(store),
            port,
            instance,
            last: Mutex::new(Instant::now()),
            stop: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            busy: AtomicUsize::new(0),
        }
    }

    fn with_store<T>(&self, f: impl FnOnce(&mut Store) -> T) -> Option<T> {
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        if self.closed.load(SeqCst) {
            return None;
        }
        Some(f(&mut store))
    }

    fn touch(&self) {
        *self.last.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
    }

    fn idle(&self) -> Duration {
        self.last
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .elapsed()
    }

    pub fn close(&self) {
        self.stop.store(true, SeqCst);
        let _store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        self.closed.store(true, SeqCst);
    }
}

struct Busy<'a>(&'a State);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.busy.fetch_sub(1, SeqCst);
    }
}

pub fn run(server: Server, state: &Arc<State>, idle: Option<Duration>) -> Result<()> {
    let server = Arc::new(server);
    let mut workers: Vec<_> = (0..WORKERS)
        .map(|_| {
            let server = Arc::clone(&server);
            let state = Arc::clone(state);
            thread::spawn(move || worker(&server, &state, idle))
        })
        .collect();
    let mut result = Ok(());
    let mut deadline = None;
    loop {
        let (done, rest): (Vec<_>, Vec<_>) = workers.into_iter().partition(|w| w.is_finished());
        workers = rest;
        for finished in done {
            let outcome = finished
                .join()
                .unwrap_or_else(|_| Err(anyhow!("HTTP ワーカーが異常終了しました")));
            if let Err(e) = outcome {
                state.stop.store(true, SeqCst);
                if result.is_ok() {
                    result = Err(e);
                }
            }
        }
        if workers.is_empty() {
            break;
        }
        if state.stop.load(SeqCst) {
            let end = *deadline.get_or_insert_with(|| Instant::now() + GRACE);
            if Instant::now() >= end {
                eprintln!("prism-d: 応答のない接続を待たずに終了します");
                break;
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    result
}

fn worker(server: &Server, state: &State, idle: Option<Duration>) -> Result<()> {
    while !state.stop.load(SeqCst) {
        if idle.is_some_and(|limit| state.busy.load(SeqCst) == 0 && state.idle() >= limit) {
            state.stop.store(true, SeqCst);
            break;
        }
        let req = match server.recv_timeout(Duration::from_millis(250)) {
            Ok(Some(req)) => req,
            Ok(None) => continue,
            Err(e) => {
                state.stop.store(true, SeqCst);
                return Err(e).context("HTTP の受信に失敗しました");
            }
        };
        state.busy.fetch_add(1, SeqCst);
        let _busy = Busy(state);
        if panic::catch_unwind(AssertUnwindSafe(|| handle(state, req))).is_err() {
            eprintln!("prism-d: リクエストの処理中に異常が発生しました");
        }
    }
    Ok(())
}

fn handle(state: &State, req: Request) {
    let host = format!("127.0.0.1:{}", state.port);
    let origin = format!("http://{host}");
    if header(&req, "Host").as_deref() != Some(host.as_str())
        || header(&req, "Origin").is_some_and(|o| o != origin)
    {
        return status(req, 403);
    }
    let Some(parts) = route(req.url()) else {
        return status(req, 400);
    };
    state.touch();
    match req.method() {
        Method::Get | Method::Head => get(state, req, &parts),
        Method::Post => post(state, req, &parts),
        _ => status(req, 405),
    }
    state.touch();
}

fn get(state: &State, req: Request, parts: &[String]) {
    let key = header(&req, "X-Astra-Project").unwrap_or_default();
    let path = if parts.is_empty() {
        "index.html".to_owned()
    } else {
        parts.join("/")
    };
    match path.as_str() {
        "ping" | "library" => {
            return match state.with_store(|s| s.request(&path, &key, Value::Null)) {
                Some(result) => reply(req, result),
                None => status(req, 503),
            };
        }
        "astra-instance" => {
            return json(req, &json!({ "app": "astra", "instance": state.instance }));
        }
        _ => {}
    }
    if let Some(data) = embedded(&path) {
        let response = Response::new(
            StatusCode(200),
            Vec::new(),
            Cursor::new(data),
            Some(data.len()),
            None,
        );
        return send(req, response, mime(&path));
    }
    let names: Vec<&str> = parts.iter().map(String::as_str).collect();
    let Some(found) = state.with_store(|s| s.asset(&names)) else {
        return status(req, 503);
    };
    let file = found.and_then(|p| {
        let file = File::open(p)?;
        let len = file.metadata()?.len();
        Ok((file, len))
    });
    match file {
        Ok((file, len)) => {
            let response = Response::new(
                StatusCode(200),
                Vec::new(),
                file,
                usize::try_from(len).ok(),
                None,
            );
            send(req, response, mime(&path))
        }
        Err(_) => status(req, 404),
    }
}

fn post(state: &State, mut req: Request, parts: &[String]) {
    if header(&req, "X-Astra").as_deref() != Some("1") {
        return status(req, 403);
    }
    let key = header(&req, "X-Astra-Project").unwrap_or_default();
    let [op] = parts else {
        return status(req, 404);
    };
    match op.as_str() {
        "exit" => {
            json(req, &Value::Bool(true));
            state.stop.store(true, SeqCst);
        }
        "import" => {
            let file = decode(&header(&req, "X-Astra-File").unwrap_or_default());
            let model = decode(&header(&req, "X-Astra-Model").unwrap_or_default());
            let (Some(file), Some(model)) = (file, model) else {
                return status(req, 400);
            };
            let len = match req.body_length() {
                Some(n) if n as u64 <= MAX_IMPORT => n as u64,
                Some(_) => return status(req, 413),
                None => return status(req, 411),
            };
            let result = match state.with_store(|s| s.stage(&key, &file, &model, len)) {
                None => None,
                Some(Err(e)) => Some(Err(e)),
                Some(Ok(staged)) => {
                    let mut body = req.as_reader().take(len);
                    match staged.fill(&mut body) {
                        Ok(()) => state.with_store(|s| s.finish(staged)),
                        Err(e) => Some(Err(e)),
                    }
                }
            };
            match result {
                Some(result) => reply(req, crate::store::answer(result)),
                None => status(req, 503),
            }
        }
        "workspace" | "adopt" | "review" | "selection" => {
            let limit: usize = if op == "review" { 24 << 20 } else { 8 << 10 };
            let len = match req.body_length() {
                Some(0) => return status(req, 400),
                Some(n) if n > limit => return status(req, 413),
                Some(n) => n,
                None => return status(req, 411),
            };
            let mut body = Vec::with_capacity(len);
            if req
                .as_reader()
                .take(len as u64)
                .read_to_end(&mut body)
                .is_err()
                || body.len() != len
            {
                return status(req, 400);
            }
            let Ok(input) = serde_json::from_slice::<Value>(&body) else {
                return status(req, 400);
            };
            match state.with_store(|s| s.request(op, &key, input)) {
                Some(result) => reply(req, result),
                None => status(req, 503),
            }
        }
        _ => status(req, 404),
    }
}

fn route(url: &str) -> Option<Vec<String>> {
    let path = url.split(&['?', '#'][..]).next()?;
    let rest = path.strip_prefix('/')?;
    if rest.is_empty() {
        return Some(Vec::new());
    }
    rest.split('/').map(segment).collect()
}

fn segment(raw: &str) -> Option<String> {
    let s = decode(raw)?;
    (!s.is_empty() && s != "." && s != ".." && !s.contains(&['/', '\\', ':', '\0'][..]))
        .then_some(s)
}

fn decode(raw: &str) -> Option<String> {
    let b = raw.as_bytes();
    let bad = b.iter().enumerate().any(|(i, &c)| {
        c == b'%'
            && !b
                .get(i + 1..i + 3)
                .is_some_and(|h| h.iter().all(u8::is_ascii_hexdigit))
    });
    if bad {
        return None;
    }
    urlencoding::decode(raw).ok().map(Cow::into_owned)
}

fn header(req: &Request, name: &'static str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str().to_owned())
}

fn mime(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "glb" => "model/gltf-binary",
        _ => "application/octet-stream",
    }
}

fn reply(req: Request, result: Result<Value>) {
    let value = result.unwrap_or_else(|e| {
        eprintln!("prism-d: {e:#}");
        Value::Bool(false)
    });
    json(req, &value)
}

fn json(req: Request, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"false".to_vec());
    send(
        req,
        Response::from_data(body),
        "application/json; charset=utf-8",
    )
}

fn status(req: Request, code: u16) {
    send(
        req,
        Response::empty(StatusCode(code)),
        "text/plain; charset=utf-8",
    )
}

fn send<R: Read>(req: Request, mut response: Response<R>, content_type: &str) {
    response.add_header(field("Content-Type", content_type));
    for (name, value) in SECURITY {
        response.add_header(field(name, value));
    }
    let _ = req.respond(response);
}

fn field(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}
