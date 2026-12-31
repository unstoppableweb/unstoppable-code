pub(crate) mod destination;
pub(crate) mod proxy;
pub(crate) mod tunnel;

use crate::{
    relay::{Relay, Replacement},
    session::{Received, Session, Wire},
};
use cc_app::ports::{
    AuthPort, BoxFuture, Emit, LiveShareConnector, LiveShareEnd, LiveShareLink, LiveShareNotify,
    LiveShareOpen, LiveShareProxy, LiveShareSignal, LiveShareView, Notice, StorePort,
};
use cc_protocol::{
    RpcFailure,
    live_share::{self as wire, Hello, Layout},
    rpc, v8,
};
use proxy::{OpenRequest, Proxy, Reach};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64},
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until},
};
use tunnel::{Mux, Outgoing, StreamCommand, StreamKey};
use zeroize::Zeroizing;

const RETRY_FIRST: Duration = Duration::from_secs(2);
const RETRY_MAX: Duration = Duration::from_secs(60);
const STABLE_SESSION: Duration = Duration::from_secs(30);
const HELLO_REFRESH: Duration = Duration::from_secs(30);
const REQUEST_LIMIT: Duration = Duration::from_secs(15);
const OPEN_LIMIT: Duration = Duration::from_secs(30);
const CALL_LIMIT: Duration = Duration::from_secs(30);

pub(crate) struct LiveShareViewers {
    pub(crate) auth: Arc<dyn AuthPort>,
    pub(crate) store: Arc<dyn StorePort>,
}

enum Command {
    Follow(bool),
    ReadFile {
        file_root_id: String,
        relative_path: String,
        reply: oneshot::Sender<cc_protocol::Result<Value>>,
    },
}

struct View {
    commands: mpsc::UnboundedSender<Command>,
    proxy: Proxy,
    stop: std::sync::Mutex<Option<mpsc::Sender<()>>>,
}

impl LiveShareView for View {
    fn follow(&self, following: bool) {
        let _ = self.commands.send(Command::Follow(following));
    }
    fn proxy(&self) -> LiveShareProxy {
        LiveShareProxy {
            port: self.proxy.port(),
            username: proxy::PROXY_USER.into(),
            password: self.proxy.password().into(),
            realm: self.proxy.realm().into(),
        }
    }
    fn read_file(
        &self,
        file_root_id: String,
        relative_path: String,
    ) -> BoxFuture<'_, cc_protocol::Result<Value>> {
        let (reply, answer) = oneshot::channel();
        let sent = self
            .commands
            .send(Command::ReadFile {
                file_root_id,
                relative_path,
                reply,
            })
            .is_ok();
        Box::pin(async move {
            if !sent {
                return Err(offline());
            }
            answer.await.unwrap_or_else(|_| Err(offline()))
        })
    }
    fn close(&self) {
        self.proxy.close();
        self.stop
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }
}

fn offline() -> RpcFailure {
    RpcFailure::local("not_connected", "The owner's computer isn't connected.")
}

impl LiveShareConnector for LiveShareViewers {
    fn open(
        &self,
        request: LiveShareOpen,
        notify: LiveShareNotify,
    ) -> BoxFuture<'_, cc_protocol::Result<Arc<dyn LiveShareView>>> {
        Box::pin(async move {
            for value in [&request.grant_id, &request.host_device_id] {
                if value.is_empty() || value.len() > 256 {
                    return Err(RpcFailure::new("invalid_input"));
                }
            }
            if !cc_domain::computers::valid_computer_id(&request.host_device_id) {
                return Err(RpcFailure::new("invalid_input"));
            }
            let identity = self.store.identity()?;
            let (commands, commands_rx) = mpsc::unbounded_channel();
            let (opens, opens_rx) = mpsc::unbounded_channel();
            let (stop, stop_rx) = mpsc::channel(1);
            let proxy = Proxy::start(opens, Reach::Shared)
                .await
                .map_err(|_| RpcFailure::local("proxy_failed", "The page view could not start."))?;
            let actor = Actor {
                auth: self.auth.clone(),
                grant_id: request.grant_id,
                host: request.host_device_id,
                device_id: identity.device_id.clone(),
                seed: identity.seed,
                name: request.name,
                platform: request.platform,
                notify,
                following: None,
                link: None,
                delay: RETRY_FIRST,
                ever_connected: false,
                generation: 0,
                commands: commands_rx,
                opens: opens_rx,
                stop: stop_rx,
                replaced: Arc::new(AtomicBool::new(false)),
                opened: Arc::new(AtomicU64::new(0)),
            };
            tokio::spawn(actor.run());
            Ok(Arc::new(View {
                commands,
                proxy,
                stop: std::sync::Mutex::new(Some(stop)),
            }) as Arc<dyn LiveShareView>)
        })
    }
}

enum Pending {
    Hello,
    Quiet,
    Open(u32),
    Call(oneshot::Sender<cc_protocol::Result<Value>>),
}

enum Wake {
    Stop,
    Again,
}

struct Actor {
    auth: Arc<dyn AuthPort>,
    grant_id: String,
    host: String,
    device_id: String,
    seed: Zeroizing<[u8; 32]>,
    name: String,
    platform: String,
    notify: LiveShareNotify,
    following: Option<bool>,
    link: Option<LiveShareLink>,
    delay: Duration,
    ever_connected: bool,
    generation: u64,
    commands: mpsc::UnboundedReceiver<Command>,
    opens: mpsc::UnboundedReceiver<OpenRequest>,
    stop: mpsc::Receiver<()>,
    replaced: Arc<AtomicBool>,
    opened: Arc<AtomicU64>,
}

impl Actor {
    fn link(&mut self, link: LiveShareLink) {
        if self.link != Some(link) {
            self.link = Some(link);
            (self.notify)(LiveShareSignal::Link(link));
        }
    }

    fn waiting_link(&self) -> LiveShareLink {
        if self.ever_connected {
            LiveShareLink::Reconnecting
        } else {
            LiveShareLink::Offline
        }
    }

    fn idle_command(&mut self, command: Command) {
        match command {
            Command::Follow(following) => self.following = Some(following),
            Command::ReadFile { reply, .. } => {
                let _ = reply.send(Err(offline()));
            }
        }
    }

    async fn idle(
        &mut self,
        deadline: Option<Instant>,
        notices: &mut mpsc::UnboundedReceiver<Notice>,
    ) -> Wake {
        loop {
            tokio::select! {
                _ = self.stop.recv() => return Wake::Stop,
                command = self.commands.recv() => match command {
                    Some(command) => self.idle_command(command),
                    None => return Wake::Stop,
                },
                open = self.opens.recv() => {
                    if let Some(open) = open {
                        let _ = open.reply.send(Err("unavailable"));
                    }
                }
                notice = notices.recv() => match notice {
                    Some(Notice::Peers(_) | Notice::Closed { .. }) => return Wake::Again,
                    Some(Notice::Opened(_)) => {}
                    None => return Wake::Again,
                },
                _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    return Wake::Again;
                }
            }
        }
    }

    async fn back_off(&mut self, notices: &mut mpsc::UnboundedReceiver<Notice>) -> Wake {
        let deadline = Instant::now() + self.delay;
        self.delay = (self.delay * 2).min(RETRY_MAX);
        loop {
            match self.idle(Some(deadline), notices).await {
                Wake::Again if Instant::now() < deadline => continue,
                wake => return wake,
            }
        }
    }

    async fn run(mut self) {
        let end = self.connect_loop().await;
        if let Some(end) = end {
            (self.notify)(LiveShareSignal::Ended(end));
        }
    }

    async fn open_relay(
        &mut self,
        notices: &mpsc::UnboundedSender<Notice>,
    ) -> Result<Relay, Option<LiveShareEnd>> {
        let token = match self
            .auth
            .live_share_relay_token(&self.device_id, &self.grant_id)
            .await
        {
            Ok(token) => token,
            Err(error) => {
                return Err(match (error.status, error.code.as_str()) {
                    (Some(400), _) | (_, "capability_unavailable") => {
                        Some(LiveShareEnd::Unsupported)
                    }
                    (Some(401 | 403 | 404), _) => Some(LiveShareEnd::Unavailable),
                    _ => None,
                });
            }
        };
        let raw = token["token"].as_str().unwrap_or_default();
        if wire::verify_token(raw, &self.grant_id, &self.host, &self.device_id).is_err() {
            return Err(Some(LiveShareEnd::Unsupported));
        }
        let notices = notices.clone();
        let replacement = Replacement {
            replaced: self.replaced.clone(),
            opened: self.opened.clone(),
            socket: self
                .opened
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1,
        };
        self.replaced
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let relay = Relay::open_as(
            &token,
            *self.seed,
            &self.name,
            &self.platform,
            Arc::new(move |notice| {
                let _ = notices.send(notice);
            }),
            replacement,
            true,
        )
        .await
        .map_err(|_| None)?;
        relay.announce();
        Ok(relay)
    }

    async fn connect_loop(&mut self) -> Option<LiveShareEnd> {
        let (notices_tx, mut notices) = mpsc::unbounded_channel();
        let mut relay: Option<Relay> = None;
        self.link(LiveShareLink::Connecting);
        loop {
            if !relay.as_ref().is_some_and(Relay::alive) {
                relay = None;
                match self.open_relay(&notices_tx).await {
                    Ok(opened) => relay = Some(opened),
                    Err(Some(end)) => return Some(end),
                    Err(None) => {
                        let link = self.waiting_link();
                        self.link(link);
                        match self.back_off(&mut notices).await {
                            Wake::Stop => return None,
                            Wake::Again => continue,
                        }
                    }
                }
            }
            let Some(socket_relay) = relay.as_ref() else {
                continue;
            };
            if socket_relay.peer(&self.host).is_none() {
                let link = self.waiting_link();
                self.link(link);
                match self.idle(None, &mut notices).await {
                    Wake::Stop => return None,
                    Wake::Again => continue,
                }
            }
            let Ok(socket) = socket_relay.channel(&self.host) else {
                relay = None;
                continue;
            };
            let (emit_tx, emit_rx) = mpsc::unbounded_channel();
            let emit: Emit = Arc::new(move |value: Value| {
                let _ = emit_tx.send(value);
            });
            let session = Session::unpinned(socket, &self.host, *self.seed, emit);
            let started = Instant::now();
            match self.session(session, emit_rx).await {
                Outcome::Stop => return None,
                Outcome::Ended(end) => return Some(end),
                Outcome::Lost { connected } => {
                    let link = self.waiting_link();
                    self.link(link);
                    if connected && started.elapsed() >= STABLE_SESSION {
                        self.delay = RETRY_FIRST;
                        continue;
                    }
                    match self.back_off(&mut notices).await {
                        Wake::Stop => return None,
                        Wake::Again => {}
                    }
                }
            }
        }
    }

    async fn session(
        &mut self,
        mut session: Session,
        mut emitted: mpsc::UnboundedReceiver<Value>,
    ) -> Outcome {
        if session.establish("control").await.is_err() {
            return Outcome::Lost { connected: false };
        }
        let hello = match request(
            &mut session,
            &mut emitted,
            wire::HELLO,
            wire::hello_params(),
        )
        .await
        {
            Ok(hello) => hello,
            Err(error) => {
                if error.code == wire::NOT_ADMITTED {
                    session.close().await;
                    return Outcome::Ended(LiveShareEnd::Removed);
                }
                session.close().await;
                return Outcome::Lost { connected: false };
            }
        };
        let Some(hello) = Hello::parse(v8::plain(&hello)) else {
            session.close().await;
            return Outcome::Ended(LiveShareEnd::Unsupported);
        };
        self.generation += 1;
        let follows = hello.serves(wire::FEATURE_LAYOUT);
        let tunnels = hello.serves(wire::FEATURE_TUNNEL);
        (self.notify)(LiveShareSignal::Hello(hello));
        self.ever_connected = true;
        self.delay = RETRY_FIRST;
        self.link(LiveShareLink::Connected);
        let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<(StreamKey, StreamCommand)>();
        let mut mux = tunnels.then(|| Mux::new(self.generation, stream_tx.clone()));
        let mut pending: HashMap<u64, (Pending, Instant)> = HashMap::new();
        let mut out = Outbound::default();
        if follows {
            out.request(
                wire::SUBSCRIBE,
                wire::subscribe_params(),
                Pending::Quiet,
                REQUEST_LIMIT,
            );
            if let Some(following) = self.following {
                out.request(
                    wire::FOLLOW,
                    wire::follow_params(following),
                    Pending::Quiet,
                    REQUEST_LIMIT,
                );
            }
        }
        let mut refresh = tokio::time::interval_at(Instant::now() + HELLO_REFRESH, HELLO_REFRESH);
        let outcome = 'session: loop {
            if let Some(mux) = mux.as_mut() {
                for message in mux.pump() {
                    out.push(message);
                }
            }
            if let Err(outcome) = out.flush(&mut session, &mut pending, mux.as_mut()).await {
                break 'session outcome;
            }
            let next_deadline = pending.values().map(|(_, at)| *at).min();
            tokio::select! {
                _ = self.stop.recv() => {
                    session.close().await;
                    break 'session Outcome::Stop;
                }
                command = self.commands.recv() => match command {
                    None => {
                        session.close().await;
                        break 'session Outcome::Stop;
                    }
                    Some(Command::Follow(following)) => {
                        self.following = Some(following);
                        if follows {
                            out.request(wire::FOLLOW, wire::follow_params(following), Pending::Quiet, REQUEST_LIMIT);
                        }
                    }
                    Some(Command::ReadFile { file_root_id, relative_path, reply }) => {
                        out.request(wire::CALL, wire::file_read_params(&file_root_id, &relative_path), Pending::Call(reply), CALL_LIMIT);
                    }
                },
                open = self.opens.recv() => {
                    if let Some(open) = open {
                        match mux.as_mut() {
                            Some(mux) => {
                                if let Some(message) = mux.open(&open.host, open.port, open.reply) {
                                    out.push(message);
                                }
                            }
                            None => {
                                let _ = open.reply.send(Err("policy"));
                            }
                        }
                    }
                }
                command = stream_rx.recv() => {
                    if let (Some((key, command)), Some(mux)) = (command, mux.as_mut()) {
                        for message in mux.command(key, command) {
                            out.push(message);
                        }
                    }
                }
                _ = refresh.tick() => {
                    out.request(wire::HELLO, wire::hello_params(), Pending::Hello, REQUEST_LIMIT);
                }
                _ = sleep_until(next_deadline.unwrap_or_else(Instant::now)), if next_deadline.is_some() => {
                    let now = Instant::now();
                    let expired: Vec<u64> = pending.iter().filter(|(_, (_, at))| *at <= now).map(|(id, _)| *id).collect();
                    for id in expired {
                        if let Some((kind, _)) = pending.remove(&id) {
                            settle(kind, Err(rpc::timed_out()), mux.as_mut(), &mut out, &self.notify);
                        }
                    }
                }
                wire = session.wait() => {
                    let received = session.step(wire).await;
                    match received {
                        Received::Response { id, result } => {
                            if let Some((kind, _)) = pending.remove(&id) {
                                if let (Pending::Hello, Err(error)) = (&kind, &result)
                                    && error.code == wire::NOT_ADMITTED
                                {
                                    session.close().await;
                                    break 'session Outcome::Ended(LiveShareEnd::Removed);
                                }
                                settle(kind, result, mux.as_mut(), &mut out, &self.notify);
                            }
                        }
                        Received::Tunnel { name, payload } => {
                            if let Some(replies) = mux.as_mut().and_then(|mux| mux.event(&name, &payload)) {
                                for reply in replies {
                                    out.push(reply);
                                }
                            }
                        }
                        Received::Ended(_) => break 'session Outcome::Lost { connected: true },
                        Received::Nothing => {}
                    }
                    while let Ok(message) = emitted.try_recv() {
                        if let Some(end) = self.event(&message) {
                            session.close().await;
                            break 'session Outcome::Ended(end);
                        }
                    }
                }
            }
        };
        if let Some(mut mux) = mux {
            mux.close();
        }
        for (_, (kind, _)) in pending.drain() {
            if let Pending::Call(reply) = kind {
                let _ = reply.send(Err(rpc::ended("session_ended")));
            }
        }
        outcome
    }

    fn event(&self, emitted: &Value) -> Option<LiveShareEnd> {
        if emitted["event"] != "event" {
            return None;
        }
        let message = v8::as_map(&emitted["message"])?;
        let name = message["name"].as_str()?;
        let payload = v8::as_map(v8::plain(&message["payload"]))?;
        match name {
            wire::FRAME if payload["subscriptionId"] == wire::LAYOUT_SUBSCRIPTION => {
                if let Some(layout) = Layout::parse(v8::plain(&payload["frame"])) {
                    (self.notify)(LiveShareSignal::Layout(layout));
                }
                None
            }
            wire::ENDED if payload["reason"] == "removed" => Some(LiveShareEnd::Removed),
            _ => None,
        }
    }
}

enum Outcome {
    Stop,
    Ended(LiveShareEnd),
    Lost { connected: bool },
}

#[derive(Default)]
struct Outbound {
    queue: Vec<Queued>,
}

enum Queued {
    Event {
        name: &'static str,
        payload: Value,
    },
    Request {
        method: &'static str,
        params: Value,
        kind: Pending,
        limit: Duration,
    },
}

impl Outbound {
    fn request(&mut self, method: &'static str, params: Value, kind: Pending, limit: Duration) {
        self.queue.push(Queued::Request {
            method,
            params,
            kind,
            limit,
        });
    }
    fn push(&mut self, message: Outgoing) {
        match message {
            Outgoing::Event { name, payload } => self.queue.push(Queued::Event { name, payload }),
            Outgoing::Open { id, params } => {
                self.request(tunnel::OPEN, params, Pending::Open(id), OPEN_LIMIT)
            }
        }
    }
    async fn flush(
        &mut self,
        session: &mut Session,
        pending: &mut HashMap<u64, (Pending, Instant)>,
        mut mux: Option<&mut Mux>,
    ) -> Result<(), Outcome> {
        for queued in std::mem::take(&mut self.queue) {
            let sent = match queued {
                Queued::Event { name, payload } => session
                    .send_value(&json!({"kind": "event", "name": name, "payload": payload}))
                    .await
                    .map(drop),
                Queued::Request {
                    method,
                    params,
                    kind,
                    limit,
                } => {
                    let id = session.next_request_id();
                    let sent = session
                        .send_value(&json!({"kind": "request", "id": id, "method": method, "params": params}))
                        .await;
                    match sent {
                        Ok(()) => {
                            pending.insert(id, (kind, Instant::now() + limit));
                            Ok(())
                        }
                        Err(None) => {
                            let mut ignored = Outbound::default();
                            settle_unsent(kind, mux.as_deref_mut(), &mut ignored);
                            Ok(())
                        }
                        Err(Some(end)) => {
                            let mut ignored = Outbound::default();
                            settle_unsent(kind, mux.as_deref_mut(), &mut ignored);
                            Err(Some(end))
                        }
                    }
                }
            };
            if let Err(Some(_)) = sent {
                return Err(Outcome::Lost { connected: true });
            }
        }
        Ok(())
    }
}

fn settle_unsent(kind: Pending, mux: Option<&mut Mux>, out: &mut Outbound) {
    match kind {
        Pending::Call(reply) => {
            let _ = reply.send(Err(rpc::unwritten()));
        }
        Pending::Open(id) => {
            if let Some(mux) = mux {
                for message in mux.opened(id, Err(())) {
                    out.push(message);
                }
            }
        }
        Pending::Hello | Pending::Quiet => {}
    }
}

fn settle(
    kind: Pending,
    result: cc_protocol::Result<Value>,
    mux: Option<&mut Mux>,
    out: &mut Outbound,
    notify: &LiveShareNotify,
) {
    match kind {
        Pending::Hello => {
            if let Ok(value) = result
                && let Some(hello) = Hello::parse(v8::plain(&value))
            {
                notify(LiveShareSignal::Hello(hello));
            }
        }
        Pending::Quiet => {}
        Pending::Open(id) => {
            if let Some(mux) = mux {
                let answer = result.as_ref().map(v8::plain).map_err(drop);
                for message in mux.opened(id, answer) {
                    out.push(message);
                }
            }
        }
        Pending::Call(reply) => {
            let _ = reply.send(result.map(|value| v8::plain(&value).clone()));
        }
    }
}

async fn request(
    session: &mut Session,
    emitted: &mut mpsc::UnboundedReceiver<Value>,
    method: &str,
    params: Value,
) -> cc_protocol::Result<Value> {
    let id = session.next_request_id();
    session
        .send_value(&json!({"kind": "request", "id": id, "method": method, "params": params}))
        .await
        .map_err(|_| rpc::send_failed())?;
    let deadline = Instant::now() + REQUEST_LIMIT;
    loop {
        let wire: Wire = tokio::select! {
            wire = session.wait() => wire,
            _ = sleep_until(deadline) => return Err(rpc::timed_out()),
        };
        match session.step(wire).await {
            Received::Response { id: reply, result } if reply == id => return result,
            Received::Ended(end) => return Err(rpc::ended(end.code)),
            _ => {}
        }
        while emitted.try_recv().is_ok() {}
    }
}
