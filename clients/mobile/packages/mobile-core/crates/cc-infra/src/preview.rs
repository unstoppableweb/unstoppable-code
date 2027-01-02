mod destination;
mod proxy;
pub(crate) mod tunnel;

use self::{
    proxy::{OpenRequest, PROXY_USER, Proxy},
    tunnel::{Mux, Outgoing, StreamCommand, StreamKey},
};
use cc_app::ports::{LiveShareProxy, PreviewView};
use cc_protocol::{Result, RpcFailure, v8};
use serde_json::Value;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::Instant,
};

const OPEN_LIMIT: Duration = Duration::from_secs(30);

pub(crate) enum Step {
    Open(OpenRequest),
    Stream(StreamKey, StreamCommand),
    Close(u64),
}

struct Open {
    proxy: Proxy,
    ended: watch::Sender<bool>,
}

pub(crate) struct Tunnels {
    mux: Mux,
    streams: mpsc::UnboundedReceiver<(StreamKey, StreamCommand)>,
    opens_tx: mpsc::UnboundedSender<OpenRequest>,
    opens: mpsc::UnboundedReceiver<OpenRequest>,
    closes_tx: mpsc::UnboundedSender<u64>,
    closes: mpsc::UnboundedReceiver<u64>,
    previews: HashMap<u64, Open>,
    next_preview: u64,
    opening: HashMap<u64, (u32, Instant)>,
    out: Vec<Outgoing>,
}

impl Tunnels {
    pub(crate) fn new() -> Self {
        let (stream_tx, streams) = mpsc::unbounded_channel();
        let (opens_tx, opens) = mpsc::unbounded_channel();
        let (closes_tx, closes) = mpsc::unbounded_channel();
        Self {
            mux: Mux::new(1, stream_tx),
            streams,
            opens_tx,
            opens,
            closes_tx,
            closes,
            previews: HashMap::new(),
            next_preview: 1,
            opening: HashMap::new(),
            out: Vec::new(),
        }
    }

    pub(crate) async fn next(&mut self) -> Step {
        tokio::select! {
            Some(open) = self.opens.recv() => Step::Open(open),
            Some((key, command)) = self.streams.recv() => Step::Stream(key, command),
            Some(id) = self.closes.recv() => Step::Close(id),
            else => std::future::pending().await,
        }
    }

    pub(crate) fn apply(&mut self, step: Step) {
        match step {
            Step::Open(open) => {
                if self.previews.is_empty() {
                    let _ = open.reply.send(Err("unavailable"));
                } else if let Some(message) = self.mux.open(&open.host, open.port, open.reply) {
                    self.out.push(message);
                }
            }
            Step::Stream(key, command) => {
                let replies = self.mux.command(key, command);
                self.out.extend(replies);
            }
            Step::Close(id) => {
                if let Some(open) = self.previews.remove(&id) {
                    open.ended.send_replace(true);
                }
            }
        }
    }

    pub(crate) async fn preview(&mut self) -> Result<Arc<dyn PreviewView>> {
        let proxy = Proxy::start(self.opens_tx.clone())
            .await
            .map_err(|_| RpcFailure::local("proxy_failed", "The preview could not start."))?;
        let id = self.next_preview;
        self.next_preview += 1;
        let (ended, ended_rx) = watch::channel(false);
        let view = Arc::new(Preview {
            proxy: LiveShareProxy {
                port: proxy.port(),
                username: PROXY_USER.into(),
                password: proxy.password().into(),
                realm: proxy.realm().into(),
            },
            id,
            closes: self.closes_tx.clone(),
            ended: ended_rx,
        });
        self.previews.insert(id, Open { proxy, ended });
        Ok(view)
    }

    pub(crate) fn event(&mut self, name: &str, payload: &Value) {
        if let Some(replies) = self.mux.event(name, payload) {
            self.out.extend(replies);
        }
    }

    pub(crate) fn answered(&mut self, id: u64, result: &Result<Value>) -> bool {
        let Some((stream, _)) = self.opening.remove(&id) else {
            return false;
        };
        let answer = result.as_ref().map(v8::plain).map_err(drop);
        let replies = self.mux.opened(stream, answer);
        self.out.extend(replies);
        true
    }

    pub(crate) fn sent_open(&mut self, id: u64, stream: u32) {
        self.opening
            .insert(id, (stream, Instant::now() + OPEN_LIMIT));
    }

    pub(crate) fn unsent_open(&mut self, stream: u32) {
        let replies = self.mux.opened(stream, Err(()));
        self.out.extend(replies);
    }

    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.opening.values().map(|(_, at)| *at).min()
    }

    pub(crate) fn expire(&mut self, now: Instant) {
        let expired: Vec<u64> = self
            .opening
            .iter()
            .filter(|(_, (_, at))| *at <= now)
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            if let Some((stream, _)) = self.opening.remove(&id) {
                let replies = self.mux.opened(stream, Err(()));
                self.out.extend(replies);
            }
        }
    }

    pub(crate) fn outgoing(&mut self) -> Vec<Outgoing> {
        let mut out = std::mem::take(&mut self.out);
        out.extend(self.mux.pump());
        out
    }

    pub(crate) fn close(&mut self) {
        self.mux.close();
        self.opening.clear();
        for (_, open) in self.previews.drain() {
            open.ended.send_replace(true);
            drop(open.proxy);
        }
    }
}

impl Drop for Tunnels {
    fn drop(&mut self) {
        self.close();
    }
}

pub(crate) const OPEN: &str = tunnel::OPEN;

struct Preview {
    proxy: LiveShareProxy,
    id: u64,
    closes: mpsc::UnboundedSender<u64>,
    ended: watch::Receiver<bool>,
}

impl PreviewView for Preview {
    fn proxy(&self) -> LiveShareProxy {
        self.proxy.clone()
    }
    fn ended(&self) -> watch::Receiver<bool> {
        self.ended.clone()
    }
    fn close(&self) {
        let _ = self.closes.send(self.id);
    }
}

impl Drop for Preview {
    fn drop(&mut self) {
        let _ = self.closes.send(self.id);
    }
}
