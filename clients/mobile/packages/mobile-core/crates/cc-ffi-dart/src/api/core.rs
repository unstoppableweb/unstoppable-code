use super::{
    auth::AuthService, bridge::TransportBridge, computers::AccountService,
    diagnostics::Diagnostics, live_share::LiveShareService, usage::ProviderUsageService,
};
use flutter_rust_bridge::{DartFnFuture, frb};
use std::sync::{Arc, Mutex};

pub struct CoreConfig {
    pub origin: String,
    pub database_path: String,
    pub wrapping_key: String,
    pub device_name: String,
    pub platform: String,
    pub client_version: Option<String>,
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Local,
    Refused,
    NotSent,
    Timeout,
    Ended,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreFailure {
    pub kind: FailureKind,
    pub code: String,
    pub message: Option<String>,
    pub status: Option<u16>,
    pub protocol_version: Option<u64>,
    pub retry_after: Option<u64>,
    pub step: Option<String>,
}

impl From<cc_core::CoreFailure> for CoreFailure {
    fn from(e: cc_core::CoreFailure) -> Self {
        Self {
            kind: match e.kind {
                cc_core::FailureKind::Local => FailureKind::Local,
                cc_core::FailureKind::Refused => FailureKind::Refused,
                cc_core::FailureKind::NotSent => FailureKind::NotSent,
                cc_core::FailureKind::Timeout => FailureKind::Timeout,
                cc_core::FailureKind::Ended => FailureKind::Ended,
                cc_core::FailureKind::Http => FailureKind::Http,
            },
            code: e.code,
            message: e.message,
            status: e.status,
            protocol_version: e.protocol_version,
            retry_after: e.retry_after,
            step: e.step,
        }
    }
}

impl From<CoreConfig> for cc_core::Config {
    fn from(config: CoreConfig) -> Self {
        Self {
            origin: config.origin,
            database_path: config.database_path,
            wrapping_key: config.wrapping_key,
            device_name: config.device_name,
            platform: config.platform,
            client_version: config.client_version,
            user_agent: config.user_agent,
        }
    }
}

fn unknown_operation() -> CoreFailure {
    CoreFailure {
        kind: FailureKind::Local,
        code: "unknown_operation".into(),
        message: None,
        status: None,
        protocol_version: None,
        retry_after: None,
        step: None,
    }
}

#[frb(opaque)]
pub struct Core {
    core: cc_core::Core,
    bridge: TransportBridge,
    #[cfg(feature = "test-desktop")]
    desktop: Option<cc_core::test_desktop::TestDesktop>,
}

#[frb(opaque)]
pub struct TestDesktop {
    #[cfg(feature = "test-desktop")]
    inner: cc_core::test_desktop::TestDesktop,
    #[cfg(not(feature = "test-desktop"))]
    never: std::convert::Infallible,
}

impl TestDesktop {
    #[frb(sync)]
    pub fn computer_id(&self) -> String {
        #[cfg(feature = "test-desktop")]
        return self.inner.computer_id();
        #[cfg(not(feature = "test-desktop"))]
        match self.never {}
    }
    #[frb(sync)]
    pub fn deliver(&self, message_json: String) -> Result<(), CoreFailure> {
        #[cfg(feature = "test-desktop")]
        return Ok(self.inner.deliver(&message_json)?);
        #[cfg(not(feature = "test-desktop"))]
        {
            let _ = message_json;
            match self.never {}
        }
    }
}

impl Core {
    fn wrap(core: cc_core::Core) -> Core {
        let bridge = core.transport_bridge();
        let messages = Arc::new(Mutex::new(Some(bridge.messages())));
        Core {
            bridge: TransportBridge::new(bridge, messages),
            core,
            #[cfg(feature = "test-desktop")]
            desktop: None,
        }
    }

    pub fn open(config: CoreConfig) -> Result<Core, CoreFailure> {
        Ok(Core::wrap(cc_core::open(config.into())?))
    }

    pub fn open_with_test_desktop(
        config: CoreConfig,
        requests: impl Fn(String) -> DartFnFuture<()> + Send + Sync + 'static,
    ) -> Result<Core, CoreFailure> {
        #[cfg(feature = "test-desktop")]
        {
            let (core, desktop) = cc_core::test_desktop::open(
                config.into(),
                Arc::new(move |request| requests(request)),
            )?;
            let mut core = Core::wrap(core);
            core.desktop = Some(desktop);
            Ok(core)
        }
        #[cfg(not(feature = "test-desktop"))]
        {
            let _ = (config, requests);
            Err(unknown_operation())
        }
    }

    #[frb(sync)]
    pub fn test_desktop(&self) -> Result<TestDesktop, CoreFailure> {
        #[cfg(feature = "test-desktop")]
        return match &self.desktop {
            Some(inner) => Ok(TestDesktop {
                inner: inner.clone(),
            }),
            None => Err(unknown_operation()),
        };
        #[cfg(not(feature = "test-desktop"))]
        Err(unknown_operation())
    }
    #[frb(sync)]
    pub fn auth(&self) -> AuthService {
        AuthService::new(self.core.auth())
    }
    #[frb(sync)]
    pub fn account(&self) -> AccountService {
        AccountService::new(self.core.account())
    }
    #[frb(sync)]
    pub fn usage(&self) -> ProviderUsageService {
        ProviderUsageService::new(self.core.usage())
    }
    #[frb(sync)]
    pub fn live_share(&self) -> LiveShareService {
        LiveShareService::new(self.core.live_share())
    }
    #[frb(sync)]
    pub fn transport_bridge(&self) -> TransportBridge {
        self.bridge.clone()
    }
    #[frb(sync)]
    pub fn diagnostics(&self) -> Diagnostics {
        Diagnostics::new(self.core.diagnostics())
    }
    pub async fn close(&self) {
        self.core.close().await;
    }
}
