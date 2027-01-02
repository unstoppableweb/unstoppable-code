use super::core::CoreFailure;
use flutter_rust_bridge::frb;

#[derive(Clone, PartialEq, Eq)]
pub struct LiveShareProxyView {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub realm: String,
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

impl From<cc_core::PreviewScriptView> for PreviewScriptView {
    fn from(v: cc_core::PreviewScriptView) -> Self {
        Self {
            name: v.name,
            patterns: v
                .patterns
                .into_iter()
                .map(|p| PreviewPatternView {
                    pattern: p.pattern,
                    label: p.label,
                })
                .collect(),
            lines: v.lines,
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct PreviewService {
    inner: cc_core::PreviewService,
}

impl PreviewService {
    pub(crate) fn new(inner: cc_core::PreviewService) -> Self {
        Self { inner }
    }
    pub async fn open(&self) -> Result<PreviewViewer, CoreFailure> {
        let viewer = self.inner.open().await?;
        Ok(PreviewViewer { inner: viewer })
    }
    pub async fn servers(
        &self,
        project_id: String,
        worktree_id: String,
    ) -> Result<Vec<PreviewScriptView>, CoreFailure> {
        let scripts = self.inner.servers(project_id, worktree_id).await?;
        Ok(scripts.into_iter().map(Into::into).collect())
    }
}

#[frb(opaque)]
pub struct PreviewViewer {
    inner: cc_core::PreviewViewer,
}

impl PreviewViewer {
    #[frb(sync)]
    pub fn status(&self) -> PreviewStatus {
        match self.inner.status() {
            cc_core::PreviewStatus::Open => PreviewStatus::Open,
            cc_core::PreviewStatus::Off => PreviewStatus::Off,
            cc_core::PreviewStatus::Ended => PreviewStatus::Ended,
        }
    }
    pub async fn ended(&self) {
        self.inner.ended().await;
    }
    #[frb(sync)]
    pub fn proxy(&self) -> Option<LiveShareProxyView> {
        self.inner.proxy().map(|v| LiveShareProxyView {
            host: v.host,
            port: v.port,
            username: v.username,
            password: v.password,
            realm: v.realm,
        })
    }
    #[frb(sync)]
    pub fn close(&self) {
        self.inner.close();
    }
}
