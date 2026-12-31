use cc_protocol::{Result, rpc};
use serde_json::{Value, json};
use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

pub use crate::assemble::{Assembly, assemble};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type Emit = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct SignedIn {
    pub user: Value,
    pub account_id: String,
    pub previous_account: Option<String>,
}
impl SignedIn {
    pub fn new(user: Value, previous_account: Option<String>) -> Self {
        let account_id = user["id"].as_str().unwrap_or_default().to_owned();
        Self {
            user,
            account_id,
            previous_account,
        }
    }
    pub fn account_changed(&self) -> bool {
        self.previous_account.as_deref() != Some(self.account_id.as_str())
    }
    pub fn is_guest(&self) -> bool {
        self.user["isAnonymous"] == true
    }
    pub fn to_json(&self) -> Value {
        json!({
            "status": "signedIn",
            "user": self.user,
            "accountChanged": self.account_changed(),
            "hasAccount": !self.is_guest(),
        })
    }
}

#[derive(Debug, Clone)]
pub enum AuthSession {
    SignedIn(SignedIn),
    SignedOut,
}

#[derive(Debug, Clone)]
pub enum SignInStep {
    SignedIn(SignedIn),
    TwoFactor { challenge: String },
    VerificationRequired,
    Cancelled,
}

pub trait AuthPort: Send + Sync {
    fn status(&self) -> Result<Value>;
    fn restore(&self) -> BoxFuture<'_, Result<AuthSession>>;
    fn ensure_valid(&self) -> BoxFuture<'_, Result<AuthSession>>;
    fn revalidate_after_auth_failure(&self) -> BoxFuture<'_, Result<AuthSession>>;
    fn adopt<'a>(
        &'a self,
        token: &'a str,
        proof: Option<&'a str>,
    ) -> BoxFuture<'a, Result<AuthSession>>;
    fn adopt_app_session(
        &self,
        token: &str,
        proof: Option<&str>,
        account_id: &str,
    ) -> Result<AuthSession>;
    fn app_owned(&self) -> bool;
    fn forget(&self) -> Result<()>;
    fn forget_if_token(&self, token: &str) -> Result<bool>;
    fn sign_out(&self) -> BoxFuture<'_, Result<()>>;
    fn cancel_sign_in(&self);
    fn begin_oauth(&self, provider: &str, callback_url: &str) -> Result<Value>;
    fn oauth_callback<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<SignInStep>>;
    fn apple_begin(&self) -> Value;
    fn apple_complete<'a>(
        &'a self,
        identity_token: &'a str,
        name: Option<&'a str>,
    ) -> BoxFuture<'a, Result<SignInStep>>;
    fn two_factor<'a>(
        &'a self,
        challenge: &'a str,
        code: &'a str,
    ) -> BoxFuture<'a, Result<SignInStep>>;
    fn email_sign_in<'a>(
        &'a self,
        email: &'a str,
        password: &'a str,
    ) -> BoxFuture<'a, Result<SignInStep>>;
    fn email_action<'a>(&'a self, action: &'a str, body: &'a Value)
    -> BoxFuture<'a, Result<Value>>;
    fn relay_token<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<Value>>;
    fn live_share_relay_token<'a>(
        &'a self,
        device_id: &'a str,
        grant_id: &'a str,
    ) -> BoxFuture<'a, Result<Value>> {
        let _ = (device_id, grant_id);
        Box::pin(async { Err(cc_protocol::RpcFailure::new("capability_unavailable")) })
    }
    fn http_request<'a>(&'a self, request: &'a Value) -> BoxFuture<'a, Result<Value>>;
    fn cleanup_legacy_key<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Result<Value>>;
}

pub struct DeviceIdentity {
    pub device_id: String,
    pub public_key: String,
    pub seed: Zeroizing<[u8; 32]>,
}
impl DeviceIdentity {
    pub fn public(&self) -> Value {
        json!({"deviceId": self.device_id, "publicKey": self.public_key})
    }
}

pub trait StorePort: Send + Sync {
    fn identity(&self) -> Result<DeviceIdentity>;
    fn existing_identity(&self) -> Result<Option<DeviceIdentity>>;
    fn pins(&self) -> Result<BTreeMap<String, String>>;
    fn pin(&self, peer: &str) -> Result<Option<String>>;
    fn remember_pin(&self, peer: &str, key: &str) -> Result<()>;
    fn forget_pin(&self, peer: &str) -> Result<()>;
    fn identity_import(&self, seed: &str, pins: &Value, force: bool) -> Result<Value>;
    fn identity_import_dart(&self, record: &str, force: bool) -> Result<Value>;
    fn app_state_get(&self, account: &str, key: &str) -> Result<Option<Value>>;
    fn app_state_put(&self, account: &str, key: &str, value: &Value) -> Result<()>;
    fn saved_computers(&self, account: &str) -> Result<Option<Value>>;
    fn put_saved_computers(&self, account: &str, record: &Value, force: bool) -> Result<Value>;
    fn put_saved_computers_keeping_credential(
        &self,
        account: &str,
        record: &Value,
    ) -> Result<Value>;
    fn import_saved_computers_dart(&self, account: &str, raw: &str, force: bool) -> Result<Value>;
    fn chat_drafts(
        &self,
        account: &str,
        computer: &str,
        kind: DraftsRecord,
    ) -> Result<Option<Value>>;
    fn put_chat_drafts(
        &self,
        account: &str,
        computer: &str,
        kind: DraftsRecord,
        record: &Value,
    ) -> Result<()>;
    fn home(&self, account: &str, computer: &str, kind: HomeRecord) -> Result<Option<Value>>;
    fn put_home(
        &self,
        account: &str,
        computer: &str,
        kind: HomeRecord,
        record: &Value,
    ) -> Result<()>;
    fn cached(&self, account: &str, computer: &str, kind: CachedRecord) -> Result<Option<Value>>;
    fn put_cached(
        &self,
        account: &str,
        computer: &str,
        kind: CachedRecord,
        record: &Value,
    ) -> Result<()>;
    fn clear_cached(&self) -> Result<()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DraftsRecord {
    Chat,
    Orchestrator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HomeRecord {
    Drafts,
    Choices,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CachedRecord {
    Overview,
    Transcripts,
}

pub enum Notice {
    Opened(Vec<Value>),
    Peers(Vec<Value>),
    Closed { reason: String, cause: String },
}
pub type Notify = Arc<dyn Fn(Notice) + Send + Sync>;

pub trait RelayConnector: Send + Sync {
    fn open<'a>(
        &'a self,
        token: &'a Value,
        seed: [u8; 32],
        name: &'a str,
        platform: &'a str,
        notify: Notify,
    ) -> BoxFuture<'a, Result<Arc<dyn RelayPort>>>;
    fn usable(&self) -> Result<()>;
    fn rearm(&self);
}

pub trait RelayPort: Send + Sync {
    fn alive(&self) -> bool;
    fn announce(&self) -> bool;
    fn peers(&self) -> Vec<Value>;
    fn peer(&self, id: &str) -> Option<Value>;
    fn open_session(
        &self,
        peer: &str,
        public: &str,
        seed: [u8; 32],
        emit: Emit,
    ) -> Result<Box<dyn PeerSession>>;
    fn close(&self, reason: &str);
    fn probe(&self, limit: Duration) -> BoxFuture<'_, bool>;
}

#[derive(Debug, Clone)]
pub struct SessionEnd {
    pub code: &'static str,
    pub reason: String,
}

pub trait PeerSession: Send {
    fn set_visible(&mut self, visible: bool);
    fn fail(&mut self, code: &'static str, reason: &str);
    fn establish<'a>(&'a mut self, purpose: &'a str) -> BoxFuture<'a, Result<String>>;
    fn call<'a>(
        &'a mut self,
        method: &'a str,
        params: Value,
        limit: Duration,
    ) -> BoxFuture<'a, Result<Value>>;
    fn close(&mut self) -> BoxFuture<'_, ()>;
    fn run(
        self: Box<Self>,
        version: u64,
        commands: mpsc::UnboundedReceiver<Command>,
    ) -> BoxFuture<'static, SessionEnd>;
}

pub struct Responder(Option<Box<dyn FnOnce(Result<Value>) + Send>>);
impl Responder {
    pub fn new(f: impl FnOnce(Result<Value>) + Send + 'static) -> Self {
        Self(Some(Box::new(f)))
    }
    pub fn send(mut self, result: Result<Value>) {
        if let Some(f) = self.0.take() {
            f(result);
        }
    }
    pub fn cancel(mut self) {
        self.0 = None;
    }
}
impl Drop for Responder {
    fn drop(&mut self) {
        if let Some(f) = self.0.take() {
            f(Err(rpc::ended("session_ended")));
        }
    }
}

pub enum Command {
    Request {
        method: String,
        params: Value,
        timeout: Duration,
        reply: Responder,
    },
    HostInfo {
        reply: Responder,
    },
    Visible(bool),
    Close {
        code: &'static str,
        polite: bool,
    },
    Preview {
        reply: tokio::sync::oneshot::Sender<Result<Arc<dyn PreviewView>>>,
    },
}

pub trait PreviewView: Send + Sync {
    fn proxy(&self) -> LiveShareProxy;
    fn ended(&self) -> tokio::sync::watch::Receiver<bool>;
    fn close(&self);
}

#[derive(Debug, Clone)]
pub struct LiveShareOpen {
    pub grant_id: String,
    pub host_device_id: String,
    pub name: String,
    pub platform: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveShareLink {
    Connecting,
    Connected,
    Reconnecting,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveShareEnd {
    Removed,
    Unavailable,
    Unsupported,
}

#[derive(Debug, Clone)]
pub enum LiveShareSignal {
    Link(LiveShareLink),
    Hello(cc_protocol::live_share::Hello),
    Layout(cc_protocol::live_share::Layout),
    Ended(LiveShareEnd),
}

pub type LiveShareNotify = Arc<dyn Fn(LiveShareSignal) + Send + Sync>;

#[derive(Clone)]
pub struct LiveShareProxy {
    pub port: u16,
    pub username: String,
    pub password: String,
    pub realm: String,
}

impl std::fmt::Debug for LiveShareProxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveShareProxy")
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .field("realm", &self.realm)
            .finish()
    }
}

pub trait LiveShareConnector: Send + Sync {
    fn open(
        &self,
        request: LiveShareOpen,
        notify: LiveShareNotify,
    ) -> BoxFuture<'_, Result<Arc<dyn LiveShareView>>>;
}

pub trait LiveShareView: Send + Sync {
    fn follow(&self, following: bool);
    fn proxy(&self) -> LiveShareProxy;
    fn read_file(
        &self,
        file_root_id: String,
        relative_path: String,
    ) -> BoxFuture<'_, Result<Value>>;
    fn close(&self);
}
