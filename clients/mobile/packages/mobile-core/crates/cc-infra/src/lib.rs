mod adapters;
mod app_auth_http;
mod auth;
mod error;
mod http;
mod live_share;
mod preview;
mod relay;
mod session;
mod store;
mod tls;

#[cfg(cc_scratch)]
#[rustfmt::skip]
#[path = "__scratch__/mod.rs"]
mod scratch;

pub use app_auth_http::{AppAuthHttp, AppAuthRequest, AppAuthResponse};
pub use store::{Store, identity::Identity};
#[cfg(target_os = "android")]
pub use tls::android_init;

use cc_app::ports::{AuthPort, LiveShareConnector, RelayConnector, StorePort};
use cc_protocol::{RpcFailure, secure};
use std::sync::Arc;

pub struct Connectors {
    pub auth: Arc<dyn AuthPort>,
    pub store: Arc<dyn StorePort>,
    pub relays: Arc<dyn RelayConnector>,
    pub live_share: Arc<dyn LiveShareConnector>,
}

fn required(value: &str) -> Result<&str, RpcFailure> {
    if value.is_empty() || value.len() > 4096 {
        return Err(RpcFailure::new("invalid_input"));
    }
    Ok(value)
}

pub fn open(
    origin: &str,
    database_path: &str,
    wrapping_key: &str,
    client_version: Option<&str>,
    user_agent: Option<&str>,
) -> Result<Connectors, RpcFailure> {
    let auth = auth::Auth::with_client_version(required(origin)?, client_version)?;
    auth.set_user_agent(user_agent);
    let scope = auth.origin.to_string();
    let store = Arc::new(Store::open(
        required(database_path)?,
        secure::decode(required(wrapping_key)?)?,
        scope,
    )?);
    let auth: Arc<dyn AuthPort> = Arc::new(adapters::HostedAuth {
        auth,
        store: store.clone(),
    });
    Ok(Connectors {
        live_share: Arc::new(live_share::LiveShareViewers {
            auth: auth.clone(),
            store: store.clone(),
        }),
        auth,
        store,
        relays: Arc::new(adapters::WebSocketRelays::default()),
    })
}
