//! One MCP connection owns at most one on-demand WebView2 process.
//! Releasing our private file lock cannot shut down another desktop instance.
use super::{call, is_view_method, request, session_info};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    os::windows::process::CommandExt,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Session {
    lease: Option<tempfile::NamedTempFile>,
    child: Option<Child>,
    owner: String,
    jobs: HashSet<String>,
    completed: VecDeque<(String, Value)>,
    slots: [Option<Value>; 6],
}

impl Session {
    fn close(&mut self) {
        self.jobs.clear();
        self.lease.take();
        if let Some(mut child) = self.child.take() {
            // A user can take the window over. Never forcibly terminate it.
            let until = Instant::now() + Duration::from_secs(5);
            while matches!(child.try_wait(), Ok(None)) && Instant::now() < until {
                thread::sleep(Duration::from_millis(50));
            }
        }
    }

    fn connect(&mut self, dir: &Path, project: Option<&str>, method: &str) -> Result<Value> {
        if let Some(child) = self.child.as_mut() {
            if child.try_wait()?.is_some() {
                self.close();
            }
        }
        let mut info = session_info(dir)?;
        if info.is_none() && self.child.is_none() {
            ensure!(
                !matches!(method, "getResults" | "cancel"),
                "検査を実行した画面が閉じています。"
            );
            if let Some(key) = project {
                let info = super::Store::ai_readonly(dir)?.request(
                    "workspace",
                    key,
                    json!({"action":"info"}),
                )?;
                ensure!(info["id"] == key, "対象の作業フォルダが見つかりません。");
            }
            self.owner = uuid::Uuid::new_v4().to_string();
            let lease = tempfile::NamedTempFile::new()?;
            fs2::FileExt::lock_exclusive(lease.as_file())?;
            self.child = Some(
                Command::new(std::env::current_exe()?)
                    .inherit_handles(false)
                    .env("PRISM_MCP_LEASE", lease.path())
                    .arg("--data-dir")
                    .arg(dir)
                    .args(["--port", "0"])
                    .env("PRISM_MCP_OWNER", &self.owner)
                    .env("PRISM_MCP_PROJECT", project.unwrap_or(""))
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .context("PRISM-D を起動できませんでした。")?,
            );
            self.lease = Some(lease);
        }
        let deadline = Instant::now() + Duration::from_secs(75);
        loop {
            if let Some(server) = info {
                let status = request(&server, &json!({"method":"status","owner":self.owner}))?;
                if status["owned"] != true {
                    self.child.take();
                    self.lease.take();
                    ensure!(
                        status["managed"] != true,
                        "別の AI セッションが検査中です。終了後に再試行してください。"
                    );
                }
                if status["ready"] == true {
                    return Ok(server);
                }
            }
            if let Some(child) = self.child.as_mut() {
                if child.try_wait()?.is_some() {
                    bail!("PRISM-D を起動できません。データフォルダの使用状況を確認してください。")
                }
            }
            ensure!(
                Instant::now() < deadline,
                "画面の準備がタイムアウトしました。"
            );
            thread::sleep(Duration::from_millis(150));
            info = session_info(dir)?;
        }
    }

    fn invoke(
        &mut self,
        dir: &Path,
        project: Option<&str>,
        method: &str,
        input: Value,
    ) -> Result<Value> {
        if method == "getSelectedEdges" && input["source"] == "editor" {
            return call(dir, project, method, input);
        }
        if !is_view_method(method) {
            return call(dir, project, method, input);
        }
        if method == "getResults" {
            if let Some(index) = self.completed.iter().position(|(id, _)| input["id"] == *id) {
                return Ok(self.completed.remove(index).unwrap().1);
            }
        }
        let previous = self.owner.clone();
        let result = (|| {
            let server = self.connect(dir, project, method)?;
            let send = |method: &str, args: &Value| {
                request(
                    &server,
                    &json!({
                        "method":method,"input":args,"project":project,"owner":self.owner
                    }),
                )
            };
            // Restore the session's A/B choices across separate inspections.
            if previous != self.owner {
                for saved in self.slots.iter().flatten() {
                    if method != "loadModel" || saved["slot"] != input["slot"] {
                        send("loadModel", saved)?;
                    }
                }
            }
            send(method, &input)
        })();
        if let Ok(value) = &result {
            match method {
                "present" => {
                    self.child.take();
                    self.lease.take();
                    self.slots = Default::default();
                }
                "loadModel" if self.child.is_some() => {
                    let slot = ["a", "b", "c", "d", "e", "f"]
                        .iter()
                        .position(|s| input["slot"] == *s)
                        .context("画面 ID が不正です。")?;
                    self.slots[slot] = Some(input);
                }
                "submit" => {
                    if let Some(id) = value["id"].as_str() {
                        self.jobs.insert(id.to_owned());
                    }
                }
                "getResults" | "cancel"
                    if method == "cancel"
                        || matches!(
                            value["state"].as_str(),
                            Some("completed" | "failed" | "cancelled")
                        ) =>
                {
                    if let Some(id) = input["id"].as_str() {
                        self.jobs.remove(id);
                    }
                }
                _ => {}
            }
        }
        if self.jobs.is_empty()
            && (result.is_err()
                || matches!(
                    method,
                    "inspect" | "getResults" | "cancel" | "proposeLibrary"
                ))
        {
            self.close();
        }
        result
    }

    // An asynchronous inspection can finish while the MCP client is idle.
    // Keep only the last four unread reports, never the WebView or its GPU data.
    fn collect(&mut self, dir: &Path, project: Option<&str>) {
        for id in self.jobs.clone() {
            if self.child.is_none() {
                break;
            }
            match self.invoke(dir, project, "getResults", json!({"id":id})) {
                Ok(report) if !self.jobs.contains(&id) => {
                    if self.completed.len() == 4 {
                        self.completed.pop_front();
                    }
                    self.completed.push_back((id, report));
                }
                Err(_) => {
                    self.close();
                    break;
                }
                _ => {}
            }
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.close()
    }
}

pub fn run_mcp(dir: &Path, project: Option<&str>, reviewer: bool) -> Result<()> {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    thread::scope(|scope| {
        let (send, receive) = sync_channel::<(String, Value)>(0);
        let (reply, result) = sync_channel(0);
        scope.spawn(move || {
            let mut session = Session::default();
            loop {
                let next = if session.child.is_some() && !session.jobs.is_empty() {
                    match receive.recv_timeout(Duration::from_secs(2)) {
                        Ok(args) => Some(args),
                        Err(RecvTimeoutError::Timeout) => {
                            session.collect(dir, project);
                            continue;
                        }
                        Err(RecvTimeoutError::Disconnected) => None,
                    }
                } else {
                    receive.recv().ok()
                };
                let Some((method, input)) = next else { break };
                if reply
                    .send(session.invoke(dir, project, &method, input))
                    .is_err()
                {
                    break;
                }
            }
        });
        crate::mcp::run(reviewer, move |method, input| {
            send.send((method.to_string(), input))
                .context("MCP セッション終了")?;
            result.recv().context("MCP 応答なし")?
        })
    })
}
