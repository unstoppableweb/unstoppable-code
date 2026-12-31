use crate::{
    account::{self, Scope},
    api::{BridgeEvent, BridgeMessage, CoreFailure, IdentityImport, SessionCall},
    cache::Cache,
    chats::Peer,
    computers::{Msg, Signal},
    error::{Error, Result, field, required},
    interest::{self, Arbiter, Holder},
    outbox::Outbox,
    overview,
    ports::{
        AuthPort, AuthSession, Command, Emit, Notice, PeerSession, PreviewView, RelayConnector,
        RelayPort, Responder, StorePort,
    },
    push::Fanout,
};
use cc_protocol::rpc::{
    self, LOCAL_CLOSE, MIN_PROTOCOL, check_version, hello_params, no_session, not_connected,
    not_sent, read_version,
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    runtime::Handle,
    sync::oneshot,
    sync::{mpsc, watch},
    task::JoinHandle,
    time::timeout,
};

const OFFLINE_OR_OFF: &str = "This computer is offline or remote access is turned off.";
const STOP_LIMIT: Duration = Duration::from_secs(5);
const MAX_TIMEOUT_MS: u64 = 900_000;
const MAX_JSON_DEPTH: usize = 2048;
pub(crate) const MAIN: &str = "main";
pub(crate) const APP_ADVISOR: &str = "app-advisor";
fn connect_first(error: Error) -> Error {
    if error.code == "account_changed" {
        error
    } else {
        not_connected()
    }
}
fn cancelled() -> Error {
    Error::local("cancelled", "Connection cancelled.")
}
pub(crate) fn shutdown_failure() -> Error {
    Error::local("shutdown", "The connection ended.")
}
fn fired(abort: &watch::Receiver<bool>) -> bool {
    *abort.borrow() || abort.has_changed().is_err()
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
pub(crate) fn computer_id(id: &str) -> Result<&str> {
    if !cc_domain::computers::valid_computer_id(id) {
        return Err(Error::new("invalid_input"));
    }
    Ok(id)
}

enum Slot {
    Connecting {
        generation: u64,
        cancel: watch::Sender<Option<bool>>,
        done: watch::Receiver<bool>,
    },
    Connected {
        generation: u64,
        commands: mpsc::UnboundedSender<Command>,
        protocol: u64,
        task: JoinHandle<()>,
        released: Arc<AtomicBool>,
        relay: Weak<dyn RelayPort>,
        emit: Emit,
    },
}
impl Slot {
    fn holds_channel(&self) -> bool {
        match self {
            Slot::Connecting { .. } => true,
            Slot::Connected {
                task,
                released,
                relay,
                ..
            } => {
                !task.is_finished()
                    || (!released.load(Ordering::SeqCst)
                        && relay.upgrade().is_some_and(|r| r.alive()))
            }
        }
    }
}
const STEP_RELAY: u8 = 0;
const STEP_HANDSHAKE: u8 = 1;
const STEP_REQUEST: u8 = 2;
fn cancelled_at(step: u8) -> Error {
    let (name, message) = match step {
        STEP_HANDSHAKE => ("handshake", "The secure connection did not finish."),
        STEP_REQUEST => ("request", rpc::ENDED),
        _ => ("relay", "Connection cancelled."),
    };
    let mut error = Error::local("cancelled", message);
    error.step = Some(name);
    error
}
pub(crate) struct Taken {
    slots: Vec<(String, Slot)>,
    relay: Option<Arc<dyn RelayPort>>,
}

#[derive(Default)]
struct RelaySlot {
    current: Option<Arc<dyn RelayPort>>,
    generation: u64,
    openings: u64,
}
#[derive(Default)]
struct Reporting {
    opening: u64,
    seq: u64,
}
#[derive(Default)]
pub(crate) struct RelaySnapshot {
    pub(crate) seq: u64,
    pub(crate) peers: Option<Vec<Value>>,
}

pub(crate) struct Inner {
    pub(crate) auth: Arc<dyn AuthPort>,
    pub(crate) store: Arc<dyn StorePort>,
    relays: Arc<dyn RelayConnector>,
    pub(crate) cache: Cache,
    pub(crate) clear_pending: std::sync::atomic::AtomicBool,
    relay: Mutex<RelaySlot>,
    reporting: Mutex<Reporting>,
    relay_open: tokio::sync::Mutex<()>,
    sessions: Mutex<HashMap<String, Slot>>,
    newest: Mutex<HashMap<String, Arc<Mutex<u64>>>>,
    visibility: Mutex<HashMap<String, bool>>,
    this: Weak<Inner>,
    generation: AtomicU64,
    pub(crate) scopes: watch::Sender<Arc<account::Epoch>>,
    pub(crate) writers: Mutex<account::Writers>,
    pub(crate) settled: Arc<watch::Sender<u64>>,
    pub(crate) flushers: Mutex<Vec<account::Flusher>>,
    pub(crate) outbox: Outbox<BridgeMessage>,
    calls: mpsc::UnboundedSender<(i64, Scope, SessionCall)>,
    shutdown_tx: watch::Sender<bool>,
    shutdown: watch::Receiver<bool>,
    signals: Mutex<Option<mpsc::UnboundedSender<Msg>>>,
    interest: Mutex<Arbiter>,
    overviews: Mutex<HashMap<String, (account::Scope, mpsc::UnboundedSender<overview::Msg>)>>,
    visuals: Mutex<HashMap<String, Arc<crate::visuals::Reader>>>,
    pub(crate) pushes: Fanout,
    pub(crate) origin: String,
    name: String,
    platform: String,
}
fn event(v: &Value) -> Option<BridgeEvent> {
    let computer_id = v["computerId"].as_str().unwrap_or_default().to_owned();
    match v["event"].as_str()? {
        "event" => Some(BridgeEvent::Message {
            computer_id,
            message_json: v["message"].to_string(),
        }),
        "closed" => Some(BridgeEvent::Closed {
            computer_id,
            code: v["code"].as_str().unwrap_or_default().into(),
            reason: v["reason"].as_str().unwrap_or_default().into(),
        }),
        "pairingCode" => Some(BridgeEvent::PairingCode {
            computer_id,
            code: v["code"].as_str().unwrap_or_default().into(),
        }),
        _ => None,
    }
}
pub(crate) fn parse_json(raw: &[u8], depth: usize) -> Result<Value> {
    let (mut depth, mut deepest, mut in_string, mut escaped) = (depth, depth, false, false);
    for &b in raw {
        if in_string {
            match (escaped, b) {
                (true, _) => escaped = false,
                (false, b'\\') => escaped = true,
                (false, b'"') => in_string = false,
                _ => {}
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    if deepest > MAX_JSON_DEPTH {
        return Err(Error::new("invalid_json"));
    }
    let mut de = serde_json::Deserializer::from_slice(raw);
    de.disable_recursion_limit();
    let value = <Value as serde::Deserialize>::deserialize(&mut de)
        .map_err(|_| Error::new("invalid_json"))?;
    de.end().map_err(|_| Error::new("invalid_json"))?;
    Ok(value)
}
enum Parsed {
    Connect {
        computer_id: String,
        allow_pairing: bool,
        visible: Option<bool>,
    },
    Invoke {
        computer_id: String,
        channel: String,
        args: Value,
        surface: Option<String>,
        timeout_ms: Option<u64>,
    },
    HostInfo {
        computer_id: String,
    },
    Visible {
        computer_id: String,
        visible: bool,
    },
}
fn parse(call: SessionCall) -> Result<Parsed> {
    Ok(match call {
        SessionCall::Connect {
            computer_id,
            allow_pairing,
            visible,
        } => Parsed::Connect {
            computer_id,
            allow_pairing: allow_pairing.unwrap_or(true),
            visible,
        },
        SessionCall::Invoke {
            computer_id,
            channel,
            args_json,
            surface,
            timeout_ms,
        } => Parsed::Invoke {
            computer_id,
            channel,
            args: parse_json(args_json.as_bytes(), 1)?,
            surface,
            timeout_ms,
        },
        SessionCall::HostInfo { computer_id } => Parsed::HostInfo { computer_id },
        SessionCall::SetOrchestratorVisible {
            computer_id,
            visible,
        } => Parsed::Visible {
            computer_id,
            visible,
        },
    })
}
fn parse_large(call: &SessionCall) -> bool {
    matches!(call, SessionCall::Invoke { args_json, .. } if args_json.len() > 256 * 1024)
}
async fn dispatch(
    inner: Weak<Inner>,
    mut calls: mpsc::UnboundedReceiver<(i64, Scope, SessionCall)>,
) {
    while let Some((id, scope, call)) = calls.recv().await {
        let Some(inner) = inner.upgrade() else {
            return;
        };
        let parsed = if parse_large(&call) {
            tokio::task::spawn_blocking(move || parse(call))
                .await
                .unwrap_or_else(|_| Err(Error::new("native_panic")))
        } else {
            parse(call)
        };
        let parsed = match parsed {
            Ok(parsed) => parsed,
            Err(error) => {
                inner.reply_in(&scope, id, Err(error));
                continue;
            }
        };
        if let Parsed::Connect {
            computer_id,
            allow_pairing,
            visible,
        } = parsed
        {
            let task = inner.clone();
            tokio::spawn(async move {
                let (worker, opened) = (task.clone(), scope.clone());
                let result = tokio::spawn(async move {
                    let replier = worker.clone();
                    worker
                        .guarded(worker.open_session(
                            &opened,
                            &computer_id,
                            allow_pairing,
                            visible,
                            None,
                            |hello| replier.reply_in(&opened, id, Ok(hello)),
                        ))
                        .await
                })
                .await;
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => task.reply_in(&scope, id, Err(error)),
                    Err(_) => task.reply_in(&scope, id, Err(Error::new("native_panic"))),
                }
            });
            continue;
        }
        let queued = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            inner.enqueue(id, &scope, parsed)
        }))
        .unwrap_or_else(|_| Queued::Ready(Err(Error::new("native_panic"))));
        match queued {
            Queued::Ready(result) => inner.reply_in(&scope, id, result),
            Queued::Sent => {}
        }
    }
}
pub(crate) struct Writer {
    pub(crate) generation: u64,
    commands: mpsc::UnboundedSender<Command>,
    surface: &'static str,
    pub(crate) protocol: u64,
}
impl Writer {
    pub(crate) fn request(
        &self,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<oneshot::Receiver<Result<Value>>> {
        Inner::send_request(&self.commands, self.surface, channel, args)
    }
}
enum Queued {
    Ready(Result<Value>),
    Sent,
}

impl Inner {
    pub(crate) fn device(&self) -> (&str, &str) {
        (&self.name, &self.platform)
    }
    pub(crate) fn new(
        auth: Arc<dyn AuthPort>,
        store: Arc<dyn StorePort>,
        relays: Arc<dyn RelayConnector>,
        origin: String,
        name: String,
        platform: String,
        runtime: &Handle,
    ) -> Arc<Self> {
        let (shutdown_tx, shutdown) = watch::channel(false);
        let (calls, calls_rx) = mpsc::unbounded_channel();
        let inner = Arc::new_cyclic(|this: &Weak<Inner>| Inner {
            auth,
            store,
            relays,
            cache: Cache::default(),
            clear_pending: Default::default(),
            relay: Mutex::new(RelaySlot::default()),
            reporting: Mutex::default(),
            relay_open: tokio::sync::Mutex::new(()),
            sessions: Mutex::new(HashMap::new()),
            newest: Mutex::default(),
            visibility: Mutex::new(HashMap::new()),
            this: this.clone(),
            generation: AtomicU64::new(1),
            scopes: watch::Sender::new(account::Epoch::new(0, None)),
            writers: Mutex::default(),
            settled: Arc::new(watch::Sender::new(0)),
            flushers: Mutex::default(),
            outbox: Outbox::new(),
            calls,
            shutdown_tx,
            shutdown,
            signals: Mutex::new(None),
            interest: Mutex::new(Arbiter::default()),
            overviews: Mutex::new(HashMap::new()),
            visuals: Mutex::default(),
            pushes: Fanout::default(),
            origin,
            name,
            platform,
        });
        runtime.spawn(dispatch(Arc::downgrade(&inner), calls_rx));
        inner
    }
    pub(crate) fn submit(&self, id: i64, call: SessionCall) {
        if self.calls.send((id, self.scope(), call)).is_err() {
            self.reply(id, Err(shutdown_failure()));
        }
    }
    pub(crate) fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        self.outbox.close();
    }
    fn notice(&self, opening: u64, notice: Notice) {
        let mut reporting = lock(&self.reporting);
        if matches!(notice, Notice::Opened(_)) {
            reporting.opening = opening;
        } else if reporting.opening != opening {
            return;
        }
        if matches!(notice, Notice::Closed { .. }) {
            reporting.opening = 0;
        }
        reporting.seq += 1;
        let event = match &notice {
            Notice::Opened(peers) => BridgeEvent::RelayOpened {
                peers_json: Value::from(self.annotate(peers.clone())).to_string(),
            },
            Notice::Peers(peers) => BridgeEvent::Peers {
                peers_json: Value::from(self.annotate(peers.clone())).to_string(),
            },
            Notice::Closed { reason, cause } => BridgeEvent::RelayClosed {
                reason: reason.clone(),
                cause: cause.clone(),
            },
        };
        self.signal(Signal::Relay(reporting.seq, notice));
        self.outbox.send(BridgeMessage::Event(event));
    }
    fn deliver(&self, v: &Value) {
        let Some(event) = event(v) else {
            return;
        };
        self.session_signal(&event);
        if let BridgeEvent::Message { computer_id, .. } = &event {
            self.pushes.message(computer_id, &v["message"]);
        }
        self.outbox.send(BridgeMessage::Event(event));
    }
    fn newest(&self, peer: &str) -> Arc<Mutex<u64>> {
        lock(&self.newest)
            .entry(peer.to_owned())
            .or_default()
            .clone()
    }
    fn session_emit(&self, newest: Arc<Mutex<u64>>, generation: u64) -> Emit {
        let this = self.this.clone();
        Arc::new(move |v: Value| {
            let mut newest = lock(&newest);
            if *newest == generation
                && let Some(inner) = this.upgrade()
            {
                inner.deliver(&v);
                if v["event"] == "closed" {
                    *newest = 0;
                }
            }
        })
    }
    pub(crate) fn observe_signals(&self, inbox: mpsc::UnboundedSender<Msg>) {
        *lock(&self.signals) = Some(inbox);
    }
    pub(crate) fn signal(&self, signal: Signal) {
        if let Some(inbox) = lock(&self.signals).as_ref() {
            let _ = inbox.send(Msg::Signal(signal));
        }
    }
    fn session_signal(&self, event: &BridgeEvent) {
        match event {
            BridgeEvent::Closed { computer_id, .. } => self.signal(Signal::SessionClosed {
                computer: computer_id.clone(),
            }),
            BridgeEvent::PairingCode { computer_id, code } => self.signal(Signal::PairingCode {
                computer: computer_id.clone(),
                code: code.clone(),
            }),
            _ => {}
        }
    }
    pub(crate) fn invoke(
        &self,
        peer: &Peer,
        channel: &str,
        args: Vec<Value>,
        limit: Duration,
        reply: Responder,
    ) -> Result<()> {
        let commands = match self.session_in(peer) {
            Ok(commands) => commands,
            Err(error) => {
                reply.cancel();
                return Err(error);
            }
        };
        let sent = commands.send(Command::Request {
            method: "ipc.invoke".into(),
            params: json!({"channel": channel, "args": args, "surface": peer.surface}),
            timeout: limit,
            reply,
        });
        if let Err(mpsc::error::SendError(command)) = sent {
            if let Command::Request { reply, .. } = command {
                reply.cancel();
            }
            return Err(not_sent());
        }
        Ok(())
    }
    async fn ensure_relay_detached(&self) -> Result<Arc<dyn RelayPort>> {
        if let Some(relay) = self.current_relay() {
            return Ok(relay);
        }
        let this = self.this.upgrade().ok_or_else(shutdown_failure)?;
        tokio::spawn(async move { this.ensure_relay().await })
            .await
            .unwrap_or_else(|_| Err(Error::new("native_panic")))
    }
    fn reply_in(&self, scope: &Scope, id: i64, result: Result<Value>) {
        self.reply(id, scope.check().and(result));
    }
    fn reply(&self, id: i64, result: Result<Value>) {
        self.outbox.send(match result {
            Ok(value) => BridgeMessage::Reply {
                id,
                value_json: value.to_string(),
            },
            Err(error) => BridgeMessage::Failed {
                id,
                failure: CoreFailure::from(error),
            },
        });
    }
    pub(crate) async fn guarded<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        let mut shutdown = self.shutdown.clone();
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|s| *s) => Err(shutdown_failure()),
            result = work => result,
        }
    }

    pub(crate) fn annotate(&self, mut peers: Vec<Value>) -> Vec<Value> {
        let pins = self.store.pins().unwrap_or_default();
        for peer in &mut peers {
            let paired = peer["deviceId"]
                .as_str()
                .is_some_and(|id| pins.contains_key(id));
            peer["paired"] = json!(paired);
        }
        peers
    }

    fn current_relay(&self) -> Option<Arc<dyn RelayPort>> {
        lock(&self.relay)
            .current
            .clone()
            .filter(|relay| relay.alive())
    }
    pub(crate) fn rearm_relay(&self) {
        self.relays.rearm();
    }
    async fn ensure_relay(&self) -> Result<Arc<dyn RelayPort>> {
        if let Some(relay) = self.current_relay() {
            return Ok(relay);
        }
        let opening = self.relay_open.lock().await;
        if let Some(relay) = self.current_relay() {
            return Ok(relay);
        }
        self.relays.usable()?;
        let (generation, number) = {
            let mut slot = lock(&self.relay);
            slot.openings += 1;
            (slot.generation, slot.openings)
        };
        let identity = self.store.identity()?;
        let token = match self.auth.relay_token(&identity.device_id).await {
            Ok(token) => token,
            Err(error) => {
                if !self.auth.app_owned()
                    && (error.status == Some(401)
                        || (error.status == Some(403) && error.code != "entitlement_denied"))
                    && let Ok(AuthSession::SignedOut) =
                        self.auth.revalidate_after_auth_failure().await
                {
                    drop(opening);
                    self.leave_account("signed_out").await;
                }
                return Err(error);
            }
        };
        let this = self.this.clone();
        let relay = self
            .relays
            .open(
                &token,
                *identity.seed,
                &self.name,
                &self.platform,
                Arc::new(move |notice| {
                    if let Some(inner) = this.upgrade() {
                        inner.notice(number, notice);
                    }
                }),
            )
            .await?;
        let mut slot = lock(&self.relay);
        if slot.generation != generation || !relay.announce() {
            relay.close("Connection cancelled.");
            return Err(cancelled());
        }
        slot.current = Some(relay.clone());
        Ok(relay)
    }
    pub(crate) async fn computers(&self) -> Result<Vec<Value>> {
        self.computer_account().await?;
        let relay = self.ensure_relay().await?;
        Ok(self.annotate(relay.peers()))
    }
    pub(crate) async fn discover(&self) -> Result<RelaySnapshot> {
        self.computer_account().await?;
        self.ensure_relay().await?;
        Ok(self.relay_snapshot())
    }
    pub(crate) fn relay_snapshot(&self) -> RelaySnapshot {
        let (seq, peers) = {
            let slot = lock(&self.relay);
            let reporting = lock(&self.reporting);
            let peers = slot
                .current
                .as_ref()
                .filter(|relay| relay.alive())
                .map(|relay| relay.peers());
            (reporting.seq, peers)
        };
        RelaySnapshot {
            seq,
            peers: peers.map(|peers| self.annotate(peers)),
        }
    }
    pub(crate) fn relay_status(&self) -> (bool, Vec<Value>) {
        let relay = self.current_relay();
        let peers = relay
            .as_ref()
            .map(|relay| self.annotate(relay.peers()))
            .unwrap_or_default();
        (relay.is_some(), peers)
    }
    pub(crate) async fn relay_probe(&self, timeout_ms: Option<u64>) -> Result<bool> {
        let limit = match timeout_ms {
            None => 3000,
            Some(t) => Some(t)
                .filter(|t| (1..=60_000).contains(t))
                .ok_or_else(|| Error::new("invalid_input"))?,
        };
        Ok(match self.current_relay() {
            Some(relay) => relay.probe(Duration::from_millis(limit)).await,
            None => false,
        })
    }

    async fn stop_slot(
        &self,
        peer: &str,
        slot: Option<Slot>,
        code: &'static str,
        polite: bool,
    ) -> bool {
        match slot {
            Some(Slot::Connecting {
                cancel, mut done, ..
            }) => {
                let _ = cancel.send(Some(polite));
                let _ = timeout(STOP_LIMIT, done.wait_for(|d| *d)).await;
                true
            }
            Some(Slot::Connected {
                commands,
                mut task,
                emit,
                ..
            }) => {
                let _ = commands.send(Command::Close { code, polite });
                if !task.is_finished() && timeout(STOP_LIMIT, &mut task).await.is_err() {
                    task.abort();
                    emit(
                        json!({"event":"closed","computerId":peer,"code":code,"reason":LOCAL_CLOSE}),
                    );
                }
                true
            }
            None => false,
        }
    }
    pub(crate) async fn disconnect_all(&self, code: &'static str) {
        let taken = self.take_all(code);
        self.end_taken(taken, code).await;
    }
    pub(crate) fn take_all(&self, code: &'static str) -> Taken {
        let slots = lock(&self.sessions).drain().collect();
        let relay = {
            let mut slot = lock(&self.relay);
            slot.generation += 1;
            slot.current.take()
        };
        if code != "suspended" {
            self.cache.clear();
        }
        Taken { slots, relay }
    }
    pub(crate) fn take_scope(&self, code: &'static str) -> Taken {
        let taken = self.take_all(code);
        *lock(&self.interest) = Arbiter::default();
        for (peer, slot) in &taken.slots {
            let newest = self.newest(peer);
            let mut newest = lock(&newest);
            match slot {
                Slot::Connected { generation, .. } if *newest == *generation => {
                    self.deliver(
                        &json!({"event":"closed","computerId":peer,"code":code,"reason":LOCAL_CLOSE}),
                    );
                    *newest = 0;
                }
                Slot::Connecting { generation, .. } if *newest == *generation => *newest = 0,
                _ => {}
            }
        }
        if taken.relay.is_some() {
            let opening = lock(&self.reporting).opening;
            if opening != 0 {
                self.notice(
                    opening,
                    Notice::Closed {
                        reason: LOCAL_CLOSE.into(),
                        cause: "closed_by_device".into(),
                    },
                );
            }
        }
        taken
    }
    pub(crate) async fn end_taken(&self, taken: Taken, code: &'static str) {
        let Taken { slots, relay } = taken;
        let ended = join_all(slots.into_iter().map(|(peer, slot)| async move {
            match slot {
                Slot::Connected {
                    generation,
                    commands,
                    protocol,
                    mut task,
                    released,
                    relay,
                    emit,
                } => {
                    let _ = commands.send(Command::Close {
                        code,
                        polite: false,
                    });
                    if !task.is_finished() && timeout(STOP_LIMIT, &mut task).await.is_err() {
                        task.abort();
                        emit(
                            json!({"event":"closed","computerId":peer,"code":code,"reason":LOCAL_CLOSE}),
                        );
                    }
                    Some((
                        peer,
                        Slot::Connected {
                            generation,
                            commands,
                            protocol,
                            task,
                            released,
                            relay,
                            emit,
                        },
                    ))
                }
                connecting => {
                    self.stop_slot(&peer, Some(connecting), code, false).await;
                    None
                }
            }
        }))
        .await;
        {
            let mut sessions = lock(&self.sessions);
            for (peer, slot) in ended.into_iter().flatten() {
                sessions.entry(peer).or_insert(slot);
            }
        }
        if let Some(relay) = relay {
            relay.close(LOCAL_CLOSE);
        }
    }
    pub(crate) fn writer(&self, peer: &Peer) -> Result<Writer> {
        let sessions = lock(&self.sessions);
        peer.scope.check()?;
        match sessions.get(&peer.computer) {
            Some(Slot::Connected {
                generation,
                commands,
                protocol,
                ..
            }) => Ok(Writer {
                generation: *generation,
                commands: commands.clone(),
                surface: peer.surface,
                protocol: *protocol,
            }),
            _ => Err(no_session()),
        }
    }
    pub(crate) fn writes_to(&self, peer: &Peer, generation: u64) -> bool {
        matches!(
            lock(&self.sessions).get(&peer.computer),
            Some(Slot::Connected { generation: g, .. }) if *g == generation
        )
    }
    fn session_in(&self, peer: &Peer) -> Result<mpsc::UnboundedSender<Command>> {
        let sessions = lock(&self.sessions);
        peer.scope.check()?;
        match sessions.get(&peer.computer) {
            Some(Slot::Connected { commands, .. }) => Ok(commands.clone()),
            _ => Err(no_session()),
        }
    }
    pub(crate) async fn open_session(
        &self,
        scope: &Scope,
        peer: &str,
        allow_pairing: bool,
        visible: Option<bool>,
        abort: Option<watch::Receiver<bool>>,
        on_open: impl FnOnce(Value) + Send,
    ) -> Result<()> {
        let peer = computer_id(peer)?.to_string();
        self.computer_account().await?;
        scope.check()?;
        if abort.as_ref().is_some_and(fired) {
            return Err(cancelled_at(STEP_RELAY));
        }
        let generation = self.generation.fetch_add(1, Ordering::SeqCst);
        let newest = self.newest(&peer);
        let emit = self.session_emit(newest.clone(), generation);
        let (cancel, mut cancelled_rx) = watch::channel(None);
        let (done_tx, done) = watch::channel(false);
        let (taken, stale) = {
            let _writers = lock(&self.writers);
            scope.check()?;
            let mut sessions = lock(&self.sessions);
            if sessions.get(&peer).is_some_and(Slot::holds_channel) {
                (true, None)
            } else {
                *lock(&newest) = generation;
                let stale = sessions.insert(
                    peer.clone(),
                    Slot::Connecting {
                        generation,
                        cancel,
                        done,
                    },
                );
                if let Some(visible) = visible {
                    lock(&self.visibility).insert(peer.clone(), visible);
                }
                (false, stale)
            }
        };
        if taken {
            let (relay, _, _) = self.precheck(&peer, allow_pairing).await?;
            drop(relay);
            return Err(Error::local(
                "session_exists",
                "This computer already has a session.",
            ));
        }
        self.stop_slot(&peer, stale, "closed", false).await;
        let mut holder: Option<Box<dyn PeerSession>> = None;
        let step = AtomicU8::new(STEP_RELAY);
        let mut polite = true;
        let abort_wait = async {
            match abort.clone() {
                Some(mut abort) => {
                    let _ = abort.wait_for(|a| *a).await;
                }
                None => std::future::pending().await,
            }
        };
        let result = tokio::select! {
            biased;
            p = cancelled_rx.wait_for(Option::is_some) => {
                polite = p.map(|p| p.unwrap_or(true)).unwrap_or(true);
                Err(cancelled_at(step.load(Ordering::SeqCst)))
            }
            () = abort_wait => Err(cancelled_at(step.load(Ordering::SeqCst))),
            result = self.connect_flow(&peer, allow_pairing, &mut holder, &step, &emit) => result,
        };
        let outcome = match result {
            Ok((hello, version, relay)) => {
                let leftover = {
                    let mut sessions = lock(&self.sessions);
                    let current = matches!(
                        sessions.get(&peer),
                        Some(Slot::Connecting { generation: g, .. }) if *g == generation
                    );
                    let aborted = abort.as_ref().is_some_and(fired);
                    if current && aborted {
                        sessions.remove(&peer);
                    }
                    match holder.take() {
                        Some(mut session) if current && !aborted => {
                            session.set_visible(
                                lock(&self.visibility).get(&peer).copied().unwrap_or(false),
                            );
                            let (commands, rx) = mpsc::unbounded_channel();
                            let released = Arc::new(AtomicBool::new(false));
                            let flag = released.clone();
                            on_open(hello);
                            let task = tokio::spawn(async move {
                                let end = session.run(version, rx).await;
                                flag.store(
                                    matches!(
                                        end.code,
                                        "peer_offline"
                                            | "undeliverable"
                                            | "relay_closed"
                                            | "relay_replaced"
                                    ),
                                    Ordering::SeqCst,
                                );
                            });
                            sessions.insert(
                                peer.clone(),
                                Slot::Connected {
                                    generation,
                                    commands,
                                    protocol: version,
                                    task,
                                    released,
                                    relay: Arc::downgrade(&relay),
                                    emit: emit.clone(),
                                },
                            );
                            self.session_opened(&peer);
                            None
                        }
                        session => Some(session),
                    }
                };
                match leftover {
                    None => Ok(()),
                    Some(session) => {
                        if let Some(mut session) = session {
                            session.close().await;
                        }
                        Err(cancelled_at(STEP_RELAY))
                    }
                }
            }
            Err(error) => {
                {
                    let mut sessions = lock(&self.sessions);
                    if matches!(
                        sessions.get(&peer),
                        Some(Slot::Connecting { generation: g, .. }) if *g == generation
                    ) {
                        sessions.remove(&peer);
                    }
                }
                if let Some(mut session) = holder.take()
                    && polite
                {
                    session.close().await;
                }
                Err(error)
            }
        };
        let _ = done_tx.send(true);
        outcome
    }
    async fn precheck(
        &self,
        peer: &str,
        allow_pairing: bool,
    ) -> Result<(Arc<dyn RelayPort>, String, Option<String>)> {
        let relay = self.ensure_relay_detached().await?;
        let target = relay
            .peer(peer)
            .ok_or_else(|| Error::local("peer_offline", OFFLINE_OR_OFF))?;
        if target["acceptsRemoteControl"] != true {
            return Err(Error::local("remote_access_off", OFFLINE_OR_OFF));
        }
        let public = field(&target, "publicKey")?.to_string();
        let pin = self.store.pin(peer)?;
        if pin.is_none() && !allow_pairing {
            return Err(Error::local(
                "pairing_required",
                "Pair this computer again to connect.",
            ));
        }
        if pin.as_ref().is_some_and(|p| p != &public) {
            return Err(Error::local(
                "peer_identity_changed",
                "The computer identity changed.",
            ));
        }
        Ok((relay, public, pin))
    }

    async fn connect_flow(
        &self,
        peer: &str,
        allow_pairing: bool,
        holder: &mut Option<Box<dyn PeerSession>>,
        step: &AtomicU8,
        emit: &Emit,
    ) -> Result<(Value, u64, Arc<dyn RelayPort>)> {
        let (relay, public, pin) = self.precheck(peer, allow_pairing).await?;
        let seed = self.store.identity()?.seed;
        let session = holder.insert(relay.open_session(peer, &public, *seed, emit.clone())?);
        if pin.is_none() {
            step.store(STEP_HANDSHAKE, Ordering::SeqCst);
            let code = session.establish("pair").await?;
            emit(json!({"event":"pairingCode","computerId":peer,"code":code}));
            step.store(STEP_REQUEST, Ordering::SeqCst);
            let result = session
                .call(
                    "pair.request",
                    json!({"name":self.name,"platform":"darwin","kind":"mobile"}),
                    Duration::from_secs(125),
                )
                .await?;
            step.store(STEP_RELAY, Ordering::SeqCst);
            if result["approved"] != true {
                return Err(Error::local(
                    "pairing_declined",
                    "Pairing was declined or expired.",
                ));
            }
            self.store.remember_pin(peer, &public)?;
        }
        step.store(STEP_HANDSHAKE, Ordering::SeqCst);
        session.establish("control").await?;
        step.store(STEP_REQUEST, Ordering::SeqCst);
        let opened = async {
            let mut hello = session
                .call(
                    "session.hello",
                    hello_params(MIN_PROTOCOL),
                    Duration::from_secs(15),
                )
                .await?;
            let version = read_version(&hello)?;
            if version != MIN_PROTOCOL {
                hello = session
                    .call(
                        "session.hello",
                        hello_params(version),
                        Duration::from_secs(15),
                    )
                    .await?;
                check_version(&hello, version)?;
            }
            Ok((hello, version))
        }
        .await;
        match opened {
            Ok((hello, version)) => Ok((hello, version, relay)),
            Err(error) => {
                session.fail("control_failed", "The control session could not open.");
                Err(error)
            }
        }
    }
    fn responder(&self, id: i64, scope: &Scope) -> Responder {
        let (this, scope) = (self.this.clone(), scope.clone());
        Responder::new(move |result| {
            if let Some(inner) = this.upgrade() {
                inner.reply_in(&scope, id, result);
            }
        })
    }
    fn enqueue(&self, id: i64, scope: &Scope, call: Parsed) -> Queued {
        match self.session_command(id, scope, call) {
            Ok(queued) => queued,
            Err(error) => Queued::Ready(Err(error)),
        }
    }
    fn session_command(&self, id: i64, scope: &Scope, call: Parsed) -> Result<Queued> {
        let peer_in = |peer: &str, surface: &'static str| -> Result<Peer> {
            Ok(Peer {
                computer: computer_id(peer)?.to_owned(),
                surface,
                scope: scope.clone(),
            })
        };
        match call {
            Parsed::Connect { .. } => Err(Error::new("unknown_operation")),
            Parsed::Visible {
                computer_id: peer,
                visible,
            } => {
                self.set_visible(&peer_in(&peer, MAIN)?, visible)?;
                Ok(Queued::Ready(Ok(Value::Null)))
            }
            Parsed::HostInfo { computer_id: peer } => {
                let commands = self
                    .session_in(&peer_in(&peer, MAIN)?)
                    .map_err(connect_first)?;
                if let Err(mpsc::error::SendError(command)) = commands.send(Command::HostInfo {
                    reply: self.responder(id, scope),
                }) {
                    if let Command::HostInfo { reply } = command {
                        reply.cancel();
                    }
                    return Err(not_connected());
                }
                Ok(Queued::Sent)
            }
            Parsed::Invoke {
                computer_id: peer,
                channel,
                args,
                surface,
                timeout_ms,
            } => {
                let surface = match surface.as_deref().unwrap_or(MAIN) {
                    MAIN => MAIN,
                    APP_ADVISOR => APP_ADVISOR,
                    _ => return Err(Error::new("invalid_surface")),
                };
                let peer = peer_in(&peer, surface)?;
                let limit = match timeout_ms {
                    None => 15_000,
                    Some(t) => Some(t)
                        .filter(|t| (1..=MAX_TIMEOUT_MS).contains(t))
                        .ok_or_else(|| Error::new("invalid_input"))?,
                };
                let channel = required(&channel)?.to_string();
                let args = match args {
                    Value::Array(args) => args,
                    _ => Vec::new(),
                };
                let commands = self.session_in(&peer).map_err(connect_first)?;
                let request = |args: Vec<Value>| Command::Request {
                    method: "ipc.invoke".into(),
                    params: json!({"channel":channel,"args":args,"surface":surface}),
                    timeout: Duration::from_millis(limit),
                    reply: self.responder(id, scope),
                };
                let sent = if interest::owned(&channel) {
                    let mut arbiter = lock(&self.interest);
                    scope.check()?;
                    arbiter.bridge_write(
                        &peer.computer,
                        surface,
                        &channel,
                        &Value::Array(args.clone()),
                    );
                    commands.send(request(args))
                } else {
                    commands.send(request(args))
                };
                if let Err(mpsc::error::SendError(command)) = sent {
                    if let Command::Request { reply, .. } = command {
                        reply.cancel();
                    }
                    return Err(not_sent());
                }
                Ok(Queued::Sent)
            }
        }
    }

    pub(crate) fn set_visible(&self, peer: &Peer, visible: bool) -> Result<()> {
        self.in_scope(&peer.scope, || {
            lock(&self.visibility).insert(peer.computer.clone(), visible);
            if let Ok(commands) = self.session_in(peer) {
                let _ = commands.send(Command::Visible(visible));
            }
            Ok(())
        })
    }
    pub(crate) fn clear_visibility(&self) {
        lock(&self.visibility).clear();
    }
    pub(crate) fn request(
        &self,
        peer: &Peer,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<oneshot::Receiver<Result<Value>>> {
        let commands = self.session_in(peer)?;
        Self::send_request(&commands, peer.surface, channel, args)
    }
    pub(crate) async fn host_hello(&self, peer: &Peer) -> Result<Value> {
        let commands = self.session_in(peer)?;
        let (tx, rx) = oneshot::channel();
        commands
            .send(Command::HostInfo {
                reply: Responder::new(move |result| {
                    let _ = tx.send(result);
                }),
            })
            .map_err(|_| not_connected())?;
        rx.await
            .unwrap_or_else(|_| Err(rpc::ended("session_ended")))
    }
    pub(crate) async fn open_preview(&self, peer: &Peer) -> Result<Arc<dyn PreviewView>> {
        let commands = self.session_in(peer)?;
        let (reply, rx) = oneshot::channel();
        commands
            .send(Command::Preview { reply })
            .map_err(|_| not_connected())?;
        rx.await.unwrap_or_else(|_| Err(not_connected()))
    }

    fn send_request(
        commands: &mpsc::UnboundedSender<Command>,
        surface: &str,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<oneshot::Receiver<Result<Value>>> {
        let (tx, rx) = oneshot::channel();
        commands
            .send(Command::Request {
                method: "ipc.invoke".into(),
                params: json!({"channel":channel,"args":args,"surface":surface}),
                timeout: Duration::from_millis(15_000),
                reply: Responder::new(move |result| {
                    let _ = tx.send(result);
                }),
            })
            .map_err(|_| not_sent())?;
        Ok(rx)
    }
    pub(crate) fn claim_interest(
        &self,
        peer: &Peer,
        holder: Holder,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<Option<oneshot::Receiver<Result<Value>>>> {
        let commands = self.session_in(peer)?;
        let computer = peer.computer.as_str();
        let mut arbiter = lock(&self.interest);
        peer.scope.check()?;
        match arbiter.claim(computer, "main", holder, channel, Value::Array(args)) {
            None => Ok(None),
            Some(Value::Array(args)) => match Self::send_request(&commands, MAIN, channel, args) {
                Ok(rx) => Ok(Some(rx)),
                Err(error) => {
                    arbiter.unsent(computer, "main", channel);
                    Err(error)
                }
            },
            Some(_) => Ok(None),
        }
    }
    pub(crate) fn write_interest_on(
        &self,
        peer: &Peer,
        holder: Holder,
        channel: &str,
        args: Vec<Value>,
    ) -> Result<oneshot::Receiver<Result<Value>>> {
        self.write_interest_while(peer, holder, channel, args, || true)?
            .ok_or_else(not_sent)
    }
    pub(crate) fn write_interest_while(
        &self,
        peer: &Peer,
        holder: Holder,
        channel: &str,
        args: Vec<Value>,
        current: impl FnOnce() -> bool,
    ) -> Result<Option<oneshot::Receiver<Result<Value>>>> {
        let commands = self.session_in(peer)?;
        let (computer, surface) = (peer.computer.as_str(), peer.surface);
        let mut arbiter = lock(&self.interest);
        peer.scope.check()?;
        if !current() {
            return Ok(None);
        }
        arbiter.write(
            computer,
            surface,
            holder,
            channel,
            &Value::Array(args.clone()),
        );
        Self::send_request(&commands, surface, channel, args)
            .map(Some)
            .inspect_err(|_| {
                arbiter.unsent(computer, surface, channel);
            })
    }
    pub(crate) fn interest_unsent(&self, peer: &Peer, channel: &str) {
        let mut arbiter = lock(&self.interest);
        if peer.scope.live() {
            arbiter.unsent(&peer.computer, MAIN, channel);
        }
    }
    pub(crate) fn release_interest(&self, peer: &Peer, holder: Holder) {
        let mut arbiter = lock(&self.interest);
        if peer.scope.live() {
            arbiter.release(&peer.computer, holder);
        }
    }
    pub(crate) fn observe_overview(
        &self,
        peer: &Peer,
        inbox: mpsc::UnboundedSender<overview::Msg>,
    ) {
        let previous =
            lock(&self.overviews).insert(peer.computer.clone(), (peer.scope.clone(), inbox));
        if let Some((_, previous)) = previous {
            let _ = previous.send(overview::Msg::Replaced);
        }
    }
    pub(crate) fn overview_inbox(
        &self,
        peer: &Peer,
    ) -> Option<mpsc::UnboundedSender<overview::Msg>> {
        lock(&self.overviews)
            .get(&peer.computer)
            .filter(|(scope, _)| scope.same(&peer.scope) && scope.live())
            .map(|(_, inbox)| inbox.clone())
    }
    pub(crate) fn forget_overview(&self, peer: &str, inbox: &mpsc::UnboundedSender<overview::Msg>) {
        let mut overviews = lock(&self.overviews);
        if overviews
            .get(peer)
            .is_some_and(|(_, tx)| tx.same_channel(inbox))
        {
            overviews.remove(peer);
        }
    }
    pub(crate) fn visuals(&self, computer: &str) -> Arc<crate::visuals::Reader> {
        lock(&self.visuals)
            .entry(computer.to_owned())
            .or_default()
            .clone()
    }
    fn session_opened(&self, peer: &str) {
        lock(&self.interest).session_opened(peer);
        self.pushes.opened(peer);
    }
    fn take_slot(
        &self,
        scope: &Scope,
        peer: &str,
        take: impl FnOnce(&Slot) -> bool,
    ) -> Result<Option<Slot>> {
        let mut sessions = lock(&self.sessions);
        scope.check()?;
        Ok(match sessions.get(peer) {
            Some(slot) if take(slot) => sessions.remove(peer),
            _ => None,
        })
    }
    pub(crate) async fn cancel_connect(&self, scope: &Scope, peer: &str) -> Result<bool> {
        let peer = computer_id(peer)?;
        let slot = self.take_slot(scope, peer, |slot| matches!(slot, Slot::Connecting { .. }))?;
        Ok(self.stop_slot(peer, slot, "cancelled", true).await)
    }
    pub(crate) async fn release_ended(&self, scope: &Scope, peer: &str) {
        let slot = self.take_slot(
            scope,
            peer,
            |slot| matches!(slot, Slot::Connected { task, .. } if task.is_finished()),
        );
        if let Ok(slot @ Some(_)) = slot {
            self.stop_slot(peer, slot, "closed", false).await;
        }
    }
    pub(crate) async fn disconnect(&self, scope: &Scope, peer: &str, forget: bool) -> Result<()> {
        let peer = computer_id(peer)?;
        let slot = self.take_slot(scope, peer, |_| true)?;
        self.stop_slot(peer, slot, "closed", true).await;
        self.in_scope(scope, || {
            if let Some(account) = scope.account() {
                self.cache.clear_computer(&account, peer);
            }
            if forget {
                if let Some(account) = scope.account() {
                    crate::saved::forget(self, &account, peer)?;
                }
                self.store.forget_pin(peer)?;
            }
            Ok(())
        })
    }
    pub(crate) async fn import_identity(
        &self,
        source: IdentityImport,
        force: bool,
    ) -> Result<Value> {
        let before = self.store.existing_identity()?.map(|i| i.public());
        let result = match source {
            IdentityImport::DartRecord { record } => {
                self.store.identity_import_dart(&record, force)?
            }
            IdentityImport::Seed { seed, pins_json } => {
                let seed = required(&seed)?.to_string();
                let pins = match pins_json {
                    Some(raw) => parse_json(raw.as_bytes(), 1)?,
                    None => Value::Null,
                };
                self.store.identity_import(&seed, &pins, force)?
            }
        };
        let after = self.store.identity()?.public();
        if before.is_some_and(|b| b != after) {
            self.disconnect_all("identity_changed").await;
        }
        Ok(result)
    }
}
#[cfg(feature = "diagnostics")]
impl Inner {
    pub(crate) fn cache_read(&self, scope: &Scope, peer: &str, key: &str) -> Result<Option<Value>> {
        let account = self.account_in(scope)?;
        let key = Cache::key(&account, computer_id(peer)?, required(key)?);
        Ok(self.cache.get(&key))
    }
    pub(crate) fn cache_write(
        &self,
        scope: &Scope,
        peer: &str,
        key: &str,
        value: Value,
    ) -> Result<()> {
        self.in_scope(scope, || {
            let account = self.account_in(scope)?;
            let key = Cache::key(&account, computer_id(peer)?, required(key)?);
            self.cache.put(key, value);
            Ok(())
        })
    }
    pub(crate) fn cache_clear(&self, scope: &Scope, which: crate::api::CacheScope) -> Result<()> {
        self.in_scope(scope, || {
            self.cache_clear_in(&self.account_in(scope)?, which)
        })
    }
    fn cache_clear_in(&self, account: &str, scope: crate::api::CacheScope) -> Result<()> {
        use crate::api::CacheScope;
        let account = account.to_owned();
        match scope {
            CacheScope::Account => self.cache.clear_account(&account),
            CacheScope::Computer { computer_id: peer } => {
                self.cache.clear_computer(&account, computer_id(&peer)?)
            }
            CacheScope::Entry {
                computer_id: peer,
                key,
            } => {
                let key = Cache::key(&account, computer_id(&peer)?, required(&key)?);
                self.cache.remove(&key);
            }
        }
        Ok(())
    }
}
