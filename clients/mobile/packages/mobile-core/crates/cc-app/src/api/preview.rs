use super::{CoreFailure, CoreInner};
use crate::{chats::Peer, ports::PreviewView};
use cc_domain::dart::{Dv, DvMap};
use cc_protocol::{dto::desktop_value, rpc};
use serde_json::json;
use std::sync::Arc;

const OUTPUT_LINES: u64 = 500;
const MAX_PATTERNS: usize = 8;
const MAX_PATTERN_LENGTH: usize = 1000;

#[derive(Clone, PartialEq, Eq)]
pub struct LiveShareProxyView {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub realm: String,
}

impl std::fmt::Debug for LiveShareProxyView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveShareProxyView")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .field("realm", &self.realm)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewStatus {
    Open,
    Off,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewPatternView {
    pub pattern: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewScriptView {
    pub name: String,
    pub patterns: Vec<PreviewPatternView>,
    pub lines: Vec<String>,
}

#[derive(Clone)]
pub struct PreviewService {
    inner: Arc<CoreInner>,
    computer: Peer,
}

impl PreviewService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: Peer) -> Self {
        Self { inner, computer }
    }

    pub async fn open(&self) -> Result<PreviewViewer, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        let view = self
            .inner
            .run(scope.within(async move {
                let hello = app.host_hello(&computer).await?;
                if !rpc::offers_web_preview(&hello) {
                    return Ok(None);
                }
                app.open_preview(&computer).await.map(Some)
            }))
            .await?;
        Ok(PreviewViewer { view })
    }

    pub async fn servers(
        &self,
        project_id: String,
        worktree_id: String,
    ) -> Result<Vec<PreviewScriptView>, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                let rx = app.request(
                    &computer,
                    "script:load-worktree-runs",
                    vec![json!({
                        "projectId": project_id,
                        "worktreeId": worktree_id,
                        "maxLines": OUTPUT_LINES,
                    })],
                )?;
                let value = rx
                    .await
                    .unwrap_or_else(|_| Err(rpc::ended("session_ended")))?;
                Ok(running_scripts(&desktop_value(&value)))
            }))
            .await
    }
}

fn running_scripts(runs: &Dv) -> Vec<PreviewScriptView> {
    let Some(runs) = runs.elements() else {
        return Vec::new();
    };
    runs.into_iter()
        .filter_map(|run| {
            let run = run.object();
            if !matches!(run.get("status").as_str(), Some("running")) {
                return None;
            }
            let script = run.get("script").object();
            let patterns = patterns(script.get("devServerPattern"));
            if patterns.is_empty() {
                return None;
            }
            let lines = run
                .get("outputLines")
                .elements()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|line| line.as_str().map(str::to_owned))
                .collect();
            Some(PreviewScriptView {
                name: text(script, "name").unwrap_or_default(),
                patterns,
                lines,
            })
        })
        .collect()
}

fn text(map: &DvMap, key: &str) -> Option<String> {
    map.get(key)
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn patterns(value: &Dv) -> Vec<PreviewPatternView> {
    let entries = match value.elements() {
        Some(entries) => entries,
        None => vec![value],
    };
    entries
        .into_iter()
        .filter_map(|entry| match entry {
            Dv::Str(pattern) => Some(PreviewPatternView {
                pattern: pattern.trim().to_owned(),
                label: None,
            }),
            Dv::Map(entry) => Some(PreviewPatternView {
                pattern: text(entry, "pattern")?,
                label: text(entry, "label"),
            }),
            _ => None,
        })
        .filter(|p| !p.pattern.is_empty() && p.pattern.len() <= MAX_PATTERN_LENGTH)
        .take(MAX_PATTERNS)
        .collect()
}

pub struct PreviewViewer {
    view: Option<Arc<dyn PreviewView>>,
}

impl PreviewViewer {
    pub fn status(&self) -> PreviewStatus {
        match &self.view {
            None => PreviewStatus::Off,
            Some(view) if *view.ended().borrow() => PreviewStatus::Ended,
            Some(_) => PreviewStatus::Open,
        }
    }

    pub async fn ended(&self) {
        let Some(view) = &self.view else {
            return;
        };
        let mut ended = view.ended();
        let _ = ended.wait_for(|ended| *ended).await;
    }

    pub fn proxy(&self) -> Option<LiveShareProxyView> {
        let view = self.view.as_ref()?;
        let proxy = view.proxy();
        Some(LiveShareProxyView {
            host: "127.0.0.1".into(),
            port: proxy.port,
            username: proxy.username,
            password: proxy.password,
            realm: proxy.realm,
        })
    }

    pub fn close(&self) {
        if let Some(view) = &self.view {
            view.close();
        }
    }
}

impl Drop for PreviewViewer {
    fn drop(&mut self) {
        self.close();
    }
}
