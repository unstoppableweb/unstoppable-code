use super::{CoreFailure, CoreInner, Subscription};
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionCall {
    Connect {
        computer_id: String,
        allow_pairing: Option<bool>,
        visible: Option<bool>,
    },
    Invoke {
        computer_id: String,
        channel: String,
        args_json: String,
        surface: Option<String>,
        timeout_ms: Option<u64>,
    },
    HostInfo {
        computer_id: String,
    },
    SetOrchestratorVisible {
        computer_id: String,
        visible: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeMessage {
    Reply { id: i64, value_json: String },
    Failed { id: i64, failure: CoreFailure },
    Event(BridgeEvent),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeEvent {
    PairingCode {
        computer_id: String,
        code: String,
    },
    Message {
        computer_id: String,
        message_json: String,
    },
    Closed {
        computer_id: String,
        code: String,
        reason: String,
    },
    RelayOpened {
        peers_json: String,
    },
    RelayClosed {
        reason: String,
        cause: String,
    },
    Peers {
        peers_json: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicIdentity {
    pub device_id: String,
    pub public_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pin {
    pub computer_id: String,
    pub public_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityImport {
    DartRecord {
        record: String,
    },
    Seed {
        seed: String,
        pins_json: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityImported {
    pub device_id: String,
    pub public_key: String,
    pub pins: u32,
    pub replaced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayStatus {
    pub open: bool,
    pub peers_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyCleanup {
    pub revoked: bool,
    pub cleared: bool,
}

pub(crate) fn parse_json(raw: &str) -> cc_protocol::Result<Value> {
    crate::bridge::parse_json(raw.as_bytes(), 0)
}

#[derive(Clone)]
pub struct TransportBridge {
    core: Arc<CoreInner>,
}

impl TransportBridge {
    pub(crate) fn new(core: Arc<CoreInner>) -> Self {
        Self { core }
    }

    pub fn messages(&self) -> Subscription<BridgeMessage> {
        self.core.app.outbox.subscribe()
    }
    pub fn submit(&self, id: i64, call: SessionCall) {
        self.core.app.submit(id, call);
    }

    pub async fn identity(&self) -> Result<PublicIdentity, CoreFailure> {
        let app = self.core.app.clone();
        self.core
            .call(async move {
                let identity = app.store.identity()?;
                Ok(PublicIdentity {
                    device_id: identity.device_id.clone(),
                    public_key: identity.public_key.clone(),
                })
            })
            .await
    }
    pub async fn import_identity(
        &self,
        source: IdentityImport,
        force: bool,
    ) -> Result<IdentityImported, CoreFailure> {
        let app = self.core.app.clone();
        self.core
            .call(async move {
                let v = app.import_identity(source, force).await?;
                Ok(IdentityImported {
                    device_id: v["deviceId"].as_str().unwrap_or_default().into(),
                    public_key: v["publicKey"].as_str().unwrap_or_default().into(),
                    pins: v["pins"].as_u64().unwrap_or_default() as u32,
                    replaced: v["replaced"] == true,
                })
            })
            .await
    }
    pub async fn pins(&self) -> Result<Vec<Pin>, CoreFailure> {
        let app = self.core.app.clone();
        self.core
            .call(async move {
                Ok(app
                    .store
                    .pins()?
                    .into_iter()
                    .map(|(computer_id, public_key)| Pin {
                        computer_id,
                        public_key,
                    })
                    .collect())
            })
            .await
    }
    pub async fn computers(&self) -> Result<String, CoreFailure> {
        self.core
            .scoped(|app, _| async move { Ok(Value::from(app.computers().await?).to_string()) })
            .await
    }
    pub async fn relay_status(&self) -> Result<RelayStatus, CoreFailure> {
        self.core
            .scoped(|app, _| async move {
                let (open, peers) = app.relay_status();
                Ok(RelayStatus {
                    open,
                    peers_json: Value::from(peers).to_string(),
                })
            })
            .await
    }
    pub async fn relay_probe(&self, timeout_ms: Option<u64>) -> Result<bool, CoreFailure> {
        self.core
            .scoped(|app, _| async move { app.relay_probe(timeout_ms).await })
            .await
    }
    pub async fn cancel_connect(&self, computer_id: String) -> Result<bool, CoreFailure> {
        self.core
            .scoped(|app, scope| async move { app.cancel_connect(&scope, &computer_id).await })
            .await
    }
    pub async fn disconnect(&self, computer_id: String) -> Result<(), CoreFailure> {
        self.core
            .scoped(|app, scope| async move { app.disconnect(&scope, &computer_id, false).await })
            .await
    }
    pub async fn forget(&self, computer_id: String) -> Result<(), CoreFailure> {
        self.core
            .scoped(|app, scope| async move { app.disconnect(&scope, &computer_id, true).await })
            .await
    }
    pub async fn suspend(&self) -> Result<(), CoreFailure> {
        self.core
            .scoped(|app, scope| async move {
                app.disconnect_all_in(&scope, "suspended").await;
                Ok(())
            })
            .await
    }
    pub async fn saved_computers(&self) -> Result<Option<String>, CoreFailure> {
        self.core
            .scoped(|app, scope| async move {
                Ok(app
                    .store
                    .saved_computers(&app.account_in(&scope)?)?
                    .map(|v| v.to_string()))
            })
            .await
    }
    pub async fn save_computers(
        &self,
        record_json: String,
        force: bool,
    ) -> Result<String, CoreFailure> {
        self.core
            .scoped(|app, scope| async move {
                let record = parse_json(&record_json)?;
                app.in_scope(&scope, || {
                    let account = app.account_in(&scope)?;
                    Ok(app
                        .store
                        .put_saved_computers(&account, &record, force)?
                        .to_string())
                })
            })
            .await
    }
    pub async fn import_saved_computers(
        &self,
        raw: String,
        force: bool,
    ) -> Result<String, CoreFailure> {
        self.core
            .scoped(|app, scope| async move {
                app.in_scope(&scope, || {
                    let account = app.account_in(&scope)?;
                    Ok(app
                        .store
                        .import_saved_computers_dart(&account, &raw, force)?
                        .to_string())
                })
            })
            .await
    }
    pub async fn cleanup_legacy_key(&self) -> Result<LegacyCleanup, CoreFailure> {
        self.core
            .scoped(|app, scope| async move {
                let account = app.account_in(&scope)?;
                let v = app.auth.cleanup_legacy_key(&account).await?;
                Ok(LegacyCleanup {
                    revoked: v["revoked"] == true,
                    cleared: v["cleared"] == true,
                })
            })
            .await
    }
}
