//! Golden: Computer Connect core lifecycle (Rust), a replaced relay
//! connection.
//!
//! The production relay connector against a local relay that registers
//! each connection and ends it as the test scripts:
//!
//! - Replaced by another connection of this device (the `replaced` error
//!   then close 4409, or 4409 alone), while connected or while
//!   registering, the connector refuses every later open with
//!   `relay_replaced` and opens no socket for it, so the two connections
//!   don't take the relay from each other in turn.
//! - Once rearmed (a step the person took), it opens again.
//! - A normal close still reconnects, and an older socket that this
//!   connector's own newer socket replaced does not stop it.
use cc_app::ports::{Notice, Notify, RelayConnector};
use cc_protocol::secure;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server::{Callback, ErrorResponse, Request, Response},
    protocol::{CloseFrame, frame::coding::CloseCode},
};

const WAIT: Duration = Duration::from_secs(5);
const SEED: [u8; 32] = [7; 32];

/// Accepts the relay v2 subprotocol, as the relay does.
struct RelayProtocol;
impl Callback for RelayProtocol {
    fn on_request(self, _: &Request, mut response: Response) -> Result<Response, ErrorResponse> {
        response.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            "canopy-device-relay.v2".parse().expect("header"),
        );
        Ok(response)
    }
}

/// How the relay ends a connection.
#[derive(Clone, Copy)]
enum End {
    /// As the relay replaces one: the `replaced` error, then close 4409.
    Replaced,
    /// Close 4409 alone.
    Close4409,
    /// A normal close (1000).
    Normal,
}

/// The local relay: connections numbered from 1, each registered and then
/// ended when the test says, except those it replaces while registering.
struct LocalRelay {
    token: Value,
    accepted: Arc<AtomicUsize>,
    registered: Arc<Mutex<Vec<mpsc::UnboundedSender<End>>>>,
}

impl LocalRelay {
    /// `while_registering(n)`: how connection `n` ends before its `ready`,
    /// or `None` to register it.
    async fn start(while_registering: fn(usize) -> Option<End>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let registered = Arc::new(Mutex::new(Vec::new()));
        let (count, ends) = (accepted.clone(), registered.clone());
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let n = count.fetch_add(1, Ordering::SeqCst) + 1;
                let ends = ends.clone();
                tokio::spawn(async move {
                    let mut socket = tokio_tungstenite::accept_hdr_async(stream, RelayProtocol)
                        .await
                        .expect("websocket");
                    let Some(Ok(Message::Text(hello))) = socket.next().await else {
                        return;
                    };
                    let hello: Value = serde_json::from_str(hello.as_str()).expect("hello");
                    let end = match while_registering(n) {
                        Some(end) => end,
                        None => {
                            let (tx, mut rx) = mpsc::unbounded_channel();
                            // Listed before `ready`: an open that returned
                            // can always be ended.
                            ends.lock().expect("ends").push(tx);
                            let ready = json!({"type": "ready",
                                "deviceId": hello["device"]["deviceId"],
                                "peers": [], "features": ["device-kind"]});
                            let _ = socket.send(Message::Text(ready.to_string().into())).await;
                            let Some(end) = rx.recv().await else {
                                return;
                            };
                            end
                        }
                    };
                    let close = |code: u16| {
                        Message::Close(Some(CloseFrame {
                            code: CloseCode::from(code),
                            reason: "".into(),
                        }))
                    };
                    match end {
                        End::Replaced => {
                            let error = json!({"type": "error", "code": "replaced",
                                "message": "Another connection for this device replaced this one."});
                            let _ = socket.send(Message::Text(error.to_string().into())).await;
                            let _ = socket.send(close(4409)).await;
                        }
                        End::Close4409 => {
                            let _ = socket.send(close(4409)).await;
                        }
                        End::Normal => {
                            let _ = socket.send(close(1000)).await;
                        }
                    }
                    while let Some(Ok(_)) = socket.next().await {}
                });
            }
        });
        Self {
            token: json!({"relayUrl": format!("ws://127.0.0.1:{port}"), "token": "relay-token"}),
            accepted,
            registered,
        }
    }
    /// Ends the `n`th registered connection (from 1).
    fn end(&self, n: usize, end: End) {
        let ends = self.registered.lock().expect("ends");
        ends[n - 1].send(end).expect("connection open");
    }
    fn connections(&self) -> usize {
        self.accepted.load(Ordering::SeqCst)
    }
}

fn registered(_: usize) -> Option<End> {
    None
}

/// The production connector over a store that is removed again once the
/// store is open (the connector reads nothing from it afterwards).
fn connector(name: &str) -> Arc<dyn RelayConnector> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir =
        std::env::temp_dir().join(format!("cc-replaced-{name}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let relays = cc_infra::open(
        "https://app.canopy.invalid",
        dir.join("core.sqlite").to_str().expect("path"),
        &secure::encode(&[0x11; 32]),
        None,
        None,
    )
    .expect("connectors")
    .relays;
    let _ = std::fs::remove_dir_all(&dir);
    relays
}

/// A notify that reports the socket's `Closed` reason.
fn closed() -> (Notify, mpsc::UnboundedReceiver<String>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let notify: Notify = Arc::new(move |notice| {
        if let Notice::Closed { reason, .. } = notice {
            let _ = tx.send(reason);
        }
    });
    (notify, rx)
}

fn quiet() -> Notify {
    Arc::new(|_| {})
}

async fn open(relays: &Arc<dyn RelayConnector>, relay: &LocalRelay) -> Result<(), String> {
    relays
        .open(&relay.token, SEED, "Golden Phone", "linux", quiet())
        .await
        .map(|_| ())
        .map_err(|e| e.code)
}

/// Connects, has the relay end the socket with `end`, and waits for it.
async fn connected_then(end: End, name: &str) -> (Arc<dyn RelayConnector>, LocalRelay) {
    let relay = LocalRelay::start(registered).await;
    let relays = connector(name);
    let (notify, mut closed) = closed();
    let socket = relays
        .open(&relay.token, SEED, "Golden Phone", "linux", notify)
        .await
        .expect("relay opens");
    assert!(socket.announce(), "announced");
    relay.end(1, end);
    timeout(WAIT, closed.recv())
        .await
        .expect("closed in time")
        .expect("Closed notice");
    (relays, relay)
}

#[tokio::test]
async fn replaced_while_connected_is_terminal_until_rearmed() {
    for (end, name) in [(End::Replaced, "error"), (End::Close4409, "close")] {
        let (relays, relay) = connected_then(end, name).await;
        // The check made before a relay token is fetched.
        assert_eq!(
            relays.usable().err().map(|e| e.code),
            Some("relay_replaced".into())
        );
        assert_eq!(open(&relays, &relay).await, Err("relay_replaced".into()));
        assert_eq!(relay.connections(), 1, "no second socket was opened");

        relays.rearm();
        assert!(relays.usable().is_ok());
        assert_eq!(open(&relays, &relay).await, Ok(()));
        assert_eq!(relay.connections(), 2);
    }
}

#[tokio::test]
async fn replaced_while_registering_is_terminal() {
    fn replaced(n: usize) -> Option<End> {
        (n == 1).then_some(End::Replaced)
    }
    fn close_4409(n: usize) -> Option<End> {
        (n == 1).then_some(End::Close4409)
    }
    for (plan, name) in [
        (replaced as fn(usize) -> Option<End>, "registering-error"),
        (close_4409, "registering-close"),
    ] {
        let relay = LocalRelay::start(plan).await;
        let relays = connector(name);
        assert_eq!(open(&relays, &relay).await, Err("relay_replaced".into()));
        assert_eq!(open(&relays, &relay).await, Err("relay_replaced".into()));
        assert_eq!(relay.connections(), 1);
    }
}

#[tokio::test]
async fn a_normal_close_still_reconnects() {
    let (relays, relay) = connected_then(End::Normal, "normal").await;
    assert!(relays.usable().is_ok());
    assert_eq!(open(&relays, &relay).await, Ok(()));
    assert_eq!(relay.connections(), 2);
}

#[tokio::test]
async fn an_older_socket_this_connector_replaced_does_not_stop_it() {
    let relay = LocalRelay::start(registered).await;
    let relays = connector("own");
    let (notify, mut closed) = closed();
    let old = relays
        .open(&relay.token, SEED, "Golden Phone", "linux", notify)
        .await
        .expect("old");
    assert!(old.announce());
    let _new = relays
        .open(&relay.token, SEED, "Golden Phone", "linux", quiet())
        .await
        .expect("new");
    // The relay replaces the older socket with this connector's newer one.
    relay.end(1, End::Replaced);
    timeout(WAIT, closed.recv())
        .await
        .expect("closed in time")
        .expect("Closed notice");
    assert!(relays.usable().is_ok());
    assert_eq!(open(&relays, &relay).await, Ok(()));
    assert_eq!(relay.connections(), 3);
}
