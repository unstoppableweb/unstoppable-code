use super::{CoreFailure, CoreInner, Subscription};
use crate::computers::{Command, Handle, Intent, LinkIntent};
pub use cc_domain::computers::{LinkPhase, StatusTone};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppLifecycle {
    Resumed,
    Inactive,
    Hidden,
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
    pub orchestrator_glyph: Option<super::BotGlyphView>,
    pub custom_bots: Vec<CustomBotView>,
    pub decisions: super::DecisionsSupport,
    pub bots_changes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomBotView {
    pub bot_id: String,
    pub project_id: String,
    pub primary_scope_id: String,
    pub name: String,
    pub glyph: Option<super::BotGlyphView>,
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

#[derive(Clone)]
pub struct AccountService {
    core: Arc<CoreInner>,
}

impl AccountService {
    pub(crate) fn new(core: Arc<CoreInner>) -> Self {
        Self { core }
    }
    fn handle(&self) -> Handle {
        self.core.account().clone()
    }
    async fn request(&self, intent: Intent) -> Result<AccountView, CoreFailure> {
        let handle = self.handle();
        let view = self
            .core
            .run(async move { handle.request(intent).await })
            .await?;
        Ok(AccountView::clone(&view))
    }
    async fn command(&self, binding: u64, command: Command) -> Result<AccountView, CoreFailure> {
        self.request(Intent::Account { binding, command }).await
    }

    pub fn watch(&self) -> Subscription<AccountView> {
        Subscription::watch(self.handle().view())
    }
    pub async fn restore(&self, account_id: String) -> Result<AccountView, CoreFailure> {
        let app = self.core.app.clone();
        if app.account()? != account_id {
            return Err(crate::error::Error::new("account_changed").into());
        }
        let view = self
            .request(Intent::Restore {
                account: account_id.clone(),
            })
            .await?;
        if app.account()? != account_id {
            return Err(crate::error::Error::new("account_changed").into());
        }
        Ok(view)
    }
    pub async fn find_computers(&self, binding: u64) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::FindComputers).await
    }
    pub async fn connect(
        &self,
        computer_id: String,
        binding: u64,
    ) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::Connect(computer_id)).await
    }
    pub async fn select(
        &self,
        computer_id: String,
        binding: u64,
    ) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::Select(computer_id)).await
    }
    pub async fn disconnect(
        &self,
        computer_id: String,
        binding: u64,
    ) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::Disconnect(computer_id))
            .await
    }
    pub async fn forget(
        &self,
        computer_id: String,
        binding: u64,
    ) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::Forget(computer_id)).await
    }
    pub async fn cancel_connect(
        &self,
        computer_id: String,
        binding: u64,
    ) -> Result<AccountView, CoreFailure> {
        self.command(binding, Command::CancelConnect(computer_id))
            .await
    }
    pub async fn app_lifecycle(&self, state: AppLifecycle) -> Result<AccountView, CoreFailure> {
        self.request(Intent::Lifecycle(state)).await
    }
    pub async fn network_changed(&self) -> Result<AccountView, CoreFailure> {
        self.request(Intent::NetworkChanged).await
    }
    pub async fn flush_drafts(&self) -> Result<(), CoreFailure> {
        let app = self.core.app.clone();
        self.core
            .run(async move {
                app.flushed(None).await;
                Ok(())
            })
            .await
    }
    pub async fn close(&self, binding: u64) -> Result<AccountView, CoreFailure> {
        self.request(Intent::Close { binding }).await
    }
    pub fn chats(&self, computer_id: String) -> Result<super::ChatsService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let handle = crate::chats::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id,
            crate::bridge::MAIN,
        );
        Ok(super::ChatsService::new(self.core.clone(), handle))
    }
    pub fn decisions(&self, computer_id: String) -> Result<super::DecisionsService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        Ok(super::DecisionsService::new(
            self.core.clone(),
            crate::chats::Peer::main(computer_id, self.core.app.scope()),
        ))
    }
    pub fn preview(&self, computer_id: String) -> Result<super::PreviewService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        Ok(super::PreviewService::new(
            self.core.clone(),
            crate::chats::Peer::main(computer_id, self.core.app.scope()),
        ))
    }
    pub fn files(&self, computer_id: String) -> Result<super::FilesService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        Ok(super::FilesService::new(
            self.core.clone(),
            crate::chats::Peer::main(computer_id, self.core.app.scope()),
        ))
    }
    pub fn overview(
        &self,
        computer_id: String,
        locale: String,
    ) -> Result<super::OverviewService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let handle = crate::overview::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id,
            &locale,
            self.handle().view(),
        );
        Ok(super::OverviewService::new(self.core.clone(), handle))
    }
    pub fn voice(&self, computer_id: String) -> Result<super::VoiceService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        Ok(super::VoiceService::new(
            self.core.clone(),
            crate::chats::Peer::main(computer_id, self.core.app.scope()),
        ))
    }
    pub fn worktrees(&self, computer_id: String) -> Result<super::WorktreesService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let handle = crate::worktrees::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id,
            self.handle().view(),
        );
        Ok(super::WorktreesService::new(self.core.clone(), handle))
    }
    pub fn projects(&self, computer_id: String) -> Result<super::ProjectsService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let handle = crate::projects::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id,
            self.handle().view(),
        );
        Ok(super::ProjectsService::new(self.core.clone(), handle))
    }
    pub fn home(&self, computer_id: String) -> Result<super::HomeService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let handle = crate::home::Handle::start(&self.core.app, self.core.handle(), computer_id);
        Ok(super::HomeService::new(self.core.clone(), handle))
    }
    pub fn orchestrator(
        &self,
        computer_id: String,
    ) -> Result<super::OrchestratorService, CoreFailure> {
        crate::bridge::computer_id(&computer_id).map_err(CoreFailure::from)?;
        let chats = crate::chats::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id.clone(),
            crate::bridge::APP_ADVISOR,
        );
        let handle = crate::orchestrator::Handle::start(
            &self.core.app,
            self.core.handle(),
            computer_id,
            chats.clone(),
        );
        Ok(super::OrchestratorService::new(
            self.core.clone(),
            handle,
            super::ChatsService::new(self.core.clone(), chats),
        ))
    }
    pub fn connection(&self, computer_id: String, binding: u64) -> ConnectionService {
        ConnectionService {
            account: self.clone(),
            computer_id,
            binding,
        }
    }
}

#[derive(Clone)]
pub struct ConnectionService {
    account: AccountService,
    computer_id: String,
    binding: u64,
}

impl ConnectionService {
    async fn link(&self, intent: LinkIntent) -> Result<AccountView, CoreFailure> {
        self.account
            .command(
                self.binding,
                Command::Link(self.computer_id.clone(), intent),
            )
            .await
    }
    pub async fn connect(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::Connect).await
    }
    pub async fn cancel(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::Cancel).await
    }
    pub async fn retry_now(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::RetryNow).await
    }
    pub async fn reconnect(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::Reconnect).await
    }
    pub async fn disconnect_and_clear(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::DisconnectAndClear).await
    }
    pub async fn forget(&self) -> Result<AccountView, CoreFailure> {
        self.link(LinkIntent::Forget).await
    }
}
