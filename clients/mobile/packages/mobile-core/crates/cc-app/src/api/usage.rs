use super::{CoreFailure, CoreInner, Subscription};
pub use cc_domain::usage::{
    AccountSource as UsageAccountSource, AccountStatus as UsageAccountStatus,
    AuthState as UsageAuthState, CreditUnit, ErrorKind as UsageErrorKind, OpenCodeMethod,
    Provider as UsageProvider,
};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageDelivery {
    Live,
    Reconnecting,
    Unreachable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageError {
    pub kind: UsageErrorKind,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageCredits {
    pub unit: CreditUnit,
    pub spent: Option<f64>,
    pub remaining: Option<f64>,
    pub total: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageSpend {
    pub currency: Option<String>,
    pub is_enabled: Option<bool>,
    pub limit: Option<f64>,
    pub used: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageWindow {
    pub id: String,
    pub label: String,
    pub unlimited: Option<bool>,
    pub used_percent: Option<f64>,
    pub resets_at: Option<String>,
    pub window_duration_ms: Option<f64>,
    pub credits: Option<UsageCredits>,
    pub spend: Option<UsageSpend>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageAccount {
    pub id: String,
    pub label: Option<String>,
    pub plan_label: Option<String>,
    pub status: UsageAccountStatus,
    pub available_at: Option<String>,
    pub usage_source: Option<UsageAccountSource>,
    pub last_updated_at: Option<String>,
    pub retry_at: Option<String>,
    pub error: Option<UsageError>,
    pub windows: Vec<UsageWindow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderUsage {
    pub provider: UsageProvider,
    pub auth_state: UsageAuthState,
    pub account_email: Option<String>,
    pub account_label: Option<String>,
    pub plan_label: Option<String>,
    pub last_updated_at: Option<String>,
    pub error: Option<UsageError>,
    pub windows: Vec<UsageWindow>,
    pub accounts: Option<Vec<UsageAccount>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenCodeUsageWindow {
    pub id: String,
    pub percent: f64,
    pub resets_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenCodeAccountUsage {
    pub checked_at: Option<String>,
    pub plan: Option<String>,
    pub status: String,
    pub windows: Option<Vec<OpenCodeUsageWindow>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenCodeAccount {
    pub label: String,
    pub method: OpenCodeMethod,
    pub needs_sign_in: bool,
    pub selected: bool,
    pub usage: Option<OpenCodeAccountUsage>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenCodeProvider {
    pub accounts: Vec<OpenCodeAccount>,
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenCodeAccounts {
    pub providers: Vec<OpenCodeProvider>,
    pub status: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageProjection {
    pub updated_at: String,
    pub open_code_accounts: Option<OpenCodeAccounts>,
    pub providers: Vec<ProviderUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshFailure {
    pub provider: UsageProvider,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageView {
    pub revision: u64,
    pub scope: u64,
    pub computer_id: Option<String>,
    pub available: bool,
    pub delivery: UsageDelivery,
    pub projection: Option<UsageProjection>,
    pub refreshing: Vec<UsageProvider>,
    pub failures: Vec<RefreshFailure>,
}

#[derive(Clone)]
pub struct ProviderUsageService {
    core: Arc<CoreInner>,
}

impl ProviderUsageService {
    pub(crate) fn new(core: Arc<CoreInner>) -> Self {
        Self { core }
    }
    pub fn watch(&self) -> Subscription<UsageView> {
        Subscription::watch(self.core.usage().view())
    }
    pub async fn refresh(&self, provider: UsageProvider) -> Result<UsageView, CoreFailure> {
        let handle = self.core.usage().clone();
        let view = self
            .core
            .run(async move { handle.refresh(provider).await })
            .await?;
        Ok(UsageView::clone(&view))
    }
}
