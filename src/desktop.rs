//! The desktop window and WebView live on the main thread. HTTP workers send
//! allow-listed requests through the event loop, never arbitrary JavaScript.
use crate::{ai, http};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    io::Cursor,
    path::Path,
    rc::Rc,
    sync::{mpsc, Arc},
    thread,
    time::Duration,
};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::run_return::EventLoopExtRunReturn,
    window::{Icon, WindowBuilder},
};
use wry::{NewWindowResponse, PageLoadEvent, WebContext, WebViewBuilder};

#[path = "folder_picker.rs"]
mod folder_picker;

type Reply = mpsc::SyncSender<Result<Value>>;
enum Message {
    Call(String, Value, Reply),
    Expired(String),
    Title(String),
    Workspace(Value),
    Stop,
    OwnerGone,
}

#[derive(Default)]
struct Viewer {
    project: Option<String>,
    connection: bool,
    pending: HashMap<String, Reply>,
}
impl Viewer {
    fn reset(&mut self) {
        self.project = None;
        self.connection = false;
        for (_, reply) in self.pending.drain() {
            let _ = reply.send(Err(anyhow!("画面が閉じられたか、作業が切り替わりました。")));
        }
    }
    fn receive(&mut self, raw: &str) {
        if raw.len() > ai::MAX_OUTPUT {
            return;
        }
        let Ok(mut message) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        match message["event"].as_str() {
            Some("ready") if message["version"] == 1 => {
                self.connection = message["connection"] == true;
                self.project = message["project"].as_str().map(str::to_owned);
            }
            Some("reply") => {
                let Some(id) = message["id"].as_str() else {
                    return;
                };
                if let Some(reply) = self.pending.remove(id) {
                    let result = match message["error"].as_str() {
                        Some(msg) => Err(anyhow!("{msg}")),
                        None => Ok(message["result"].take()),
                    };
                    let _ = reply.send(result);
                }
            }
            _ => {}
        }
    }
    fn dispatch(
        &mut self,
        web: &wry::WebView,
        id: &str,
        data: &Value,
        reply: &Reply,
    ) -> Result<()> {
        let method = data["method"].as_str().context("method")?;
        ensure!(
            ai::is_view_method(method) && data["input"].is_object(),
            "この操作には対応していません。"
        );
        let project = self.project.as_deref().context("画面の準備中です。")?;
        if data["project"].as_str().is_some_and(|key| key != project) {
            bail!("指定した作業をデスクトップで開いてください。")
        }
        ensure!(
            self.pending.len() < 4,
            "検査の応答を待ってから再試行してください。"
        );
        let packet = json!({"id":id,"project":project,"method":method,"input":data["input"]});
        let arg = serde_json::to_string(&packet.to_string())?;
        self.pending.insert(id.to_owned(), reply.clone());
        if let Err(e) = web.evaluate_script(&format!("window.__prismDispatch(JSON.parse({arg}))")) {
            self.pending.remove(id);
            return Err(e.into());
        }
        Ok(())
    }
}

fn icon() -> Option<Icon> {
    let ico = include_bytes!("../packaging/PRISM-D.ico");
    let mut png = png::Decoder::new(Cursor::new(ico.get(22..)?));
    png.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = png.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let frame = reader.next_frame(&mut buf).ok()?;
    Icon::from_rgba(buf, frame.width, frame.height).ok()
}

fn trusted(url: &str, root: &str) -> bool {
    url.split(['?', '#']).next() == Some(root)
}

pub fn run(
    server: tiny_http::Server,
    mut state: http::State,
    key: String,
    dir: &Path,
    url: &str,
) -> Result<()> {
    let mut events = EventLoopBuilder::<Message>::with_user_event().build();
    let mut owner = std::env::var("PRISM_MCP_OWNER").ok();
    let auto_project = std::env::var("PRISM_MCP_PROJECT").unwrap_or_default();
    if owner.is_some() {
        // Windows releases the lock even if the MCP process is terminated.
        // The child must not inherit the client's stdio handles.
        let lease = std::env::var_os("PRISM_MCP_LEASE").context("MCP lease")?;
        let proxy = events.create_proxy();
        thread::spawn(move || {
            if let Ok(file) = std::fs::File::open(lease) {
                let _ = fs2::FileExt::lock_shared(&file);
            }
            let _ = proxy.send_event(Message::OwnerGone);
        });
    }
    let window = WindowBuilder::new()
        .with_visible(owner.is_none())
        .with_title("PRISM-D")
        .with_window_icon(icon())
        .with_inner_size(LogicalSize::new(1360., 860.))
        .with_min_inner_size(LogicalSize::new(420., 480.))
        .build(&events)?;
    let send = events.create_proxy();
    state.assistant = Some(ai::Endpoint {
        key,
        handle: Box::new(move |data| {
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = mpsc::sync_channel(1);
            send.send_event(Message::Call(id.clone(), data, tx))
                .map_err(|_| anyhow!("アプリが終了しました。"))?;
            rx.recv_timeout(Duration::from_secs(120)).map_err(|_| {
                let _ = send.send_event(Message::Expired(id));
                anyhow!(
                    "応答を取得できませんでした。長い検査には prism_submit を使用してください。"
                )
            })?
        }),
    });
    let state = Arc::new(state);
    let stop = events.create_proxy();
    let service = {
        let service = state.clone();
        thread::spawn(move || {
            let result = http::run(server, &service, None);
            let _ = stop.send_event(Message::Stop);
            result
        })
    };
    let viewer = Rc::new(RefCell::new(Viewer::default()));
    let mut show = || -> Result<()> {
        let mut context = WebContext::new(Some(dir.join("cache").join("WebView2")));
        let origin = url.to_owned();
        let source = origin.clone();
        let incoming = viewer.clone();
        let navigation = viewer.clone();
        let title = events.create_proxy();
        let pick = events.create_proxy();
        let mut picker = folder_picker::FolderPicker::default();
        let popup = format!("{url}panel.html");
        let command = std::env::current_exe()?;
        let data = std::env::current_dir()?.join(dir);
        let last_path = dir.join("cache").join("LastWorkspace.json");
        let last = std::fs::read(&last_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<String>(&bytes).ok())
            .filter(|id| {
                id.is_empty() || id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
            });
        let remember = owner.is_none();
        let connection = json!({"command":command,"directory":data,"lastProject":last,"managed":owner.is_some(),"blender":crate::engine_executable("blender"),"angelo":crate::engine_executable("angelo")});
        let mut bootstrap=format!(
            "if(window.top===window && location.origin==={}) Object.defineProperty(window,'__prismConnection',{{value:Object.freeze({connection})}});",
            serde_json::to_string(url.trim_end_matches('/'))?
        );
        if owner.is_some() {
            bootstrap.push_str(&format!(
                "if(window.top===window && location.origin==={}) if(!sessionStorage.getItem('prismTakenOver'))sessionStorage.setItem('astraCurrentProject',{});",
                serde_json::to_string(url.trim_end_matches('/'))?,serde_json::to_string(&auto_project)?
            ));
        }
        let closer = events.create_proxy();
        let mut closing = false;
        let web = WebViewBuilder::new_with_web_context(&mut context)
            .with_initialization_script(&bootstrap)
            .with_url(url)
            .with_background_color((246, 248, 255, 255))
            .with_devtools(false)
            .with_navigation_handler(move |url| trusted(&url, &origin))
            .with_new_window_req_handler(move |target, _| {
                if target == popup {
                    NewWindowResponse::Allow
                } else {
                    NewWindowResponse::Deny
                }
            })
            .with_on_page_load_handler(move |event, _| {
                if matches!(event, PageLoadEvent::Started) {
                    navigation.borrow_mut().reset()
                }
            })
            .with_document_title_changed_handler(move |s| {
                let _ = title.send_event(Message::Title(s));
            })
            .with_ipc_handler(move |request| {
                if trusted(&request.uri().to_string(), &source) {
                    let body = request.body();
                    if body.len() <= 8192 {
                        if let Ok(value) = serde_json::from_str::<Value>(body) {
                            if remember && value["event"] == "ready" && value["version"] == 1 {
                                if let Some(key) = value["project"].as_str().filter(|id| {
                                    id.is_empty()
                                        || id.len() == 32
                                            && id.bytes().all(|b| b.is_ascii_hexdigit())
                                }) {
                                    if let Some(parent) = last_path.parent() {
                                        if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(parent)
                                        {
                                            if serde_json::to_writer(&mut tmp, &key).is_ok() {
                                                let _ = tmp.persist(&last_path);
                                            }
                                        }
                                    }
                                }
                            }
                            if value["event"] == "closed" {
                                let _ = pick.send_event(Message::Stop);
                                return;
                            }
                            if value["event"] == "workspace" {
                                let _ = pick.send_event(Message::Workspace(value));
                                return;
                            }
                        }
                    }
                    incoming.borrow_mut().receive(body);
                }
            })
            .build(&window)
            .context("WebView2 の起動に失敗しました。WebView2 Runtime を確認してください。")?;
        events.run_return(|event, _, flow| {
            *flow = ControlFlow::Wait;
            match event {
                Event::WindowEvent {
                    event: WindowEvent::CloseRequested,
                    ..
                }
                if !closing && owner.is_none() => {
                    closing=true;
                    // Give the viewer time to commit the final camera/selection
                    // before closing the listener, even on the title-bar X.
                    let _=web.evaluate_script("Promise.resolve(window.__prismFlush?.()).finally(()=>window.ipc.postMessage(JSON.stringify({event:'closed'})))");
                    let retry=closer.clone();
                    thread::spawn(move||{
                        thread::sleep(Duration::from_secs(3));
                        let _=retry.send_event(Message::Stop);
                    });
                }
                Event::WindowEvent{event:WindowEvent::CloseRequested,..}
                | Event::UserEvent(Message::Stop) => {
                    *flow = ControlFlow::Exit;
                }
                Event::UserEvent(Message::Title(title)) => window.set_title(&title),
                Event::UserEvent(Message::Workspace(message)) => {
                    let result=picker.handle(&state,&window,&message);
                    let reply=match result{
                        Ok(value)=>json!({"id":message["id"],"value":value}),
                        Err(error)=>json!({"id":message["id"],"error":error.to_string()})
                    };
                    if let Ok(arg)=serde_json::to_string(&reply.to_string()){
                        let _=web.evaluate_script(&format!("window.__prismFolderReply?.(JSON.parse({arg}))"));
                    }
                }
                Event::UserEvent(Message::OwnerGone) if owner.is_some() => {
                    *flow = ControlFlow::Exit;
                }
                Event::UserEvent(Message::Expired(id)) => {
                    viewer.borrow_mut().pending.remove(&id);
                }
                Event::UserEvent(Message::Call(id, data, reply)) => {
                    if data["method"] == "focus" || data["method"]=="present" &&
                        owner.as_deref().is_none_or(|key|data["owner"]==key) &&
                        data["project"].as_str().is_none_or(|p|viewer.borrow().project.as_deref()==Some(p)) {
                        if owner.is_some(){
                            let _=web.evaluate_script("sessionStorage.setItem('prismTakenOver','1');window.dispatchEvent(new Event('prism-takeover'))");
                        }
                        owner=None;
                        window.set_visible(true);
                        window.set_minimized(false);
                        window.set_focus();
                        let _ = reply.send(Ok(Value::Bool(true)));
                    } else if data["method"]=="status" {
                        let v=viewer.borrow();
                        let _=reply.send(Ok(json!({"connected":true,"ready":v.project.is_some(),"project":v.project,"connectionSetup":v.connection,"managed":owner.is_some(),"owned":owner.as_deref().is_some_and(|key|data["owner"]==key)})));
                    } else if owner.as_deref().is_some_and(|key|data["owner"]!=key) {
                        let _=reply.send(Err(anyhow!("別の AI セッションが検査中です。終了後に再試行してください。")));
                    } else if let Err(e) = viewer.borrow_mut().dispatch(&web, &id, &data, &reply) {
                        let _ = reply.send(Err(e));
                    }
                }
                _ => {}
            }
        });
        Ok(())
    };
    let result = show();
    viewer.borrow_mut().reset();
    state.close();
    let shutdown = service
        .join()
        .map_err(|_| anyhow!("ローカルサーバーが異常終了しました。"))?;
    result.and(shutdown)
}
