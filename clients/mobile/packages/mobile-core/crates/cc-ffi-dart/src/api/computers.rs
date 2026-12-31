use super::{core::CoreFailure, handler};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppLifecycle {
    Resumed,
    Inactive,
    Hidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkPhase {
    Disconnected,
    Connecting,
    Pairing,
    Connected,
    Reconnecting,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusTone {
    Success,
    Active,
    Warning,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeCode {
    SavedUnreadable,
    SignInExpired,
    AccessUnavailable,
    ComputerUnavailable,
    SaveFailed,
    ForgetFailed,
    Transport,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub code: NoticeCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedComputerView {
    pub computer_id: String,
    pub name: String,
    pub reconnect: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupRow {
    pub computer_id: String,
    pub name: String,
    pub saved: bool,
    pub reconnect: bool,
    pub busy: bool,
    pub label: String,
    pub tone: StatusTone,
    pub pairing_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitcherRow {
    pub computer_id: String,
    pub name: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionView {
    pub computer_id: String,
    pub phase: LinkPhase,
    pub pairing_code: Option<String>,
    pub host_name: Option<String>,
    pub error: Option<String>,
    pub can_reconnect: bool,
    pub recovery_expired: bool,
    pub reconnect_notice_visible: bool,
    pub session: u64,
    pub voice_call: bool,
    pub orchestrator_name: Option<String>,
    pub orchestrator_glyph: Option<super::chats::BotGlyphView>,
    pub custom_bots: Vec<CustomBotView>,
    pub decisions: super::decisions::DecisionsSupport,
    pub bots_changes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomBotView {
    pub bot_id: String,
    pub project_id: String,
    pub primary_scope_id: String,
    pub name: String,
    pub glyph: Option<super::chats::BotGlyphView>,
    pub primary_chat_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountView {
    pub revision: u64,
    pub binding: u64,
    pub ready: bool,
    pub busy: bool,
    pub finding: bool,
    pub access_denied: bool,
    pub access_status: Option<u16>,
    pub discovered: bool,
    pub offline: bool,
    pub error: Option<Notice>,
    pub setup_notice: Option<String>,
    pub selected: Option<String>,
    pub selected_name: Option<String>,
    pub has_selected_computer: bool,
    pub saved: Vec<SavedComputerView>,
    pub selectable: Vec<String>,
    pub connected: Vec<String>,
    pub setup_rows: Vec<SetupRow>,
    pub switcher: Vec<SwitcherRow>,
    pub connections: Vec<ConnectionView>,
}

impl From<cc_core::LinkPhase> for LinkPhase {
    fn from(p: cc_core::LinkPhase) -> Self {
        use cc_core::LinkPhase as P;
        match p {
            P::Disconnected => Self::Disconnected,
            P::Connecting => Self::Connecting,
            P::Pairing => Self::Pairing,
            P::Connected => Self::Connected,
            P::Reconnecting => Self::Reconnecting,
            P::Failed => Self::Failed,
        }
    }
}

impl From<cc_core::StatusTone> for StatusTone {
    fn from(t: cc_core::StatusTone) -> Self {
        use cc_core::StatusTone as T;
        match t {
            T::Success => Self::Success,
            T::Active => Self::Active,
            T::Warning => Self::Warning,
            T::Neutral => Self::Neutral,
        }
    }
}

impl From<cc_core::NoticeCode> for NoticeCode {
    fn from(c: cc_core::NoticeCode) -> Self {
        use cc_core::NoticeCode as C;
        match c {
            C::SavedUnreadable => Self::SavedUnreadable,
            C::SignInExpired => Self::SignInExpired,
            C::AccessUnavailable => Self::AccessUnavailable,
            C::ComputerUnavailable => Self::ComputerUnavailable,
            C::SaveFailed => Self::SaveFailed,
            C::ForgetFailed => Self::ForgetFailed,
            C::Transport => Self::Transport,
        }
    }
}

impl From<cc_core::AccountView> for AccountView {
    fn from(v: cc_core::AccountView) -> Self {
        Self {
            revision: v.revision,
            binding: v.binding,
            ready: v.ready,
            busy: v.busy,
            finding: v.finding,
            access_denied: v.access_denied,
            access_status: v.access_status,
            discovered: v.discovered,
            offline: v.offline,
            error: v.error.map(|n| Notice {
                code: n.code.into(),
                message: n.message,
            }),
            setup_notice: v.setup_notice,
            selected: v.selected,
            selected_name: v.selected_name,
            has_selected_computer: v.has_selected_computer,
            saved: v
                .saved
                .into_iter()
                .map(|c| SavedComputerView {
                    computer_id: c.computer_id,
                    name: c.name,
                    reconnect: c.reconnect,
                })
                .collect(),
            selectable: v.selectable,
            connected: v.connected,
            setup_rows: v
                .setup_rows
                .into_iter()
                .map(|r| SetupRow {
                    computer_id: r.computer_id,
                    name: r.name,
                    saved: r.saved,
                    reconnect: r.reconnect,
                    busy: r.busy,
                    label: r.label,
                    tone: r.tone.into(),
                    pairing_code: r.pairing_code,
                })
                .collect(),
            switcher: v
                .switcher
                .into_iter()
                .map(|r| SwitcherRow {
                    computer_id: r.computer_id,
                    name: r.name,
                    status: r.status,
                })
                .collect(),
            connections: v
                .connections
                .into_iter()
                .map(|c| ConnectionView {
                    computer_id: c.computer_id,
                    phase: c.phase.into(),
                    pairing_code: c.pairing_code,
                    host_name: c.host_name,
                    error: c.error,
                    can_reconnect: c.can_reconnect,
                    recovery_expired: c.recovery_expired,
                    reconnect_notice_visible: c.reconnect_notice_visible,
                    session: c.session,
                    voice_call: c.voice_call,
                    orchestrator_name: c.orchestrator_name,
                    orchestrator_glyph: c.orchestrator_glyph.map(Into::into),
                    decisions: c.decisions.into(),
                    bots_changes: c.bots_changes,
                    custom_bots: c
                        .custom_bots
                        .into_iter()
                        .map(|b| CustomBotView {
                            bot_id: b.bot_id,
                            project_id: b.project_id,
                            primary_scope_id: b.primary_scope_id,
                            name: b.name,
                            glyph: b.glyph.map(Into::into),
                            primary_chat_id: b.primary_chat_id,
                        })
                        .collect(),
                })
                .collect(),
        }
    }
}

type Viewed = Result<AccountView, CoreFailure>;

fn viewed(r: Result<cc_core::AccountView, cc_core::CoreFailure>) -> Viewed {
    r.map(Into::into).map_err(Into::into)
}

#[frb(opaque)]
#[derive(Clone)]
pub struct AccountService {
    inner: cc_core::AccountService,
}

impl AccountService {
    pub(crate) fn new(inner: cc_core::AccountService) -> Self {
        Self { inner }
    }

    pub fn watch(&self, sink: StreamSink<AccountView>) {
        let mut views = self.inner.watch();
        handler::runtime().spawn(async move {
            while let Some(view) = views.next().await {
                if sink.add(view.into()).is_err() {
                    break;
                }
            }
        });
    }
    pub async fn restore(&self, account_id: String) -> Viewed {
        viewed(self.inner.restore(account_id).await)
    }
    pub async fn find_computers(&self, binding: u64) -> Viewed {
        viewed(self.inner.find_computers(binding).await)
    }
    pub async fn connect(&self, computer_id: String, binding: u64) -> Viewed {
        viewed(self.inner.connect(computer_id, binding).await)
    }
    pub async fn select(&self, computer_id: String, binding: u64) -> Viewed {
        viewed(self.inner.select(computer_id, binding).await)
    }
    pub async fn disconnect(&self, computer_id: String, binding: u64) -> Viewed {
        viewed(self.inner.disconnect(computer_id, binding).await)
    }
    pub async fn forget(&self, computer_id: String, binding: u64) -> Viewed {
        viewed(self.inner.forget(computer_id, binding).await)
    }
    pub async fn cancel_connect(&self, computer_id: String, binding: u64) -> Viewed {
        viewed(self.inner.cancel_connect(computer_id, binding).await)
    }
    pub async fn app_lifecycle(&self, state: AppLifecycle) -> Viewed {
        let state = match state {
            AppLifecycle::Resumed => cc_core::AppLifecycle::Resumed,
            AppLifecycle::Inactive => cc_core::AppLifecycle::Inactive,
            AppLifecycle::Hidden => cc_core::AppLifecycle::Hidden,
        };
        viewed(self.inner.app_lifecycle(state).await)
    }
    pub async fn network_changed(&self) -> Viewed {
        viewed(self.inner.network_changed().await)
    }
    pub async fn flush_drafts(&self) -> Result<(), CoreFailure> {
        Ok(self.inner.flush_drafts().await?)
    }
    pub async fn close(&self, binding: u64) -> Viewed {
        viewed(self.inner.close(binding).await)
    }
    #[frb(sync)]
    pub fn chats(&self, computer_id: String) -> Result<super::chats::ChatsService, CoreFailure> {
        self.inner
            .chats(computer_id)
            .map(super::chats::ChatsService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn files(&self, computer_id: String) -> Result<super::files::FilesService, CoreFailure> {
        self.inner
            .files(computer_id)
            .map(super::files::FilesService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn decisions(
        &self,
        computer_id: String,
    ) -> Result<super::decisions::DecisionsService, CoreFailure> {
        self.inner
            .decisions(computer_id)
            .map(super::decisions::DecisionsService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn preview(
        &self,
        computer_id: String,
    ) -> Result<super::preview::PreviewService, CoreFailure> {
        self.inner
            .preview(computer_id)
            .map(super::preview::PreviewService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn voice(&self, computer_id: String) -> Result<super::voice::VoiceService, CoreFailure> {
        self.inner
            .voice(computer_id)
            .map(super::voice::VoiceService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn worktrees(
        &self,
        computer_id: String,
    ) -> Result<super::worktrees::WorktreesService, CoreFailure> {
        self.inner
            .worktrees(computer_id)
            .map(super::worktrees::WorktreesService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn projects(
        &self,
        computer_id: String,
    ) -> Result<super::projects::ProjectsService, CoreFailure> {
        self.inner
            .projects(computer_id)
            .map(super::projects::ProjectsService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn home(&self, computer_id: String) -> Result<super::home::HomeService, CoreFailure> {
        self.inner
            .home(computer_id)
            .map(super::home::HomeService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn orchestrator(
        &self,
        computer_id: String,
    ) -> Result<super::orchestrator::OrchestratorService, CoreFailure> {
        self.inner
            .orchestrator(computer_id)
            .map(super::orchestrator::OrchestratorService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn overview(
        &self,
        computer_id: String,
        locale: String,
    ) -> Result<super::overview::OverviewService, CoreFailure> {
        self.inner
            .overview(computer_id, locale)
            .map(super::overview::OverviewService::new)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn connection(&self, computer_id: String, binding: u64) -> ConnectionService {
        ConnectionService {
            inner: self.inner.connection(computer_id, binding),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct ConnectionService {
    inner: cc_core::ConnectionService,
}

impl ConnectionService {
    pub async fn connect(&self) -> Viewed {
        viewed(self.inner.connect().await)
    }
    pub async fn cancel(&self) -> Viewed {
        viewed(self.inner.cancel().await)
    }
    pub async fn retry_now(&self) -> Viewed {
        viewed(self.inner.retry_now().await)
    }
    pub async fn reconnect(&self) -> Viewed {
        viewed(self.inner.reconnect().await)
    }
    pub async fn disconnect_and_clear(&self) -> Viewed {
        viewed(self.inner.disconnect_and_clear().await)
    }
    pub async fn forget(&self) -> Viewed {
        viewed(self.inner.forget().await)
    }
}
