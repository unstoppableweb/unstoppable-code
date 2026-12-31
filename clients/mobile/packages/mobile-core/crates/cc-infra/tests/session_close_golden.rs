use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use cc_app::ports::{Command, Notify, PeerSession, RelayPort, Responder};
use cc_protocol::{
    FailureKind, RpcFailure,
    rpc::{ENDED, envelope},
    secure,
    v8::{self, Assembler},
};
use ed25519_dalek::{Signer, SigningKey};
use flate2::{Compression, write::DeflateEncoder};
use futures_util::{SinkExt, StreamExt};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Write, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, timeout},
};
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server::{Callback, ErrorResponse, Request, Response},
};
use x25519_dalek::{PublicKey, StaticSecret};

const PROTOCOL: &str = "canopy-remote-control/1";
const PHONE_SEED: [u8; 32] = [7; 32];
const DESKTOP_SEED: [u8; 32] = [9; 32];
const IN_FLIGHT: usize = 8;
const WAIT: Duration = Duration::from_secs(10);
const LIMIT: Duration = Duration::from_millis(300);
const NO_ANSWER: &str = "The desktop peer did not answer. Reconnect to try again.";

fn b64<const N: usize>(value: &Value) -> [u8; N] {
    secure::decode(value.as_str().expect("base64url")).expect("base64url")
}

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

enum Event {
    Phone(Message),
    Answer(Value),
    Ended,
}

async fn desktop(
    listener: TcpListener,
    desktop_key: String,
    seen: mpsc::UnboundedSender<Value>,
    mut answers: mpsc::UnboundedReceiver<Value>,
) {
    let (stream, _) = listener.accept().await.expect("accept");
    let mut socket = tokio_tungstenite::accept_hdr_async(stream, RelayProtocol)
        .await
        .expect("websocket");
    let Some(Ok(Message::Text(hello))) = socket.next().await else {
        panic!("relay hello");
    };
    let hello: Value = serde_json::from_str(hello.as_str()).expect("hello");
    let _ = seen.send(json!({"relayHello": hello}));
    let desktop_id = secure::device_id(&desktop_key).expect("device id");
    let peer = json!({"deviceId": desktop_id, "publicKey": desktop_key, "name": "Fixture Mac",
        "platform": "darwin", "acceptsRemoteControl": true, "kind": "desktop"});
    let ready = json!({"type": "ready", "deviceId": hello["device"]["deviceId"],
        "peers": [peer], "features": ["device-kind"]});
    socket
        .send(Message::Text(ready.to_string().into()))
        .await
        .expect("ready");

    let identity = SigningKey::from_bytes(&DESKTOP_SEED);
    let ephemeral = StaticSecret::from([5; 32]);
    let responder_ephemeral = PublicKey::from(&ephemeral).to_bytes();
    let responder_nonce = [6u8; 32];
    let mut hello1 = Value::Null;
    let mut receive: Option<(Aes256Gcm, u64)> = None;
    let mut send: Option<(Aes256Gcm, u64, [u8; 16])> = None;
    let mut assembler = Assembler::default();
    loop {
        let event = tokio::select! {
            message = socket.next() => match message {
                Some(Ok(message)) => Event::Phone(message),
                _ => Event::Ended,
            },
            Some(answer) = answers.recv(), if send.is_some() => Event::Answer(answer),
        };
        let message = match event {
            Event::Ended => break,
            Event::Phone(message) => message,
            Event::Answer(answer) => {
                let (key, counter, session) = send.as_mut().expect("secure channel");
                let aad = [&[32u8][..], session.as_slice()].concat();
                let fragments: Vec<Vec<u8>> = match answer.get("$fragments") {
                    Some(raw) => serde_json::from_value(raw.clone()).expect("fragments"),
                    None => v8::encode(&answer).expect("answer encodes"),
                };
                for fragment in fragments {
                    let mut nonce = [0u8; 12];
                    nonce[4..].copy_from_slice(&counter.to_be_bytes());
                    let sealed = key
                        .encrypt(
                            Nonce::from_slice(&nonce),
                            Payload {
                                msg: &fragment,
                                aad: &aad,
                            },
                        )
                        .expect("seals");
                    let body = [counter.to_be_bytes().as_slice(), &sealed].concat();
                    *counter += 1;
                    let frame = envelope(&desktop_id, session, 32, &body).expect("frame");
                    socket
                        .send(Message::Binary(frame.into()))
                        .await
                        .expect("answer sent");
                }
                continue;
            }
        };
        let Message::Binary(frame) = message else {
            continue;
        };
        let session: [u8; 16] = frame[25..41].try_into().expect("session");
        let reply = |kind: u8, body: Value| {
            Message::Binary(
                envelope(&desktop_id, &session, kind, body.to_string().as_bytes())
                    .expect("frame")
                    .into(),
            )
        };
        match frame[24] {
            16 => {
                hello1 = serde_json::from_slice(&frame[41..]).expect("hello1");
                let hello2 = json!({"responderKey": desktop_key,
                    "ephemeral": secure::encode(&responder_ephemeral),
                    "nonce": secure::encode(&responder_nonce)});
                socket.send(reply(17, hello2)).await.expect("hello2");
            }
            18 => {
                let hello3: Value = serde_json::from_slice(&frame[41..]).expect("hello3");
                let initiator_ephemeral = b64::<32>(&hello3["ephemeral"]);
                let mut transcript = Vec::new();
                for part in [
                    PROTOCOL.as_bytes(),
                    hello1["purpose"].as_str().expect("purpose").as_bytes(),
                    &session,
                    &b64::<32>(&hello1["initiatorKey"]),
                    &identity.verifying_key().to_bytes(),
                    &b64::<32>(&hello1["commitment"]),
                    &initiator_ephemeral,
                    &b64::<32>(&hello3["nonce"]),
                    &responder_ephemeral,
                    &responder_nonce,
                ] {
                    transcript.extend((part.len() as u32).to_be_bytes());
                    transcript.extend(part);
                }
                let hash: [u8; 32] = Sha256::digest(transcript).into();
                let signature = identity.sign(&[b"responder".as_slice(), &hash].concat());
                let shared = ephemeral.diffie_hellman(&PublicKey::from(initiator_ephemeral));
                let mut traffic = [0; 64];
                Hkdf::<Sha256>::new(Some(&hash), shared.as_bytes())
                    .expand(format!("{PROTOCOL} traffic").as_bytes(), &mut traffic)
                    .expect("traffic keys");
                receive = Some((Aes256Gcm::new_from_slice(&traffic[..32]).expect("key"), 0));
                send = Some((
                    Aes256Gcm::new_from_slice(&traffic[32..]).expect("key"),
                    0,
                    session,
                ));
                let hello4 = json!({"signature": secure::encode(&signature.to_bytes())});
                socket.send(reply(19, hello4)).await.expect("hello4");
            }
            32 => {
                let (key, counter) = receive.as_mut().expect("secure channel");
                let mut nonce = [0u8; 12];
                nonce[4..].copy_from_slice(&counter.to_be_bytes());
                assert_eq!(frame[41..49], counter.to_be_bytes(), "phone counter");
                *counter += 1;
                let aad = [&[32u8][..], &session].concat();
                let clear = key
                    .decrypt(
                        Nonce::from_slice(&nonce),
                        Payload {
                            msg: &frame[49..],
                            aad: &aad,
                        },
                    )
                    .expect("phone frame opens");
                if let Some(value) = assembler.push(&clear).expect("phone message reads") {
                    let _ = seen.send(value);
                }
            }
            kind => panic!("unexpected frame kind {kind}"),
        }
    }
}

fn too_large_answer(id: u64) -> Value {
    let message = v8::encode(&json!({"kind": "response", "id": id, "ok": true, "value": 1}))
        .expect("encodes")
        .remove(0);
    let mut deflate = DeflateEncoder::new(Vec::new(), Compression::fast());
    deflate.write_all(&message[1..]).expect("deflate");
    deflate
        .write_all(&vec![0; 13 * 1024 * 1024])
        .expect("deflate");
    let fragment = [&[3u8][..], &deflate.finish().expect("deflate")].concat();
    json!({"$fragments": [fragment]})
}

fn unreadable_answer(id: u64) -> Value {
    let id = u8::try_from(id).expect("one-byte id");
    let mut fragment = vec![1, 0xff, 0x0f, b'o'];
    for (key, value) in [("kind", &b"\"\x08response"[..]), ("id", &[b'U', id][..])] {
        fragment.extend([b'"', key.len() as u8]);
        fragment.extend(key.as_bytes());
        fragment.extend(value);
    }
    fragment.extend(b"\"\x05value;:\x00{\x03");
    json!({"$fragments": [fragment]})
}

fn failure(result: &Result<Value, RpcFailure>) -> (FailureKind, &str, Option<&str>) {
    let error = result.as_ref().expect_err("the request failed");
    (error.kind, error.code.as_str(), error.message.as_deref())
}

struct Connected {
    session: Box<dyn PeerSession>,
    seen: mpsc::UnboundedReceiver<Value>,
    answers: mpsc::UnboundedSender<Value>,
    server: JoinHandle<()>,
    relay: Arc<dyn RelayPort>,
    connectors: cc_infra::Connectors,
    dir: PathBuf,
}

async fn connect(name: &str) -> Connected {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let port = listener.local_addr().expect("port").port();
    let desktop_key = secure::encode(
        &SigningKey::from_bytes(&DESKTOP_SEED)
            .verifying_key()
            .to_bytes(),
    );
    let desktop_id = secure::device_id(&desktop_key).expect("device id");
    let (seen_tx, seen) = mpsc::unbounded_channel();
    let (answers, answers_rx) = mpsc::unbounded_channel();
    let server = tokio::spawn(desktop(listener, desktop_key.clone(), seen_tx, answers_rx));

    let dir = std::env::temp_dir().join(format!("cc-session-golden-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let connectors = cc_infra::open(
        "https://app.canopy.invalid",
        dir.join("core.sqlite").to_str().expect("path"),
        &secure::encode(&[0x11; 32]),
        None,
        None,
    )
    .expect("connectors");
    let notify: Notify = Arc::new(|_| {});
    let relay = connectors
        .relays
        .open(
            &json!({"relayUrl": format!("ws://127.0.0.1:{port}"), "token": "relay-token"}),
            PHONE_SEED,
            "Fixture Phone",
            "ios",
            notify,
        )
        .await
        .expect("relay opens");
    let mut session = relay
        .open_session(&desktop_id, &desktop_key, PHONE_SEED, Arc::new(|_| {}))
        .expect("session");
    timeout(WAIT, session.establish("control"))
        .await
        .expect("handshake in time")
        .expect("secure session");
    Connected {
        session,
        seen,
        answers,
        server,
        relay,
        connectors,
        dir,
    }
}

async fn next_request(seen: &mut mpsc::UnboundedReceiver<Value>) -> Value {
    loop {
        let message = timeout(WAIT, seen.recv())
            .await
            .expect("desktop message in time")
            .expect("desktop running");
        if message["kind"] == "request" {
            return message;
        }
    }
}

type Settled = (String, Result<Value, RpcFailure>);

fn request(results: &mpsc::UnboundedSender<Settled>, method: &str, limit: Duration) -> Command {
    let results = results.clone();
    let key = method.to_owned();
    Command::Request {
        method: method.into(),
        params: json!({}),
        timeout: limit,
        reply: Responder::new(move |result| {
            let _ = results.send((key, result));
        }),
    }
}

async fn next_settled(results: &mut mpsc::UnboundedReceiver<Settled>) -> Settled {
    timeout(WAIT, results.recv())
        .await
        .expect("settles in time")
        .expect("a result")
}

#[tokio::test]
async fn closing_fails_sent_requests_as_ended_and_unsent_ones_as_not_sent() {
    let Connected {
        session,
        mut seen,
        answers: _answers,
        server,
        relay,
        connectors,
        dir,
    } = connect("close").await;

    let (commands, rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(session.run(7, rx));
    let (results_tx, mut results) = mpsc::unbounded_channel();
    let request = |method: String| request(&results_tx, &method, Duration::from_secs(600));
    for i in 0..IN_FLIGHT {
        commands.send(request(format!("sent.{i}"))).expect("send");
    }
    commands.send(request("queued".into())).expect("send");

    let mut received = Vec::new();
    while received.len() < IN_FLIGHT {
        let message = next_request(&mut seen).await;
        received.push(message["method"].as_str().expect("method").to_owned());
    }
    commands
        .send(Command::Close {
            code: "closed",
            polite: true,
        })
        .expect("close");
    commands.send(request("unread".into())).expect("send");
    let end = timeout(WAIT, run)
        .await
        .expect("closes in time")
        .expect("run");
    assert_eq!(end.code, "closed");

    drop(results_tx);
    let mut settled = BTreeMap::new();
    while let Some((method, result)) = results.recv().await {
        assert!(
            settled.insert(method.clone(), result).is_none(),
            "{method} settled once"
        );
    }
    assert_eq!(settled.len(), IN_FLIGHT + 2);
    for i in 0..IN_FLIGHT {
        assert_eq!(
            failure(&settled[&format!("sent.{i}")]),
            (FailureKind::Ended, "closed", Some(ENDED)),
            "sent.{i}: sent and lost"
        );
    }
    for method in ["queued", "unread"] {
        assert_eq!(
            failure(&settled[method]),
            (FailureKind::NotSent, "session_ended", Some(ENDED)),
            "{method}: never sent"
        );
    }

    drop(relay);
    drop(connectors);
    timeout(WAIT, server)
        .await
        .expect("relay ends in time")
        .expect("desktop");
    while let Ok(message) = seen.try_recv() {
        match message["kind"].as_str() {
            Some("request") => received.push(message["method"].as_str().expect("method").into()),
            Some("close") => received.push("close".into()),
            _ => {}
        }
    }
    let mut expected: Vec<String> = (0..IN_FLIGHT).map(|i| format!("sent.{i}")).collect();
    expected.push("close".into());
    assert_eq!(received, expected);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_withheld_answer_times_out_and_the_session_keeps_serving() {
    let Connected {
        mut session,
        mut seen,
        answers,
        server,
        relay,
        connectors,
        dir,
    } = connect("timeout").await;
    let timed_out = (FailureKind::Timeout, "timeout", Some(NO_ANSWER));

    let started = Instant::now();
    let inline = timeout(WAIT, session.call("session.hello", json!({}), LIMIT))
        .await
        .expect("the call ends in time");
    assert!(started.elapsed() >= LIMIT, "not before its deadline");
    assert_eq!(failure(&inline), timed_out, "inline call");
    let hello = next_request(&mut seen).await;
    assert_eq!(hello["method"], "session.hello");

    let (commands, rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(session.run(7, rx));
    let (results_tx, mut results) = mpsc::unbounded_channel();
    let started = Instant::now();
    commands
        .send(request(&results_tx, "withheld", LIMIT))
        .expect("send");
    let withheld = next_request(&mut seen).await;
    assert_eq!(withheld["method"], "withheld");
    let (method, result) = next_settled(&mut results).await;
    assert!(started.elapsed() >= LIMIT, "not before its deadline");
    assert_eq!(method, "withheld");
    assert_eq!(failure(&result), timed_out, "session request");

    for late in [&hello, &withheld] {
        answers
            .send(json!({"kind": "response", "id": late["id"], "ok": true, "value": "late"}))
            .expect("late answer");
    }
    commands
        .send(request(&results_tx, "refused", WAIT))
        .expect("send");
    let refused = next_request(&mut seen).await;
    let long = format!("{}🦀tail", "a".repeat(4095));
    answers
        .send(json!({"kind": "response", "id": refused["id"], "ok": false,
            "error": {"code": "remote_channel_unavailable", "message": long}}))
        .expect("refusal");
    let (method, result) = next_settled(&mut results).await;
    assert_eq!(method, "refused");
    assert_eq!(
        failure(&result),
        (
            FailureKind::Refused,
            "remote_channel_unavailable",
            Some("a".repeat(4095).as_str())
        )
    );
    for (method, code) in [
        ("too-large", "reply_too_large"),
        ("unreadable", "unreadable_reply"),
    ] {
        commands
            .send(request(&results_tx, method, WAIT))
            .expect("send");
        let asked = next_request(&mut seen).await;
        let id = asked["id"].as_u64().expect("id");
        let answer = if code == "reply_too_large" {
            too_large_answer(id)
        } else {
            unreadable_answer(id)
        };
        answers.send(answer).expect("answer");
        let (settled, result) = next_settled(&mut results).await;
        assert_eq!(settled, method);
        let (kind, failed, _) = failure(&result);
        assert_eq!((kind, failed), (FailureKind::Local, code), "{method}");
    }
    commands
        .send(request(&results_tx, "answered", WAIT))
        .expect("send");
    let answered = next_request(&mut seen).await;
    answers
        .send(json!({"kind": "response", "id": answered["id"], "ok": true,
            "value": {"done": true}}))
        .expect("answer");
    let (method, result) = next_settled(&mut results).await;
    assert_eq!(method, "answered");
    assert_eq!(result.expect("answered"), json!({"done": true}));

    commands
        .send(Command::Close {
            code: "closed",
            polite: true,
        })
        .expect("close");
    let end = timeout(WAIT, run)
        .await
        .expect("closes in time")
        .expect("run");
    assert_eq!(end.code, "closed", "the late answers did not end it");
    drop(results_tx);
    assert!(
        results.recv().await.is_none(),
        "a late answer settles nothing"
    );

    drop(relay);
    drop(connectors);
    timeout(WAIT, server)
        .await
        .expect("relay ends in time")
        .expect("desktop");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_message_the_phone_cannot_use_ends_the_session_and_tells_the_desktop() {
    let Connected {
        session,
        mut seen,
        answers,
        server,
        relay,
        connectors,
        dir,
    } = connect("unusable").await;
    let (_commands, rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(session.run(7, rx));

    answers
        .send(json!({"kind": "unexpected"}))
        .expect("unusable message");
    let end = timeout(WAIT, run)
        .await
        .expect("ends in time")
        .expect("run");
    assert_eq!(end.code, "unsupported_message");
    let close = loop {
        let message = timeout(WAIT, seen.recv())
            .await
            .expect("close in time")
            .expect("desktop running");
        if message["kind"] == "close" {
            break message;
        }
    };
    assert_eq!(close["reason"], "unsupported_message");

    drop(relay);
    drop(connectors);
    timeout(WAIT, server)
        .await
        .expect("relay ends in time")
        .expect("desktop");
    let _ = std::fs::remove_dir_all(&dir);
}

async fn dev_server(listener: TcpListener) {
    loop {
        let Ok((mut socket, _)) = listener.accept().await else {
            return;
        };
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                if socket.read(&mut byte).await.unwrap_or(0) == 0 {
                    return;
                }
                head.push(byte[0]);
            }
            let head = String::from_utf8_lossy(&head).into_owned();
            let path = head.split(' ').nth(1).unwrap_or("").to_owned();
            let host = head
                .lines()
                .find_map(|l| l.strip_prefix("Host: "))
                .unwrap_or("")
                .to_owned();
            if path == "/upgrade" && head.contains("Upgrade: websocket") {
                let _ = socket
                    .write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                    .await;
                let mut buffer = [0u8; 1024];
                while let Ok(read @ 1..) = socket.read(&mut buffer).await {
                    if socket.write_all(&buffer[..read]).await.is_err() {
                        return;
                    }
                }
                return;
            }
            let body = if path == "/big" {
                "x".repeat(1024 * 1024)
            } else if path == "/form" {
                let length: usize = head
                    .lines()
                    .find_map(|l| l.strip_prefix("Content-Length: "))
                    .and_then(|v| v.trim().parse().ok())
                    .unwrap_or(0);
                let mut form = vec![0u8; length];
                if socket.read_exact(&mut form).await.is_err() {
                    return;
                }
                let mut extra = [0u8; 256];
                let after = timeout(Duration::from_millis(300), socket.read(&mut extra))
                    .await
                    .map_or(0, |read| read.unwrap_or(0));
                format!("form {} then {after}", String::from_utf8_lossy(&form))
            } else {
                format!("owner page {path} for {host}")
            };
            let _ = socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
            if path == "/hold" {
                let mut buffer = [0u8; 1024];
                while let Ok(1..) = socket.read(&mut buffer).await {}
            }
        });
    }
}

async fn token_route(
    listener: TcpListener,
    claims: Value,
    relay_port: u16,
    bodies: mpsc::UnboundedSender<Value>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    loop {
        let Ok((mut socket, _)) = listener.accept().await else {
            return;
        };
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        let body = loop {
            let read = socket.read(&mut chunk).await.unwrap_or(0);
            if read == 0 {
                break None;
            }
            raw.extend_from_slice(&chunk[..read]);
            let text = String::from_utf8_lossy(&raw).into_owned();
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let length: usize = head
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length: ")
                            .map(|n| n.trim().parse().unwrap_or(0))
                    })
                    .unwrap_or(0);
                if body.len() >= length {
                    break serde_json::from_str::<Value>(body).ok();
                }
            }
        };
        let _ = bodies.send(body.unwrap_or(Value::Null));
        let token = format!(
            "{}.signature",
            base64::Engine::encode(
                &base64::engine::general_purpose::URL_SAFE_NO_PAD,
                claims.to_string()
            )
        );
        let answer =
            json!({"token": token, "relayUrl": format!("ws://127.0.0.1:{relay_port}")}).to_string();
        let _ = socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                    answer.len()
                )
                .as_bytes(),
            )
            .await;
    }
}

fn event(name: &str, payload: Value) -> Value {
    json!({"kind": "event", "name": name, "payload": payload})
}

async fn owner(
    mut seen: mpsc::UnboundedReceiver<Value>,
    answers: mpsc::UnboundedSender<Value>,
    layout: Value,
    dev_port: u16,
    observed: mpsc::UnboundedSender<Value>,
    mut limited: usize,
) {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut streams: BTreeMap<u64, tokio::net::tcp::OwnedWriteHalf> = BTreeMap::new();
    let mut windows: BTreeMap<u64, Arc<tokio::sync::Semaphore>> = BTreeMap::new();
    while let Some(message) = seen.recv().await {
        if message.get("relayHello").is_some() {
            let _ = observed.send(message);
            continue;
        }
        let respond = |id: &Value, value: Value| {
            let _ = answers.send(json!({"kind": "response", "id": id, "ok": true, "value": value}));
        };
        match (
            message["kind"].as_str(),
            message["method"].as_str(),
            message["name"].as_str(),
        ) {
            (Some("request"), Some("liveShare.hello"), _) => {
                let _ = observed.send(json!({"hello": message["params"]}));
                respond(
                    &message["id"],
                    json!({"kind": "worktree", "title": "Fixture worktree", "entryName": "fixture",
                        "serves": ["layout", "tunnel"], "viewing": 2}),
                );
            }
            (Some("request"), Some("liveShare.subscribe"), _) => {
                let _ = observed.send(json!({"subscribe": message["params"]}));
                respond(&message["id"], Value::Null);
                let _ = answers.send(event(
                    "liveShare.frame",
                    json!({"subscriptionId": message["params"]["subscriptionId"], "frame": {"layout": layout}}),
                ));
            }
            (Some("request"), Some("liveShare.follow"), _) => {
                let _ = observed.send(json!({"follow": message["params"]["following"]}));
                respond(&message["id"], Value::Null);
            }
            (Some("request"), Some("tunnel.open"), _) => {
                let params = &message["params"];
                let _ = observed.send(json!({"open": params}));
                let id = params["streamId"].as_u64().expect("stream id");
                let shown = params["port"] == dev_port
                    && params["class"] == "loopback"
                    && matches!(params["host"].as_str(), Some("localhost" | "127.0.0.1"));
                if !shown {
                    respond(&message["id"], json!({"ok": false, "code": "policy"}));
                    continue;
                }
                if limited > 0 {
                    limited -= 1;
                    respond(&message["id"], json!({"ok": false, "code": "limit"}));
                    continue;
                }
                let socket = tokio::net::TcpStream::connect(("127.0.0.1", dev_port))
                    .await
                    .expect("dev server");
                let (mut read, write) = socket.into_split();
                streams.insert(id, write);
                let window = Arc::new(tokio::sync::Semaphore::new(256 * 1024));
                windows.insert(id, window.clone());
                respond(&message["id"], json!({"ok": true}));
                let answers = answers.clone();
                tokio::spawn(async move {
                    let mut buffer = [0u8; 16 * 1024];
                    loop {
                        let Ok(credit) = window.acquire_many(buffer.len() as u32).await else {
                            return;
                        };
                        credit.forget();
                        match read.read(&mut buffer).await {
                            Ok(0) | Err(_) => {
                                let _ = answers.send(event("tunnel.end", json!({"streamId": id})));
                                return;
                            }
                            Ok(n) => {
                                window.add_permits(buffer.len() - n);
                                let _ = answers.send(event(
                                    "tunnel.data",
                                    json!({"streamId": id, "bytes": {"$bytes": STANDARD.encode(&buffer[..n])}}),
                                ));
                            }
                        }
                    }
                });
            }
            (Some("event"), _, Some("tunnel.data")) => {
                let id = message["payload"]["streamId"].as_u64().expect("stream id");
                let bytes = STANDARD
                    .decode(
                        message["payload"]["bytes"]["$bytes"]
                            .as_str()
                            .expect("bytes"),
                    )
                    .expect("base64");
                assert!(
                    bytes.len() <= 32 * 1024,
                    "a chunk within TUNNEL_MAX_CHUNK_BYTES"
                );
                if let Some(write) = streams.get_mut(&id) {
                    write.write_all(&bytes).await.expect("dev server write");
                }
                let _ = answers.send(event(
                    "tunnel.credit",
                    json!({"streamId": id, "bytes": bytes.len()}),
                ));
            }
            (Some("event"), _, Some("tunnel.credit")) => {
                let id = message["payload"]["streamId"].as_u64().expect("stream id");
                let bytes = message["payload"]["bytes"].as_u64().expect("credit");
                if let Some(window) = windows.get(&id) {
                    window.add_permits(bytes as usize);
                }
            }
            (Some("event"), _, Some(name @ ("tunnel.end" | "tunnel.reset"))) => {
                if let Some(id) = message["payload"]["streamId"].as_u64() {
                    streams.remove(&id);
                    if name == "tunnel.reset"
                        && let Some(window) = windows.remove(&id)
                    {
                        window.close();
                    }
                }
            }
            _ => {}
        }
    }
}

async fn through_proxy(port: u16, request: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("proxy listens");
    socket.write_all(request.as_bytes()).await.expect("request");
    let mut answer = Vec::new();
    let _ = timeout(WAIT, socket.read_to_end(&mut answer)).await;
    String::from_utf8_lossy(&answer).into_owned()
}

fn basic(username: &str, password: &str) -> String {
    base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        format!("{username}:{password}"),
    )
}

async fn next_signal(
    signals: &mut mpsc::UnboundedReceiver<cc_app::ports::LiveShareSignal>,
    wanted: impl Fn(&cc_app::ports::LiveShareSignal) -> bool,
) -> cc_app::ports::LiveShareSignal {
    loop {
        let signal = timeout(WAIT, signals.recv())
            .await
            .expect("signal in time")
            .expect("view running");
        if wanted(&signal) {
            return signal;
        }
    }
}

#[tokio::test]
async fn a_live_share_view_follows_the_owners_pages_through_its_own_proxy() {
    use cc_app::ports::{LiveShareEnd, LiveShareLink, LiveShareOpen, LiveShareSignal};

    let dev = TcpListener::bind("127.0.0.1:0").await.expect("dev listen");
    let dev_port = dev.local_addr().expect("port").port();
    tokio::spawn(dev_server(dev));

    let relay_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("relay listen");
    let relay_port = relay_listener.local_addr().expect("port").port();
    let desktop_key = secure::encode(
        &SigningKey::from_bytes(&DESKTOP_SEED)
            .verifying_key()
            .to_bytes(),
    );
    let desktop_id = secure::device_id(&desktop_key).expect("device id");
    let (seen_tx, seen) = mpsc::unbounded_channel();
    let (answers, answers_rx) = mpsc::unbounded_channel();
    let server = tokio::spawn(desktop(relay_listener, desktop_key, seen_tx, answers_rx));
    let layout = json!({
        "revision": 3,
        "root": {"type": "branch", "size": 1, "children": [
            {"type": "leaf", "groupId": "g1", "size": 0.5, "activeTabId": "docs",
                "tabs": [{"tabId": "docs", "kind": "browser", "target": {"kind": "external", "url": "https://example.com/docs"}},
                         {"tabId": "chat", "kind": "chat", "chatId": "c1"}]},
            {"type": "leaf", "groupId": "g2", "size": 0.5, "activeTabId": "app",
                "tabs": [{"tabId": "app", "kind": "browser", "target": {"kind": "dev-server", "url": format!("http://localhost:{dev_port}/"), "port": dev_port}}]}
        ]},
        "orientation": 0,
        "activeGroupId": "g2",
        "maximizedGroupId": null
    });
    let (observed_tx, mut observed) = mpsc::unbounded_channel();
    tokio::spawn(owner(
        seen,
        answers.clone(),
        layout,
        dev_port,
        observed_tx,
        0,
    ));

    let dir = std::env::temp_dir().join(format!(
        "cc-session-golden-live-share-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let web = TcpListener::bind("127.0.0.1:0").await.expect("web listen");
    let web_port = web.local_addr().expect("port").port();
    let connectors = cc_infra::open(
        &format!("http://127.0.0.1:{web_port}"),
        dir.join("core.sqlite").to_str().expect("path"),
        &secure::encode(&[0x12; 32]),
        None,
        None,
    )
    .expect("connectors");
    connectors
        .auth
        .adopt_app_session("phone-session", None, "viewer-1")
        .expect("signed in");
    let phone_id = connectors.store.identity().expect("identity").device_id;
    let claims = json!({"v": 2, "userId": "viewer-1", "deviceId": phone_id, "expiresAt": 4_102_444_800_000u64,
        "kind": "desktop", "liveShare": {"grantId": "grant-1", "hostUserId": "owner-1", "hostDeviceId": desktop_id}});
    let (bodies_tx, mut bodies) = mpsc::unbounded_channel();
    tokio::spawn(token_route(web, claims, relay_port, bodies_tx));

    let (signals_tx, mut signals) = mpsc::unbounded_channel();
    let view = connectors
        .live_share
        .open(
            LiveShareOpen {
                grant_id: "grant-1".into(),
                host_device_id: desktop_id.clone(),
                name: "Fixture Phone".into(),
                platform: "darwin".into(),
            },
            Arc::new(move |signal| {
                let _ = signals_tx.send(signal);
            }),
        )
        .await
        .expect("view opens");
    view.follow(true);

    let body = timeout(WAIT, bodies.recv())
        .await
        .expect("token asked")
        .expect("body");
    assert_eq!(
        body,
        json!({"deviceId": phone_id, "kind": "mobile", "liveShare": {"grantId": "grant-1"}})
    );
    let relay_hello = timeout(WAIT, observed.recv())
        .await
        .expect("relay hello")
        .expect("owner");
    assert_eq!(relay_hello["relayHello"]["device"]["kind"], "desktop");
    assert_eq!(
        relay_hello["relayHello"]["device"]["acceptsRemoteControl"],
        false
    );
    assert!(relay_hello["relayHello"].get("features").is_none());

    let hello = timeout(WAIT, observed.recv())
        .await
        .expect("hello")
        .expect("owner");
    let asked: Vec<&str> = hello["hello"]["features"]
        .as_array()
        .expect("features")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(asked.contains(&"serves") && asked.contains(&"layout") && asked.contains(&"tunnel"));
    let LiveShareSignal::Hello(hello) =
        next_signal(&mut signals, |s| matches!(s, LiveShareSignal::Hello(_))).await
    else {
        unreachable!()
    };
    assert_eq!(hello.title, "Fixture worktree");
    next_signal(&mut signals, |s| {
        matches!(s, LiveShareSignal::Link(LiveShareLink::Connected))
    })
    .await;
    let subscribe = timeout(WAIT, observed.recv())
        .await
        .expect("subscribe")
        .expect("owner");
    assert_eq!(
        subscribe["subscribe"]["operation"],
        "core.liveShareHost.layout.watch"
    );
    let follow = timeout(WAIT, observed.recv())
        .await
        .expect("follow")
        .expect("owner");
    assert_eq!(follow["follow"], true);
    let LiveShareSignal::Layout(layout) =
        next_signal(&mut signals, |s| matches!(s, LiveShareSignal::Layout(_))).await
    else {
        unreachable!()
    };
    assert_eq!(layout.revision, 3);
    assert_eq!(
        layout
            .tabs
            .iter()
            .map(|t| t.tab_id.as_str())
            .collect::<Vec<_>>(),
        ["docs", "app"],
        "browser pages only, in the grid's order"
    );
    assert_eq!(
        layout.followed.as_deref(),
        Some("app"),
        "the active group's page"
    );

    let proxy = view.proxy();
    let auth = basic(&proxy.username, &proxy.password);
    let page = through_proxy(
        proxy.port,
        &format!(
            "GET http://localhost:{dev_port}/index.html?x=1 HTTP/1.1\r\nHost: localhost:{dev_port}\r\nProxy-Authorization: Basic {auth}\r\nProxy-Connection: keep-alive\r\n\r\n"
        ),
    )
    .await;
    assert!(page.starts_with("HTTP/1.1 200 OK"), "{page}");
    assert!(page.contains("Connection: close"), "{page}");
    assert!(
        page.ends_with(&format!(
            "owner page /index.html?x=1 for localhost:{dev_port}"
        )),
        "{page}"
    );
    let big = through_proxy(
        proxy.port,
        &format!(
            "GET http://localhost:{dev_port}/big HTTP/1.1\r\nHost: localhost:{dev_port}\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    let (head, body) = big.split_once("\r\n\r\n").expect("a response");
    assert!(head.starts_with("HTTP/1.1 200 OK"), "{head}");
    assert_eq!(body.len(), 1024 * 1024);
    assert!(body.bytes().all(|b| b == b'x'));
    let open = timeout(WAIT, observed.recv())
        .await
        .expect("open")
        .expect("owner");
    assert_eq!(open["open"]["host"], "localhost");
    assert_eq!(open["open"]["class"], "loopback");

    let tunneled = through_proxy(
        proxy.port,
        &format!(
            "CONNECT 127.0.0.1:{dev_port} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\nGET /ws HTTP/1.1\r\nHost: 127.0.0.1:{dev_port}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(
        tunneled.starts_with("HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200 OK"),
        "{tunneled}"
    );
    assert!(
        tunneled.contains(&format!("owner page /ws for 127.0.0.1:{dev_port}")),
        "{tunneled}"
    );

    let form = through_proxy(
        proxy.port,
        &format!(
            "POST http://localhost:{dev_port}/form HTTP/1.1\r\nHost: localhost:{dev_port}\r\nProxy-Authorization: Basic {auth}\r\nContent-Length: 3\r\n\r\na=1GET http://localhost:{dev_port}/next HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(form.starts_with("HTTP/1.1 200 OK"), "{form}");
    assert!(form.ends_with("form a=1 then 0"), "{form}");

    let warm = through_proxy(
        proxy.port,
        &format!(
            "CONNECT proxy-warm-up.invalid:443 HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(warm.starts_with("HTTP/1.1 204"), "{warm}");

    let anonymous = through_proxy(
        proxy.port,
        &format!("GET http://localhost:{dev_port}/ HTTP/1.1\r\nHost: localhost:{dev_port}\r\n\r\n"),
    )
    .await;
    assert!(anonymous.starts_with("HTTP/1.1 407"), "{anonymous}");
    assert!(proxy.realm.starts_with("Live share ") && proxy.realm.len() > 20);
    assert!(
        anonymous.contains(&format!(
            "Proxy-Authenticate: Basic realm=\"{}\"",
            proxy.realm
        )),
        "{anonymous}"
    );
    let wrong = through_proxy(
        proxy.port,
        &format!(
            "GET http://localhost:{dev_port}/ HTTP/1.1\r\nProxy-Authorization: Basic {}\r\n\r\n",
            basic(&proxy.username, "not-the-password")
        ),
    )
    .await;
    assert!(wrong.starts_with("HTTP/1.1 407"), "{wrong}");
    let private = through_proxy(
        proxy.port,
        &format!("GET http://192.168.1.10/ HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"),
    )
    .await;
    assert!(private.starts_with("HTTP/1.1 403"), "{private}");
    assert!(
        private.contains("not addresses on a local network"),
        "{private}"
    );
    let other_port = if dev_port == 65535 {
        dev_port - 1
    } else {
        dev_port + 1
    };
    let hidden = through_proxy(
        proxy.port,
        &format!(
            "CONNECT localhost:{other_port} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(hidden.starts_with("HTTP/1.1 403"), "{hidden}");

    answers
        .send(event("liveShare.ended", json!({"reason": "removed"})))
        .expect("ended");
    next_signal(&mut signals, |s| {
        matches!(s, LiveShareSignal::Ended(LiveShareEnd::Removed))
    })
    .await;
    view.close();
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Ok(mut socket) = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port)).await {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let request = format!(
            "GET http://localhost:{dev_port}/ HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        );
        let _ = socket.write_all(request.as_bytes()).await;
        let mut answer = Vec::new();
        let _ = timeout(WAIT, socket.read_to_end(&mut answer)).await;
        assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));
    }

    drop(view);
    drop(connectors);
    let _ = timeout(WAIT, server).await;
    let _ = std::fs::remove_dir_all(&dir);
}

async fn one_answer(socket: &mut tokio::net::TcpStream, request: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    socket.write_all(request.as_bytes()).await.expect("request");
    let mut answer = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let text = String::from_utf8_lossy(&answer).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("Content-Length: "))
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0);
            if body.len() >= length {
                return text;
            }
        }
        let read = timeout(WAIT, socket.read(&mut chunk))
            .await
            .expect("answer in time")
            .expect("reads");
        if read == 0 {
            return text;
        }
        answer.extend_from_slice(&chunk[..read]);
    }
}

#[tokio::test]
async fn a_preview_loads_the_computers_localhost_through_its_own_proxy() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dev = TcpListener::bind("127.0.0.1:0").await.expect("dev listen");
    let dev_port = dev.local_addr().expect("port").port();
    tokio::spawn(dev_server(dev));
    let Connected {
        session,
        seen,
        answers,
        server,
        relay,
        connectors,
        dir,
    } = connect("preview").await;
    let (observed_tx, mut observed) = mpsc::unbounded_channel();
    tokio::spawn(owner(seen, answers, Value::Null, dev_port, observed_tx, 3));
    let (commands, rx) = mpsc::unbounded_channel();
    let run = tokio::spawn(session.run(7, rx));

    let (reply, opened) = tokio::sync::oneshot::channel();
    commands
        .send(Command::Preview { reply })
        .expect("preview asked");
    let preview = timeout(WAIT, opened)
        .await
        .expect("opens in time")
        .expect("session running")
        .expect("preview opens");
    assert!(!*preview.ended().borrow());
    let proxy = preview.proxy();
    let auth = basic(&proxy.username, &proxy.password);
    assert!(proxy.realm.starts_with("Preview ") && proxy.realm.len() > 20);
    assert!(!format!("{proxy:?}").contains(&proxy.password));

    let anonymous = through_proxy(
        proxy.port,
        &format!("GET http://localhost:{dev_port}/ HTTP/1.1\r\nHost: localhost:{dev_port}\r\n\r\n"),
    )
    .await;
    assert!(anonymous.starts_with("HTTP/1.1 407"), "{anonymous}");
    assert!(
        anonymous.contains(&format!(
            "Proxy-Authenticate: Basic realm=\"{}\"",
            proxy.realm
        )),
        "{anonymous}"
    );

    let page = through_proxy(
        proxy.port,
        &format!(
            "GET http://localhost:{dev_port}/app?x=1 HTTP/1.1\r\nHost: localhost:{dev_port}\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(page.starts_with("HTTP/1.1 200 OK"), "{page}");
    assert!(
        page.ends_with(&format!("owner page /app?x=1 for localhost:{dev_port}")),
        "{page}"
    );
    let open = loop {
        let message = timeout(WAIT, observed.recv())
            .await
            .expect("open in time")
            .expect("computer");
        if message.get("open").is_some() {
            break message;
        }
    };
    assert_eq!(
        open["open"],
        json!({"streamId": open["open"]["streamId"], "host": "localhost", "port": dev_port, "class": "loopback"})
    );

    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port))
        .await
        .expect("proxy listens");
    let switched = one_answer(
        &mut socket,
        &format!(
            "GET http://localhost:{dev_port}/upgrade HTTP/1.1\r\nHost: localhost:{dev_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(switched.starts_with("HTTP/1.1 101"), "{switched}");
    assert!(
        switched.contains("Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n"),
        "{switched}"
    );
    for frame in ["ping", "reload"] {
        socket.write_all(frame.as_bytes()).await.expect("frame");
        let mut echo = vec![0u8; frame.len()];
        timeout(WAIT, socket.read_exact(&mut echo))
            .await
            .expect("echo in time")
            .expect("echo");
        assert_eq!(echo, frame.as_bytes());
    }
    drop(socket);

    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port))
        .await
        .expect("proxy listens");
    let refused = one_answer(
        &mut socket,
        &format!(
            "GET http://localhost:{dev_port}/hold HTTP/1.1\r\nHost: localhost:{dev_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(refused.starts_with("HTTP/1.1 200 OK"), "{refused}");
    assert!(refused.contains("Connection: close"), "{refused}");
    assert!(!refused.contains("Upgrade: websocket"), "{refused}");
    socket.shutdown().await.expect("client closes");
    let mut rest = Vec::new();
    timeout(WAIT, socket.read_to_end(&mut rest))
        .await
        .expect("the proxy ends it in time")
        .expect("reads");
    assert!(rest.is_empty());

    for address in ["192.168.1.10", "10.0.0.2", "example.com", "93.184.216.34"] {
        for request in [
            format!("GET http://{address}/ HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"),
            format!("CONNECT {address}:443 HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"),
        ] {
            let answer = through_proxy(proxy.port, &request).await;
            assert!(answer.starts_with("HTTP/1.1 403"), "{address}: {answer}");
            assert!(
                request.starts_with("CONNECT")
                    || answer.contains("Preview opens your computer's localhost pages only."),
                "{address}: {answer}"
            );
        }
    }
    let other_port = if dev_port == 65535 {
        dev_port - 1
    } else {
        dev_port + 1
    };
    let unshared = through_proxy(
        proxy.port,
        &format!(
            "CONNECT localhost:{other_port} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(unshared.starts_with("HTTP/1.1 403"), "{unshared}");
    let unshared = through_proxy(
        proxy.port,
        &format!(
            "GET http://localhost:{other_port}/ HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        ),
    )
    .await;
    assert!(
        unshared.contains(&format!("Your computer doesn't share port {other_port}.")),
        "{unshared}"
    );
    let mut opened_hosts = Vec::new();
    while let Ok(message) = observed.try_recv() {
        if let Some(host) = message["open"]["host"].as_str() {
            opened_hosts.push(host.to_owned());
        }
    }
    assert!(
        opened_hosts.iter().all(|h| h == "localhost"),
        "only loopback reached the computer: {opened_hosts:?}"
    );

    commands
        .send(Command::Close {
            code: "closed",
            polite: true,
        })
        .expect("close");
    let end = timeout(WAIT, run)
        .await
        .expect("closes in time")
        .expect("run");
    assert_eq!(end.code, "closed");
    let mut ended = preview.ended();
    timeout(WAIT, ended.wait_for(|ended| *ended))
        .await
        .expect("ends in time")
        .expect("ended");
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Ok(mut socket) = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port)).await {
        let request = format!(
            "GET http://localhost:{dev_port}/ HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
        );
        let _ = socket.write_all(request.as_bytes()).await;
        let mut answer = Vec::new();
        let _ = timeout(WAIT, socket.read_to_end(&mut answer)).await;
        assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));
    }

    drop(preview);
    drop(relay);
    drop(connectors);
    let _ = timeout(WAIT, server).await;
    let _ = std::fs::remove_dir_all(&dir);
}
