mod activity;
mod auth;
mod bridge;
mod chats;
mod composer;
mod computers;
mod decisions;
mod diagnostics;
mod errors;
mod files;
mod home;
pub(crate) mod live_share;
mod orchestrator;
mod overview;
mod pipelines;
mod preview;
mod projects;
mod usage;
mod visuals;
mod voice;
mod worktrees;

pub use crate::outbox::Subscription;
pub use activity::{
    ActivityFailure, ActivityIntent, ActivityService, ActivitySettled, ActivityView, ActivityViews,
    ChangedFileView, DiffLineKind, DiffLineView, DiffPhase, DiffTargetView, DiffViews,
    FileDiffView, FileEntryView, FileGroupView, FileSectionView, FilesStatus, HookView, PlanView,
    PrActionKind, PrCheckState, PrCheckView, PrCreationPhase, PrCreationStepView, PrCreationView,
    PrIdentityView, PrMergePhase, PrMergeStepView, PrMergeView, PrProgressView, PrQueuePhase,
    PrQueueView, PrRepoView, PrView, RunView, ScriptRunView, ScriptView, SummaryView, TodoItemView,
    TodoListView,
};
pub use auth::{
    AppleStart, AuthService, AuthSession, AuthStatus, OAuthStart, SignInStep, SignedInView,
};
pub use bridge::{
    BridgeEvent, BridgeMessage, IdentityImport, IdentityImported, LegacyCleanup, Pin,
    PublicIdentity, RelayStatus, SessionCall, TransportBridge,
};
pub use chats::{
    AttachmentView, BotColorView, BotGlyphView, BotIdentityView, ChatFailure, ChatFailureKind,
    ChatFrame, ChatFrames, ChatHeaderView, ChatIntent, ChatOutcome, ChatRole, ChatSettled,
    ChatTabView, ChatsService, DraftView, FeedFrame, FeedItem, FeedOp, FeedRow, FeedbackSeedView,
    FeedbackTurnView, MessageRef, MessageStatus, MessageView, PartView, PendingSendView,
    ResultsRef, SelectionFrame, StepCategoryView, StepCountView, StepRef, TimerView,
    ToolResultView, ToolResultsView, WatcherEntryView, WatcherFiredView,
};
pub use composer::{
    AgentModelView, AgentSelectionView, AutoRowView, AvailabilityView, CatalogStatusView,
    CommandLimitView, CommandRowView, CommandRunView, CommandSearchRow, ComposerSource,
    ComposerView, ControlsView, HarnessChoiceView, ModelRowView, PickerRowView, PickerSectionView,
    PickerTabKind, PickerTabView, PickerView, QuestionAnswerView, QuestionItemView, QuestionView,
    SettingsFailureView, SettingsPick, SourceScopeView, SpeedView, command_runs, limit_commands,
    search_commands, search_models,
};
pub(crate) use composer::{model_row, question_item};
pub use computers::{
    AccountService, AccountView, AppLifecycle, ConnectionService, ConnectionView, CustomBotView,
    LinkPhase, Notice, NoticeCode, SavedComputerView, SetupRow, StatusTone, SwitcherRow,
};
pub use decisions::{
    DecisionAnswerEntryView, DecisionAnswerOutcome, DecisionAnswerRequest, DecisionAnswerView,
    DecisionArtifactView, DecisionDelivery, DecisionFileFormat, DecisionFileOutcome,
    DecisionFileProblem, DecisionOptionView, DecisionPickView, DecisionQuestionView,
    DecisionRefusal, DecisionState, DecisionTicketView, DecisionView, DecisionsOutcome,
    DecisionsProblem, DecisionsService, DecisionsSupport,
};
pub use diagnostics::{CacheScope, Diagnostics, HttpHeader, HttpRequest, HttpResponse};
pub use errors::{CoreFailure, FailureKind};
pub use files::{
    DirectoryEntryView, DirectoryOutcome, FileBytesOutcome, FileChunkOutcome, FileLocationView,
    FileProblem, FileReader, FileRootView, FileTabView, FileTextOutcome, FilesService, LinkOutcome,
    LocateOutcome, RootsOutcome,
};
pub use home::{
    HomeAttachmentView, HomeChoicesView, HomeDraftClearView, HomeDraftView, HomeIntent,
    HomeInventoryView, HomeLaunchView, HomeModelView, HomeOptionsView, HomeOutcome, HomePick,
    HomeProjectView, HomeService, HomeSettled, HomeView, HomeViews, HomeWorktreeView, LauncherView,
    NewTaskRequest, NewTaskView, NewTaskViews, ProviderAvailabilityView, SentAttachmentView,
    TaskFailure, TaskFailureKind, TaskModelView, TaskStep, TaskStepResult,
};
pub use live_share::{
    LiveShareFileView, LiveSharePageKind, LiveSharePageView, LiveShareProxyView, LiveShareService,
    LiveShareStatus, LiveShareViewState, LiveShareViewer,
};
pub use orchestrator::{
    OrchestratorEntryView, OrchestratorIntent, OrchestratorOutcome, OrchestratorPrimaryView,
    OrchestratorService, OrchestratorSettled, OrchestratorView, OrchestratorViews,
    ToolQuestionView,
};
pub use overview::{
    AttentionEntryView, AttentionView, CatalogView, CatalogWorkspaceView, ChatRefView,
    ContextScopeView, CoworkEntryView, MergeQueueView, OverviewService, OverviewView, OwnerView,
    PrStatusView, ProjectView, RecentAttention, RecentChatView, RecentKind, RecentOrderKey,
    RecentsView, SkippedWorktreeView, WorktreeChatsView, WorktreeLoad, WorktreeRowView,
    WorktreeStatus, WorktreeView,
};
pub use pipelines::{
    ChatActivityView, ChatActivityViews, DispatchFormView, FormRulesView, PipelineAction,
    PipelineChatTurnView, PipelineContentChunkView, PipelineContentSource, PipelineControlView,
    PipelineDescriptorView, PipelineDotStatus, PipelineDotView, PipelineFailure,
    PipelineFailureKind, PipelineFollowUpView, PipelineGroupStepView, PipelineGroupView,
    PipelineInputErrorView, PipelineInputType, PipelineInputValue, PipelineInputView,
    PipelineJobView, PipelineNumberView, PipelineOrigin, PipelinePauseView, PipelineProgressView,
    PipelineRunDisplayView, PipelineRunNoteView, PipelineRunView, PipelineScopeView,
    PipelineScopeViews, PipelineStatusReasonView, PipelineStepView, PipelineTierView,
    PipelineTurnView, PipelineVariantView, PipelinesIntent, PipelinesOutcome, PipelinesService,
    PipelinesSettled, WorkAction, WorkActionLabelView, WorkDetailView, WorkDrawerView,
    WorkDrawerViews, WorkGroup, WorkGroupCountView, WorkItemView, WorkKind, WorkTone,
};
pub use preview::{
    PreviewPatternView, PreviewScriptView, PreviewService, PreviewStatus, PreviewViewer,
};
pub use projects::{
    ClonePhaseView, CloneRowView, ClonesView, ClonesViews, ProjectsIntent, ProjectsOutcome,
    ProjectsService, ProjectsSettled,
};
pub use usage::{
    CreditUnit, OpenCodeAccount, OpenCodeAccountUsage, OpenCodeAccounts, OpenCodeMethod,
    OpenCodeProvider, OpenCodeUsageWindow, ProviderUsage, ProviderUsageService, RefreshFailure,
    UsageAccount, UsageAccountSource, UsageAccountStatus, UsageAuthState, UsageCredits,
    UsageDelivery, UsageError, UsageErrorKind, UsageProjection, UsageProvider, UsageSpend,
    UsageView, UsageWindow,
};
pub use visuals::{
    VisualHeightView, VisualOutcome, VisualOwnerView, VisualProblem, VisualRead, VisualRefView,
    VisualsService,
};
pub use voice::{
    IceCandidateView, IceServerView, SpeechModelsView, VoiceCapabilitiesView, VoiceChatTarget,
    VoiceControl, VoiceEventView, VoiceEvents, VoiceHandoffAnswer, VoiceService, VoiceStartView,
};
pub use worktrees::{
    AttemptView, CreatedWorktreeView, WorktreesIntent, WorktreesService, WorktreesSettled,
    WorktreesView, WorktreesViews, WriteFailure, WriteFailureKind,
};

use crate::{account::Scope, bridge::Inner};
use std::{
    future::Future,
    sync::{Arc, Mutex, OnceLock, Weak},
};
use tokio::{
    runtime::{Handle, Runtime},
    sync::oneshot,
};

#[derive(Debug, Clone)]
pub struct Config {
    pub origin: String,
    pub database_path: String,
    pub wrapping_key: String,
    pub device_name: String,
    pub platform: String,
    pub client_version: Option<String>,
    pub user_agent: Option<String>,
}

#[derive(Clone)]
pub struct Core {
    inner: Arc<CoreInner>,
}

#[derive(Clone)]
pub struct WeakCore {
    inner: Weak<CoreInner>,
}

impl WeakCore {
    pub fn upgrade(&self) -> Option<Core> {
        self.inner.upgrade().map(|inner| Core { inner })
    }
}

pub(crate) struct CoreInner {
    runtime: Mutex<Option<Runtime>>,
    handle: Handle,
    pub(crate) app: Arc<Inner>,
    account: OnceLock<crate::computers::Handle>,
    usage: OnceLock<crate::usage::Handle>,
    live_share: OnceLock<Arc<dyn crate::ports::LiveShareConnector>>,
}

impl Drop for CoreInner {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl CoreInner {
    pub(crate) fn new(runtime: Runtime, app: Arc<Inner>) -> Self {
        Self {
            handle: runtime.handle().clone(),
            runtime: Mutex::new(Some(runtime)),
            app,
            account: OnceLock::new(),
            usage: OnceLock::new(),
            live_share: OnceLock::new(),
        }
    }
    pub(crate) fn account(&self) -> &crate::computers::Handle {
        self.account
            .get_or_init(|| crate::computers::Handle::start(&self.app, &self.handle))
    }
    pub(crate) fn handle(&self) -> &Handle {
        &self.handle
    }
    pub(crate) fn usage(&self) -> &crate::usage::Handle {
        self.usage.get_or_init(|| {
            crate::usage::Handle::start(&self.app, self.account().view(), &self.handle)
        })
    }
    fn shutdown(&self) {
        self.app.shutdown();
        let runtime = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(runtime) = runtime {
            runtime.shutdown_background();
        }
    }
    pub(crate) async fn run<T, F>(&self, work: F) -> Result<T, CoreFailure>
    where
        T: Send + 'static,
        F: Future<Output = cc_protocol::Result<T>> + Send + 'static,
    {
        let app = self.app.clone();
        match self
            .handle
            .spawn(async move { app.guarded(work).await })
            .await
        {
            Ok(result) => result.map_err(CoreFailure::from),
            Err(error) if error.is_panic() => Err(CoreFailure::local("native_panic")),
            Err(_) => {
                Err(cc_protocol::RpcFailure::local("shutdown", "The connection ended.").into())
            }
        }
    }
    pub(crate) async fn ticket<T: Send + 'static>(
        &self,
        scope: &Scope,
        rx: Option<oneshot::Receiver<T>>,
    ) -> Result<T, CoreFailure> {
        self.run(scope.within(async move {
            match rx {
                Some(rx) => rx.await.map_err(|_| crate::bridge::shutdown_failure()),
                None => Err(crate::bridge::shutdown_failure()),
            }
        }))
        .await
    }
    pub(crate) async fn scoped<T, F>(
        &self,
        work: impl FnOnce(Arc<Inner>, Scope) -> F,
    ) -> Result<T, CoreFailure>
    where
        T: Send + 'static,
        F: Future<Output = cc_protocol::Result<T>> + Send + 'static,
    {
        let scope = self.app.scope();
        let work = scope.within(work(self.app.clone(), scope.clone()));
        self.call(work).await
    }
    pub(crate) async fn call<T, F>(&self, work: F) -> Result<T, CoreFailure>
    where
        T: Send + 'static,
        F: Future<Output = cc_protocol::Result<T>> + Send + 'static,
    {
        let result = self.run(work).await;
        self.app.outbox.flush().await;
        result
    }
}

impl Core {
    pub(crate) fn from_inner(inner: CoreInner) -> Self {
        Self {
            inner: Arc::new(inner),
        }
    }
    pub fn downgrade(&self) -> WeakCore {
        WeakCore {
            inner: Arc::downgrade(&self.inner),
        }
    }
    pub fn auth(&self) -> AuthService {
        AuthService::new(self.inner.clone())
    }
    pub fn account(&self) -> AccountService {
        AccountService::new(self.inner.clone())
    }
    pub fn usage(&self) -> ProviderUsageService {
        ProviderUsageService::new(self.inner.clone())
    }
    pub fn transport_bridge(&self) -> TransportBridge {
        TransportBridge::new(self.inner.clone())
    }
    pub fn diagnostics(&self) -> Diagnostics {
        Diagnostics::new(self.inner.clone())
    }
    pub fn live_share(&self) -> LiveShareService {
        LiveShareService::new(self.inner.clone())
    }
    pub fn with_live_share(self, connector: Arc<dyn crate::ports::LiveShareConnector>) -> Self {
        let _ = self.inner.live_share.set(connector);
        self
    }
    pub async fn close(&self) {
        let app = self.inner.app.clone();
        let _ = self
            .inner
            .handle
            .spawn(async move { app.store_records().await })
            .await;
        self.inner.shutdown();
    }
}
