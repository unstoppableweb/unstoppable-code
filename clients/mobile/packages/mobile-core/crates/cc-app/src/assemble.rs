use crate::{
    api::{Core, CoreInner},
    bridge::Inner,
    ports::{AuthPort, RelayConnector, StorePort},
};
use std::sync::Arc;
use tokio::runtime::Runtime;

pub struct Assembly {
    pub runtime: Runtime,
    pub auth: Arc<dyn AuthPort>,
    pub store: Arc<dyn StorePort>,
    pub relays: Arc<dyn RelayConnector>,
    pub origin: String,
    pub device_name: String,
    pub platform: String,
}

pub fn assemble(assembly: Assembly) -> Core {
    let Assembly {
        runtime,
        auth,
        store,
        relays,
        origin,
        device_name,
        platform,
    } = assembly;
    let app = Inner::new(
        auth,
        store,
        relays,
        origin,
        device_name,
        platform,
        runtime.handle(),
    );
    Core::from_inner(CoreInner::new(runtime, app))
}
