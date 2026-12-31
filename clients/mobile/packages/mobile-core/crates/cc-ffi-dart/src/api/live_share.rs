use super::{core::CoreFailure, handler};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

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

#[derive(Clone, PartialEq, Eq)]
pub struct LiveShareProxyView {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub realm: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveShareFileView {
    pub name: String,
    pub content: String,
    pub media_type: Option<String>,
    pub truncated: bool,
}

impl From<cc_core::LiveSharePageView> for LiveSharePageView {
    fn from(v: cc_core::LiveSharePageView) -> Self {
        Self {
            tab_id: v.tab_id,
            kind: match v.kind {
                cc_core::LiveSharePageKind::Web => LiveSharePageKind::Web,
                cc_core::LiveSharePageKind::Local => LiveSharePageKind::Local,
                cc_core::LiveSharePageKind::File => LiveSharePageKind::File,
            },
            url: v.url,
            file_root_id: v.file_root_id,
            relative_path: v.relative_path,
            label: v.label,
            available: v.available,
        }
    }
}

impl From<cc_core::LiveShareViewState> for LiveShareViewState {
    fn from(v: cc_core::LiveShareViewState) -> Self {
        use cc_core::LiveShareStatus as S;
        Self {
            status: match v.status {
                S::Connecting => LiveShareStatus::Connecting,
                S::Connected => LiveShareStatus::Connected,
                S::Reconnecting => LiveShareStatus::Reconnecting,
                S::Offline => LiveShareStatus::Offline,
                S::Removed => LiveShareStatus::Removed,
                S::Unavailable => LiveShareStatus::Unavailable,
                S::Unsupported => LiveShareStatus::Unsupported,
            },
            title: v.title,
            entry_name: v.entry_name,
            viewing: v.viewing,
            greeted: v.greeted,
            follows: v.follows,
            following: v.following,
            pages: v.pages.into_iter().map(Into::into).collect(),
            shown: v.shown.map(Into::into),
            revision: v.revision,
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct LiveShareService {
    inner: cc_core::LiveShareService,
}

impl LiveShareService {
    pub(crate) fn new(inner: cc_core::LiveShareService) -> Self {
        Self { inner }
    }
    pub async fn open(
        &self,
        grant_id: String,
        host_device_id: String,
    ) -> Result<LiveShareViewer, CoreFailure> {
        let viewer = self.inner.open(grant_id, host_device_id).await?;
        Ok(LiveShareViewer { inner: viewer })
    }
}

#[frb(opaque)]
pub struct LiveShareViewer {
    inner: cc_core::LiveShareViewer,
}

impl LiveShareViewer {
    #[frb(sync)]
    pub fn state(&self) -> LiveShareViewState {
        self.inner.state().into()
    }
    pub fn states(&self, sink: StreamSink<LiveShareViewState>) {
        let mut states = self.inner.watch();
        handler::runtime().spawn(async move {
            let current = states.borrow_and_update().clone();
            if sink.add(current.into()).is_err() {
                return;
            }
            while states.changed().await.is_ok() {
                let state = states.borrow_and_update().clone();
                if sink.add(state.into()).is_err() {
                    return;
                }
            }
        });
    }
    #[frb(sync)]
    pub fn follow(&self) {
        self.inner.follow();
    }
    #[frb(sync)]
    pub fn show(&self, tab_id: String) {
        self.inner.show(tab_id);
    }
    #[frb(sync)]
    pub fn proxy(&self) -> LiveShareProxyView {
        let v = self.inner.proxy();
        LiveShareProxyView {
            host: v.host,
            port: v.port,
            username: v.username,
            password: v.password,
            realm: v.realm,
        }
    }
    pub async fn read_page(&self, tab_id: String) -> Result<LiveShareFileView, CoreFailure> {
        let v = self.inner.read_page(tab_id).await?;
        Ok(LiveShareFileView {
            name: v.name,
            content: v.content,
            media_type: v.media_type,
            truncated: v.truncated,
        })
    }
    #[frb(sync)]
    pub fn close(&self) {
        self.inner.close();
    }
}
