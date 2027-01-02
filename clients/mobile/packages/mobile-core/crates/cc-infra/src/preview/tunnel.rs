use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};
use tokio::sync::{mpsc, oneshot};

pub(crate) const WINDOW: u64 = 256 * 1024;
pub(crate) const SESSION_WINDOW: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_CHUNK: usize = 32 * 1024;
pub(crate) const MAX_STREAMS: usize = 32;

pub(crate) const OPEN: &str = "tunnel.open";
pub(crate) const DATA: &str = "tunnel.data";
pub(crate) const CREDIT: &str = "tunnel.credit";
pub(crate) const END: &str = "tunnel.end";
pub(crate) const RESET: &str = "tunnel.reset";

#[derive(Debug)]
pub(crate) enum StreamEvent {
    Data(Vec<u8>),
    End,
    Reset,
}

#[derive(Debug)]
pub(crate) enum StreamCommand {
    Write {
        bytes: Vec<u8>,
        sent: oneshot::Sender<()>,
    },
    End,
    Consumed(u64),
    Drop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct StreamKey {
    pub(crate) session: u64,
    pub(crate) id: u32,
}

pub(crate) struct Stream {
    key: StreamKey,
    events: mpsc::UnboundedReceiver<StreamEvent>,
    commands: mpsc::UnboundedSender<(StreamKey, StreamCommand)>,
}

struct Guard {
    key: StreamKey,
    commands: mpsc::UnboundedSender<(StreamKey, StreamCommand)>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.commands.send((self.key, StreamCommand::Drop));
    }
}

pub(crate) struct StreamReader {
    events: mpsc::UnboundedReceiver<StreamEvent>,
    guard: Arc<Guard>,
}

pub(crate) struct StreamWriter {
    guard: Arc<Guard>,
}

impl Stream {
    pub(crate) fn split(self) -> (StreamReader, StreamWriter) {
        let guard = Arc::new(Guard {
            key: self.key,
            commands: self.commands,
        });
        (
            StreamReader {
                events: self.events,
                guard: guard.clone(),
            },
            StreamWriter { guard },
        )
    }
}

impl StreamReader {
    pub(crate) async fn next(&mut self) -> StreamEvent {
        self.events.recv().await.unwrap_or(StreamEvent::Reset)
    }
    pub(crate) fn consumed(&self, bytes: usize) {
        let _ = self
            .guard
            .commands
            .send((self.guard.key, StreamCommand::Consumed(bytes as u64)));
    }
}

impl StreamWriter {
    pub(crate) async fn write(&self, bytes: Vec<u8>) -> bool {
        let (sent, done) = oneshot::channel();
        self.guard
            .commands
            .send((self.guard.key, StreamCommand::Write { bytes, sent }))
            .is_ok()
            && done.await.is_ok()
    }
    pub(crate) fn end(&self) {
        let _ = self
            .guard
            .commands
            .send((self.guard.key, StreamCommand::End));
    }
}

struct Chunk {
    bytes: Vec<u8>,
    offset: usize,
    sent: Option<oneshot::Sender<()>>,
}

struct State {
    events: mpsc::UnboundedSender<StreamEvent>,
    open: bool,
    queue: VecDeque<Chunk>,
    end_queued: bool,
    local_ended: bool,
    remote_ended: bool,
    outstanding: u64,
    uncredited: u64,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outgoing {
    Event { name: &'static str, payload: Value },
    Open { id: u32, params: Value },
}

pub(crate) type OpenFailure = &'static str;

pub(crate) struct Mux {
    session: u64,
    streams: HashMap<u32, State>,
    opening: HashMap<u32, (Stream, oneshot::Sender<Result<Stream, OpenFailure>>)>,
    ready: VecDeque<u32>,
    next_id: u32,
    in_flight: u64,
    received: u64,
    commands: mpsc::UnboundedSender<(StreamKey, StreamCommand)>,
}

fn failure_code(code: &str) -> OpenFailure {
    match code {
        "refused" => "refused",
        "unreachable" => "unreachable",
        "policy" => "policy",
        "limit" => "limit",
        _ => "unavailable",
    }
}

impl Mux {
    pub(crate) fn new(
        session: u64,
        commands: mpsc::UnboundedSender<(StreamKey, StreamCommand)>,
    ) -> Self {
        Self {
            session,
            streams: HashMap::new(),
            opening: HashMap::new(),
            ready: VecDeque::new(),
            next_id: 1,
            in_flight: 0,
            received: 0,
            commands,
        }
    }

    pub(crate) fn open(
        &mut self,
        host: &str,
        port: u16,
        reply: oneshot::Sender<Result<Stream, OpenFailure>>,
    ) -> Option<Outgoing> {
        if self.streams.len() >= MAX_STREAMS || self.next_id == u32::MAX {
            let _ = reply.send(Err("limit"));
            return None;
        }
        let id = self.next_id;
        self.next_id += 1;
        let (events, rx) = mpsc::unbounded_channel();
        self.streams.insert(
            id,
            State {
                events,
                open: false,
                queue: VecDeque::new(),
                end_queued: false,
                local_ended: false,
                remote_ended: false,
                outstanding: 0,
                uncredited: 0,
            },
        );
        let stream = Stream {
            key: StreamKey {
                session: self.session,
                id,
            },
            events: rx,
            commands: self.commands.clone(),
        };
        self.opening.insert(id, (stream, reply));
        Some(Outgoing::Open {
            id,
            params: json!({"streamId": id, "host": host, "port": port, "class": "loopback"}),
        })
    }

    pub(crate) fn opened(&mut self, id: u32, answer: Result<&Value, ()>) -> Vec<Outgoing> {
        let Some((stream, reply)) = self.opening.remove(&id) else {
            return Vec::new();
        };
        let ok = match answer {
            Ok(value) if value["ok"] == true => Ok(()),
            Ok(value) => Err(failure_code(value["code"].as_str().unwrap_or(""))),
            Err(()) => Err("unavailable"),
        };
        match ok {
            Ok(()) => {
                if let Some(state) = self.streams.get_mut(&id) {
                    state.open = true;
                }
                if reply.send(Ok(stream)).is_err() {
                    self.forget(id);
                    return vec![reset_event(id, "cancelled")];
                }
                self.mark_ready(id);
                Vec::new()
            }
            Err(code) => {
                let mut out = Vec::new();
                if answer.is_err() && self.streams.contains_key(&id) {
                    out.push(reset_event(id, "cancelled"));
                }
                self.forget(id);
                drop(stream);
                let _ = reply.send(Err(code));
                out
            }
        }
    }

    fn mark_ready(&mut self, id: u32) {
        if let Some(state) = self.streams.get(&id)
            && state.open
            && (!state.queue.is_empty() || state.end_queued)
            && !self.ready.contains(&id)
        {
            self.ready.push_back(id);
        }
    }

    fn forget(&mut self, id: u32) {
        if let Some(state) = self.streams.remove(&id) {
            self.in_flight -= state.outstanding;
            self.received -= state.uncredited;
            let _ = state.events.send(StreamEvent::Reset);
        }
        self.ready.retain(|r| *r != id);
        let waiting: Vec<u32> = self.streams.keys().copied().collect();
        for id in waiting {
            self.mark_ready(id);
        }
    }

    fn complete_if_done(&mut self, id: u32) {
        let done = self.streams.get(&id).is_some_and(|s| {
            s.local_ended
                && s.remote_ended
                && s.queue.is_empty()
                && s.outstanding == 0
                && s.uncredited == 0
        });
        if done && let Some(state) = self.streams.remove(&id) {
            drop(state);
            self.ready.retain(|r| *r != id);
        }
    }

    pub(crate) fn command(&mut self, key: StreamKey, command: StreamCommand) -> Vec<Outgoing> {
        if key.session != self.session {
            return Vec::new();
        }
        let id = key.id;
        let Some(state) = self.streams.get_mut(&id) else {
            return Vec::new();
        };
        match command {
            StreamCommand::Write { bytes, sent } => {
                if state.end_queued || bytes.is_empty() {
                    let _ = sent.send(());
                    return Vec::new();
                }
                state.queue.push_back(Chunk {
                    bytes,
                    offset: 0,
                    sent: Some(sent),
                });
                self.mark_ready(id);
                Vec::new()
            }
            StreamCommand::End => {
                state.end_queued = true;
                self.mark_ready(id);
                Vec::new()
            }
            StreamCommand::Consumed(bytes) => {
                let credit = bytes.min(state.uncredited);
                if credit == 0 {
                    return Vec::new();
                }
                state.uncredited -= credit;
                self.received -= credit;
                let out = vec![Outgoing::Event {
                    name: CREDIT,
                    payload: json!({"streamId": id, "bytes": credit}),
                }];
                self.complete_if_done(id);
                out
            }
            StreamCommand::Drop => {
                let done = state.local_ended
                    && state.remote_ended
                    && state.queue.is_empty()
                    && state.outstanding == 0;
                self.forget(id);
                if done {
                    Vec::new()
                } else {
                    vec![reset_event(id, "cancelled")]
                }
            }
        }
    }

    pub(crate) fn pump(&mut self) -> Vec<Outgoing> {
        let mut out = Vec::new();
        let mut rounds = self.ready.len();
        while rounds > 0
            && let Some(id) = self.ready.pop_front()
        {
            rounds -= 1;
            let Some(state) = self.streams.get_mut(&id) else {
                continue;
            };
            if !state.open {
                continue;
            }
            if let Some(head) = state.queue.front_mut() {
                let room = (WINDOW - state.outstanding).min(SESSION_WINDOW - self.in_flight);
                if room == 0 {
                    continue;
                }
                let size = (head.bytes.len() - head.offset)
                    .min(MAX_CHUNK)
                    .min(usize::try_from(room).unwrap_or(MAX_CHUNK));
                let bytes = &head.bytes[head.offset..head.offset + size];
                out.push(Outgoing::Event {
                    name: DATA,
                    payload: json!({"streamId": id, "bytes": {"$bytes": STANDARD.encode(bytes)}}),
                });
                head.offset += size;
                state.outstanding += size as u64;
                self.in_flight += size as u64;
                if head.offset == head.bytes.len()
                    && let Some(mut chunk) = state.queue.pop_front()
                    && let Some(sent) = chunk.sent.take()
                {
                    let _ = sent.send(());
                }
            } else if state.end_queued && !state.local_ended {
                state.local_ended = true;
                out.push(Outgoing::Event {
                    name: END,
                    payload: json!({"streamId": id}),
                });
                self.complete_if_done(id);
                continue;
            }
            if self
                .streams
                .get(&id)
                .is_some_and(|s| !s.queue.is_empty() || (s.end_queued && !s.local_ended))
            {
                self.ready.push_back(id);
                rounds += 1;
            }
        }
        out
    }

    pub(crate) fn event(&mut self, name: &str, payload: &Value) -> Option<Vec<Outgoing>> {
        let id = payload["streamId"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok());
        match name {
            DATA => Some(self.receive_data(id, payload)),
            CREDIT => Some(self.receive_credit(id, payload)),
            END => Some(self.receive_end(id)),
            RESET => {
                if let Some(id) = id {
                    self.forget(id);
                }
                Some(Vec::new())
            }
            _ => None,
        }
    }

    fn reset(&mut self, id: u32, code: &'static str) -> Vec<Outgoing> {
        if !self.streams.contains_key(&id) {
            return Vec::new();
        }
        self.forget(id);
        vec![reset_event(id, code)]
    }

    fn receive_data(&mut self, id: Option<u32>, payload: &Value) -> Vec<Outgoing> {
        let Some(id) = id else {
            return Vec::new();
        };
        let bytes = payload["bytes"]["$bytes"]
            .as_str()
            .and_then(|b| STANDARD.decode(b).ok())
            .filter(|b| !b.is_empty() && b.len() <= MAX_CHUNK);
        let Some(bytes) = bytes else {
            return self.reset(id, "protocol");
        };
        let Some(state) = self.streams.get_mut(&id) else {
            return Vec::new();
        };
        if state.remote_ended {
            return self.reset(id, "protocol");
        }
        let size = bytes.len() as u64;
        if state.uncredited + size > WINDOW || self.received + size > SESSION_WINDOW {
            return self.reset(id, "flow_control");
        }
        state.uncredited += size;
        self.received += size;
        let _ = state.events.send(StreamEvent::Data(bytes));
        Vec::new()
    }

    fn receive_credit(&mut self, id: Option<u32>, payload: &Value) -> Vec<Outgoing> {
        let (Some(id), Some(bytes)) = (id, payload["bytes"].as_u64()) else {
            return id.map(|id| self.reset(id, "protocol")).unwrap_or_default();
        };
        let Some(state) = self.streams.get_mut(&id) else {
            return Vec::new();
        };
        if !state.open || bytes > state.outstanding {
            return self.reset(id, "protocol");
        }
        state.outstanding -= bytes;
        self.in_flight -= bytes;
        let ids: Vec<u32> = self.streams.keys().copied().collect();
        for other in ids {
            self.mark_ready(other);
        }
        self.complete_if_done(id);
        Vec::new()
    }

    fn receive_end(&mut self, id: Option<u32>) -> Vec<Outgoing> {
        let Some(id) = id else {
            return Vec::new();
        };
        let Some(state) = self.streams.get_mut(&id) else {
            return Vec::new();
        };
        if state.remote_ended {
            return self.reset(id, "protocol");
        }
        state.remote_ended = true;
        let _ = state.events.send(StreamEvent::End);
        self.complete_if_done(id);
        Vec::new()
    }

    pub(crate) fn close(&mut self) {
        for (_, (stream, reply)) in self.opening.drain() {
            drop(stream);
            let _ = reply.send(Err("unavailable"));
        }
        for (_, state) in self.streams.drain() {
            let _ = state.events.send(StreamEvent::Reset);
        }
        self.ready.clear();
        self.in_flight = 0;
        self.received = 0;
    }
}

fn reset_event(id: u32, code: &'static str) -> Outgoing {
    Outgoing::Event {
        name: RESET,
        payload: json!({"streamId": id, "code": code}),
    }
}

impl Drop for Mux {
    fn drop(&mut self) {
        self.close();
    }
}
