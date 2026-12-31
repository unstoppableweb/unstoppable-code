use super::{CoreFailure, CoreInner};
use crate::ports::{LiveShareEnd, LiveShareLink, LiveShareOpen, LiveShareSignal, LiveShareView};
use cc_protocol::live_share::{FEATURE_LAYOUT, FEATURE_TUNNEL, Layout, Target};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::{oneshot, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveShareStatus {
    Connecting,
    Connected,
    Reconnecting,
    Offline,
    Removed,
    Unavailable,
    Unsupported,
}

impl LiveShareStatus {
    pub fn ended(self) -> bool {
        matches!(self, Self::Removed | Self::Unavailable | Self::Unsupported)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveSharePageKind {
    Web,
    Local,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveSharePageView {
    pub tab_id: String,
    pub kind: LiveSharePageKind,
    pub url: Option<String>,
    pub file_root_id: Option<String>,
    pub relative_path: Option<String>,
    pub label: String,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveShareViewState {
    pub status: LiveShareStatus,
    pub title: Option<String>,
    pub entry_name: Option<String>,
    pub viewing: u64,
    pub greeted: bool,
    pub follows: bool,
    pub following: bool,
    pub pages: Vec<LiveSharePageView>,
    pub shown: Option<LiveSharePageView>,
    pub revision: u64,
}

impl Default for LiveShareViewState {
    fn default() -> Self {
        Self {
            status: LiveShareStatus::Connecting,
            title: None,
            entry_name: None,
            viewing: 0,
            greeted: false,
            follows: false,
            following: true,
            pages: Vec::new(),
            shown: None,
            revision: 0,
        }
    }
}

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveShareFileView {
    pub name: String,
    pub content: String,
    pub media_type: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Default)]
pub(crate) struct Model {
    state: LiveShareViewState,
    layout: Layout,
    tunnels: bool,
    picked: Option<String>,
    restarted: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Effect {
    None,
    Follow(bool),
    Close,
}

fn label(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    rest[..end].to_owned()
}

impl Model {
    pub(crate) fn state(&self) -> &LiveShareViewState {
        &self.state
    }

    fn page(&self, tab_id: &str) -> Option<LiveSharePageView> {
        let tab = self.layout.tab(tab_id)?;
        Some(match &tab.target {
            Target::External { url } => LiveSharePageView {
                tab_id: tab.tab_id.clone(),
                kind: LiveSharePageKind::Web,
                url: Some(url.clone()),
                file_root_id: None,
                relative_path: None,
                label: label(url),
                available: true,
            },
            Target::DevServer { url, .. } => LiveSharePageView {
                tab_id: tab.tab_id.clone(),
                kind: LiveSharePageKind::Local,
                url: Some(url.clone()),
                file_root_id: None,
                relative_path: None,
                label: label(url),
                available: self.tunnels,
            },
            Target::File {
                file_root_id,
                relative_path,
            } => LiveSharePageView {
                tab_id: tab.tab_id.clone(),
                kind: LiveSharePageKind::File,
                url: None,
                file_root_id: Some(file_root_id.clone()),
                relative_path: Some(relative_path.clone()),
                label: relative_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(relative_path)
                    .to_owned(),
                available: true,
            },
        })
    }

    fn project(&mut self) {
        if self.state.status.ended() || !self.state.follows {
            self.state.pages.clear();
            self.state.shown = None;
            return;
        }
        let ids: Vec<String> = self.layout.tabs.iter().map(|t| t.tab_id.clone()).collect();
        self.state.pages = ids.iter().filter_map(|id| self.page(id)).collect();
        let shown = if self.state.following {
            self.layout.followed.clone()
        } else {
            self.picked.clone()
        };
        self.state.shown = shown.and_then(|id| self.page(&id));
        self.state.revision = self.layout.revision;
    }

    pub(crate) fn signal(&mut self, signal: LiveShareSignal) -> Effect {
        if self.state.status.ended() {
            return Effect::None;
        }
        let mut effect = Effect::None;
        match signal {
            LiveShareSignal::Link(link) => {
                if link == LiveShareLink::Connected {
                    self.restarted = true;
                }
                self.state.status = match link {
                    LiveShareLink::Connecting => LiveShareStatus::Connecting,
                    LiveShareLink::Connected => LiveShareStatus::Connected,
                    LiveShareLink::Reconnecting => LiveShareStatus::Reconnecting,
                    LiveShareLink::Offline => LiveShareStatus::Offline,
                };
            }
            LiveShareSignal::Hello(hello) => {
                self.state.greeted = true;
                self.state.title = Some(hello.title.clone());
                self.state.entry_name = hello.entry_name.clone();
                self.state.viewing = hello.viewing;
                self.state.follows = hello.serves(FEATURE_LAYOUT);
                self.tunnels = hello.serves(FEATURE_TUNNEL);
            }
            LiveShareSignal::Layout(layout) => {
                if !self.restarted && layout.revision < self.layout.revision {
                    return Effect::None;
                }
                self.restarted = false;
                self.layout = layout;
                if !self.state.following
                    && self
                        .picked
                        .as_deref()
                        .is_none_or(|id| self.layout.tab(id).is_none())
                {
                    self.state.following = true;
                    self.picked = None;
                    effect = Effect::Follow(true);
                }
            }
            LiveShareSignal::Ended(end) => {
                self.state.status = match end {
                    LiveShareEnd::Removed => LiveShareStatus::Removed,
                    LiveShareEnd::Unavailable => LiveShareStatus::Unavailable,
                    LiveShareEnd::Unsupported => LiveShareStatus::Unsupported,
                };
                self.layout = Layout::default();
                effect = Effect::Close;
            }
        }
        self.project();
        effect
    }

    pub(crate) fn follow(&mut self) -> Effect {
        if self.state.status.ended() || self.state.following {
            return Effect::None;
        }
        self.state.following = true;
        self.picked = None;
        self.project();
        Effect::Follow(true)
    }

    pub(crate) fn show(&mut self, tab_id: &str) -> Effect {
        if self.state.status.ended() || self.layout.tab(tab_id).is_none() {
            return Effect::None;
        }
        let was = self.state.following;
        self.state.following = false;
        self.picked = Some(tab_id.to_owned());
        self.project();
        if was {
            Effect::Follow(false)
        } else {
            Effect::None
        }
    }

    pub(crate) fn left(&mut self) -> Effect {
        self.signal(LiveShareSignal::Ended(LiveShareEnd::Unavailable))
    }
}

struct Shared {
    model: Mutex<Model>,
    state: watch::Sender<LiveShareViewState>,
    view: Mutex<Option<Arc<dyn LiveShareView>>>,
}

impl Shared {
    fn apply(&self, change: impl FnOnce(&mut Model) -> Effect) {
        let (effect, state) = {
            let mut model = self.model.lock().unwrap_or_else(PoisonError::into_inner);
            let effect = change(&mut model);
            (effect, model.state().clone())
        };
        let view = self
            .view
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        match (effect, view) {
            (Effect::Follow(following), Some(view)) => view.follow(following),
            (Effect::Close, Some(view)) => view.close(),
            _ => {}
        }
        self.state.send_if_modified(|current| {
            let changed = *current != state;
            *current = state;
            changed
        });
    }
}

#[derive(Clone)]
pub struct LiveShareService {
    inner: Arc<CoreInner>,
}

impl LiveShareService {
    pub(crate) fn new(inner: Arc<CoreInner>) -> Self {
        Self { inner }
    }

    pub async fn open(
        &self,
        grant_id: String,
        host_device_id: String,
    ) -> Result<LiveShareViewer, CoreFailure> {
        let Some(connector) = self.inner.live_share.get().cloned() else {
            return Err(CoreFailure::local("capability_unavailable"));
        };
        let (state, rx) = watch::channel(LiveShareViewState::default());
        let shared = Arc::new(Shared {
            model: Mutex::new(Model::default()),
            state,
            view: Mutex::new(None),
        });
        let signals = Arc::downgrade(&shared);
        let (done, closed) = oneshot::channel::<()>();
        let opened = shared.clone();
        let view = self
            .inner
            .scoped(move |app, scope| async move {
                let (name, platform) = app.device();
                let request = LiveShareOpen {
                    grant_id,
                    host_device_id,
                    name: name.to_owned(),
                    platform: platform.to_owned(),
                };
                let view = connector
                    .open(
                        request,
                        Arc::new(move |signal| {
                            if let Some(shared) = signals.upgrade() {
                                shared.apply(|model| model.signal(signal));
                            }
                        }),
                    )
                    .await?;
                *opened.view.lock().unwrap_or_else(PoisonError::into_inner) = Some(view.clone());
                view.follow(true);
                let left = scope.ended();
                let watched = Arc::downgrade(&opened);
                tokio::spawn(async move {
                    tokio::select! {
                        () = left => {
                            if let Some(shared) = watched.upgrade() {
                                shared.apply(Model::left);
                            }
                        }
                        _ = closed => {}
                    }
                });
                Ok(view)
            })
            .await?;
        Ok(LiveShareViewer {
            shared,
            view,
            rx,
            _done: done,
        })
    }
}

pub struct LiveShareViewer {
    shared: Arc<Shared>,
    view: Arc<dyn LiveShareView>,
    rx: watch::Receiver<LiveShareViewState>,
    _done: oneshot::Sender<()>,
}

impl LiveShareViewer {
    pub fn state(&self) -> LiveShareViewState {
        self.rx.borrow().clone()
    }

    pub async fn changed(&mut self) -> Option<LiveShareViewState> {
        self.rx.changed().await.ok()?;
        Some(self.rx.borrow_and_update().clone())
    }

    pub fn watch(&self) -> watch::Receiver<LiveShareViewState> {
        self.rx.clone()
    }

    pub fn follow(&self) {
        self.shared.apply(Model::follow);
    }

    pub fn show(&self, tab_id: String) {
        self.shared.apply(|model| model.show(&tab_id));
    }

    pub fn proxy(&self) -> LiveShareProxyView {
        let proxy = self.view.proxy();
        LiveShareProxyView {
            host: "127.0.0.1".into(),
            port: proxy.port,
            username: proxy.username,
            password: proxy.password,
            realm: proxy.realm,
        }
    }

    pub async fn read_page(&self, tab_id: String) -> Result<LiveShareFileView, CoreFailure> {
        let target = {
            let model = self
                .shared
                .model
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            model
                .page(&tab_id)
                .filter(|page| page.kind == LiveSharePageKind::File)
        };
        let (Some(root), Some(path)) = target
            .map(|page| (page.file_root_id, page.relative_path))
            .unwrap_or_default()
        else {
            return Err(CoreFailure::local("not_found"));
        };
        let value = self.view.read_file(root, path).await?;
        let text = |key: &str| value[key].as_str().map(String::from);
        if value["encoding"] != "utf8" {
            return Err(CoreFailure::local("unsupported_file"));
        }
        Ok(LiveShareFileView {
            name: text("name").unwrap_or_default(),
            content: text("content").unwrap_or_default(),
            media_type: text("mediaType"),
            truncated: value["truncated"] == true,
        })
    }

    pub fn close(&self) {
        self.view.close();
    }
}

impl Drop for LiveShareViewer {
    fn drop(&mut self) {
        self.view.close();
    }
}
