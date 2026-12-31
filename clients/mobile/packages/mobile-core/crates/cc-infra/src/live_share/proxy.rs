use super::destination::{Destination, Refusal, classify_destination, loopback_host};
use super::tunnel::{MAX_CHUNK, Stream, StreamEvent};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as URL_SAFE},
};
use std::{
    io,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc, oneshot, watch},
    time::{Instant, sleep, sleep_until, timeout},
};

pub(crate) const PROXY_USER: &str = "preview";
const REALM: &str = "Live share";
const PREVIEW_REALM: &str = "Preview";
pub(crate) const WARM_UP_HOST: &str = "proxy-warm-up.invalid";
const MAX_HEAD: usize = 64 * 1024;
const HEAD_LIMIT: Duration = Duration::from_secs(10);
const DIAL_LIMIT: Duration = Duration::from_secs(10);
const OPEN_LIMIT: Duration = Duration::from_secs(30);
const LIMIT_WAIT: Duration = Duration::from_secs(10);
const FIRST_PAUSE: Duration = Duration::from_millis(50);
const LONGEST_PAUSE: Duration = Duration::from_millis(500);
const MAX_CONNECTIONS: usize = 64;
const IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);
const MAX_PENDING: usize = 256;
const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "upgrade",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    Shared,
    Loopback,
}

pub(crate) struct OpenRequest {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) reply: oneshot::Sender<Result<Stream, &'static str>>,
}

pub(crate) struct Proxy {
    port: u16,
    password: String,
    realm: String,
    closed: watch::Sender<bool>,
}

trait Upstream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Upstream for T {}

enum Failure {
    Refused(Refusal),
    Open(&'static str),
    Unreachable,
    BadRequest,
}

struct Shared {
    reach: Reach,
    expected: Vec<u8>,
    challenge: Vec<u8>,
    opens: mpsc::UnboundedSender<OpenRequest>,
    closed: watch::Receiver<bool>,
    slots: Semaphore,
    pending: Semaphore,
}

impl Proxy {
    pub(crate) async fn start(
        opens: mpsc::UnboundedSender<OpenRequest>,
        reach: Reach,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let password = URL_SAFE.encode(cc_protocol::secure::random::<24>());
        let prefix = match reach {
            Reach::Shared => REALM,
            Reach::Loopback => PREVIEW_REALM,
        };
        let realm = format!(
            "{prefix} {}",
            URL_SAFE.encode(cc_protocol::secure::random::<12>())
        );
        let (closed_tx, closed) = watch::channel(false);
        let shared = Arc::new(Shared {
            reach,
            expected: format!(
                "Basic {}",
                STANDARD.encode(format!("{PROXY_USER}:{password}"))
            )
            .into_bytes(),
            challenge: format!(
                "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"{realm}\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes(),
            opens,
            closed,
            slots: Semaphore::new(MAX_CONNECTIONS),
            pending: Semaphore::new(MAX_PENDING),
        });
        tokio::spawn(accept(listener, shared));
        Ok(Self {
            port,
            password,
            realm,
            closed: closed_tx,
        })
    }
    pub(crate) fn port(&self) -> u16 {
        self.port
    }
    pub(crate) fn password(&self) -> &str {
        &self.password
    }
    pub(crate) fn realm(&self) -> &str {
        &self.realm
    }
    pub(crate) fn close(&self) {
        self.closed.send_replace(true);
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.close();
    }
}

async fn accept(listener: TcpListener, shared: Arc<Shared>) {
    let mut closed = shared.closed.clone();
    loop {
        let accepted = tokio::select! {
            _ = closed.wait_for(|c| *c) => return,
            accepted = listener.accept() => accepted,
        };
        let Ok((socket, _)) = accepted else {
            continue;
        };
        let shared = shared.clone();
        tokio::spawn(async move {
            let mut closed = shared.closed.clone();
            if *closed.borrow() {
                return;
            }
            tokio::select! {
                _ = closed.wait_for(|c| *c) => {}
                _ = admit(socket, &shared) => {}
            }
        });
    }
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct Head {
    method: String,
    target: String,
    headers: Vec<(String, Vec<u8>)>,
    rest: Vec<u8>,
}

impl Head {
    fn header(&self, name: &str) -> Option<&[u8]> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_slice())
    }
    fn tokens(&self, name: &str) -> Vec<String> {
        tokens(&self.headers, name)
    }
}

fn tokens(headers: &[(String, Vec<u8>)], name: &str) -> Vec<String> {
    headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case(name))
        .flat_map(|(_, v)| {
            String::from_utf8_lossy(v)
                .split(',')
                .map(|t| t.trim().to_ascii_lowercase())
                .collect::<Vec<_>>()
        })
        .collect()
}

async fn read_head(socket: &mut TcpStream) -> Option<Head> {
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    timeout(HEAD_LIMIT, async {
        loop {
            let read = socket.read(&mut chunk).await.ok()?;
            if read == 0 {
                return None;
            }
            buffer.extend_from_slice(&chunk[..read]);
            let mut headers = [httparse::EMPTY_HEADER; 96];
            let mut request = httparse::Request::new(&mut headers);
            match request.parse(&buffer) {
                Ok(httparse::Status::Complete(length)) => {
                    return Some(Head {
                        method: request.method?.to_owned(),
                        target: request.path?.to_owned(),
                        headers: request
                            .headers
                            .iter()
                            .map(|h| (h.name.to_owned(), h.value.to_vec()))
                            .collect(),
                        rest: buffer[length..].to_vec(),
                    });
                }
                Ok(httparse::Status::Partial) if buffer.len() < MAX_HEAD => {}
                _ => return None,
            }
        }
    })
    .await
    .ok()
    .flatten()
}

async fn admit(mut socket: TcpStream, shared: &Shared) {
    let Ok(pending) = shared.pending.try_acquire() else {
        return;
    };
    let Some(head) = read_head(&mut socket).await else {
        return;
    };
    drop(pending);
    let Ok(_slot) = shared.slots.try_acquire() else {
        reject(&mut socket, 503, "Service Unavailable").await;
        return;
    };
    serve(socket, head, shared).await;
}

async fn serve(mut socket: TcpStream, head: Head, shared: &Shared) {
    let authorized = head
        .header("proxy-authorization")
        .is_some_and(|given| same(given, &shared.expected));
    if !authorized {
        let _ = socket.write_all(&shared.challenge).await;
        return;
    }
    if head.method.eq_ignore_ascii_case("CONNECT") {
        connect(socket, head, shared).await;
    } else {
        forward(socket, head, shared).await;
    }
}

fn authority(raw: &str) -> Option<(String, u16)> {
    let (host, port) = raw.rsplit_once(':')?;
    let port: u16 = port.parse().ok().filter(|p| *p > 0)?;
    let valid = if host.starts_with('[') {
        host.ends_with(']') && host.len() > 2
    } else {
        !host.is_empty() && !host.contains(['[', ']', ':', '/', '@'])
    };
    valid.then(|| (host.to_owned(), port))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Body {
    Empty,
    Length(u64),
}

pub(crate) fn request_body(headers: &[(String, Vec<u8>)]) -> Option<Body> {
    let mut length = None;
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("transfer-encoding") {
            return None;
        }
        if !name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        for part in std::str::from_utf8(value).ok()?.split(',') {
            let part = part.trim();
            if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let value: u64 = part.parse().ok()?;
            if length.is_some_and(|known| known != value) {
                return None;
            }
            length = Some(value);
        }
    }
    Some(length.map_or(Body::Empty, Body::Length))
}

pub(crate) fn expects_continue(headers: &[(String, Vec<u8>)]) -> Option<bool> {
    let mut continues = false;
    for expectation in tokens(headers, "expect") {
        if expectation != "100-continue" {
            return None;
        }
        continues = true;
    }
    Some(continues)
}

async fn connect(mut socket: TcpStream, head: Head, shared: &Shared) {
    let Some((host, port)) = authority(&head.target) else {
        reject(&mut socket, 400, "Bad Request").await;
        return;
    };
    if host.eq_ignore_ascii_case(WARM_UP_HOST) {
        reject(&mut socket, 204, "No Content").await;
        return;
    }
    let activity = Activity::new();
    let mut upstream = match dial(&host, port, shared).await {
        Ok(upstream) => Active::new(upstream, activity.clone()),
        Err(failure) => {
            let (status, reason) = match failure {
                Failure::Refused(_) | Failure::Open("policy") => (403, "Forbidden"),
                _ => (502, "Bad Gateway"),
            };
            reject(&mut socket, status, reason).await;
            return;
        }
    };
    if socket
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_err()
    {
        return;
    }
    if !head.rest.is_empty() && upstream.write_all(&head.rest).await.is_err() {
        return;
    }
    tokio::select! {
        _ = tokio::io::copy_bidirectional(&mut socket, &mut upstream) => {}
        () = activity.idle() => {}
    }
}

async fn forward(mut socket: TcpStream, head: Head, shared: &Shared) {
    let url = url::Url::parse(&head.target).ok().filter(|u| {
        u.scheme() == "http"
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str().is_some()
    });
    let Some(url) = url else {
        respond_failure(&mut socket, Failure::BadRequest, None, shared.reach).await;
        return;
    };
    let upgrade = head.tokens("connection").iter().any(|t| t == "upgrade")
        && head.header("upgrade").is_some();
    let Some(body) = request_body(&head.headers) else {
        respond_failure(&mut socket, Failure::BadRequest, None, shared.reach).await;
        return;
    };
    let Some(continues) = expects_continue(&head.headers) else {
        reject(&mut socket, 417, "Expectation Failed").await;
        return;
    };
    let host = url.host_str().unwrap_or_default().to_owned();
    let port = url.port_or_known_default().unwrap_or(80);
    let activity = Activity::new();
    let upstream = match dial(&host, port, shared).await {
        Ok(upstream) => Active::new(upstream, activity.clone()),
        Err(failure) => {
            respond_failure(&mut socket, failure, Some(port), shared.reach).await;
            return;
        }
    };
    tokio::select! {
        () = relay(socket, upstream, Ask { head: &head, url: &url, body, continues, upgrade }, shared.reach) => {}
        () = activity.idle() => {}
    }
}

struct Ask<'a> {
    head: &'a Head,
    url: &'a url::Url,
    body: Body,
    continues: bool,
    upgrade: bool,
}

async fn relay(
    mut socket: TcpStream,
    mut upstream: Active<Box<dyn Upstream>>,
    ask: Ask<'_>,
    reach: Reach,
) {
    let Ask {
        head,
        url,
        body,
        continues,
        upgrade,
    } = ask;
    let port = url.port_or_known_default().unwrap_or(80);
    let mut path = url.path().to_owned();
    if let Some(query) = url.query() {
        path.push('?');
        path.push_str(query);
    }
    let protocol = if upgrade {
        head.header("upgrade")
    } else {
        None
    };
    let mut request = upstream_head(&head.method, &path, &head.headers, &body, protocol);
    let (sent, remaining) = match body {
        _ if upgrade => (head.rest.len(), 0),
        Body::Empty => (0, 0),
        Body::Length(length) => {
            let sent = usize::try_from(length).map_or(head.rest.len(), |l| l.min(head.rest.len()));
            (sent, length - sent as u64)
        }
    };
    request.extend_from_slice(&head.rest[..sent]);
    if upstream.write_all(&request).await.is_err() {
        respond_failure(&mut socket, Failure::Unreachable, Some(port), reach).await;
        return;
    }
    if continues
        && remaining > 0
        && socket
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .await
            .is_err()
    {
        return;
    }
    if upgrade {
        match relay_head(&mut upstream, &mut socket, true).await {
            Some(Answer::Switched) => {
                let _ = tokio::io::copy_bidirectional(&mut socket, &mut upstream).await;
            }
            Some(Answer::Final) => {
                let (mut client_read, mut client_write) = socket.split();
                let download = async {
                    let _ = tokio::io::copy(&mut upstream, &mut client_write).await;
                    let _ = client_write.shutdown().await;
                };
                let closed = async {
                    let mut discard = [0u8; 1024];
                    while matches!(client_read.read(&mut discard).await, Ok(read) if read > 0) {}
                };
                tokio::select! {
                    () = download => {}
                    () = closed => {}
                }
            }
            None => {}
        }
        return;
    }
    let (mut client_read, mut client_write) = socket.split();
    let (mut upstream_read, mut upstream_write) = tokio::io::split(upstream);
    let upload = async {
        if remaining > 0 {
            let _ =
                tokio::io::copy(&mut (&mut client_read).take(remaining), &mut upstream_write).await;
        }
        let mut discard = [0u8; 1024];
        while matches!(client_read.read(&mut discard).await, Ok(read) if read > 0) {}
        let _ = upstream_write.shutdown().await;
        std::future::pending::<()>().await;
    };
    let download = async {
        if relay_response(&mut upstream_read, &mut client_write).await {
            let _ = tokio::io::copy(&mut upstream_read, &mut client_write).await;
        }
        let _ = client_write.shutdown().await;
    };
    tokio::select! {
        _ = upload => {}
        _ = download => {}
    }
}

pub(crate) fn upstream_head(
    method: &str,
    path: &str,
    headers: &[(String, Vec<u8>)],
    body: &Body,
    protocol: Option<&[u8]>,
) -> Vec<u8> {
    let named = tokens(headers, "connection");
    let mut request = format!("{method} {path} HTTP/1.1\r\n").into_bytes();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str())
            || named.contains(&lower)
            || lower == "content-length"
            || lower == "expect"
        {
            continue;
        }
        request.extend_from_slice(name.as_bytes());
        request.extend_from_slice(b": ");
        request.extend_from_slice(value);
        request.extend_from_slice(b"\r\n");
    }
    if let Body::Length(length) = body {
        request.extend_from_slice(format!("Content-Length: {length}\r\n").as_bytes());
    }
    match protocol {
        Some(protocol) => {
            request.extend_from_slice(b"Connection: Upgrade\r\nUpgrade: ");
            request.extend_from_slice(protocol);
            request.extend_from_slice(b"\r\n");
        }
        None => request.extend_from_slice(b"Connection: close\r\n"),
    }
    request.extend_from_slice(b"\r\n");
    request
}

const MAX_INTERIM: usize = 8;

pub(crate) async fn relay_response<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    upstream: &mut R,
    client: &mut W,
) -> bool {
    relay_head(upstream, client, false).await.is_some()
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Final,
    Switched,
}

pub(crate) async fn relay_head<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    upstream: &mut R,
    client: &mut W,
    upgrade: bool,
) -> Option<Answer> {
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut interim = 0;
    loop {
        let mut headers = [httparse::EMPTY_HEADER; 128];
        let mut response = httparse::Response::new(&mut headers);
        let parsed = if buffer.is_empty() {
            Ok(httparse::Status::Partial)
        } else {
            response.parse(&buffer)
        };
        match parsed {
            Ok(httparse::Status::Complete(length)) => {
                let code = response.code.unwrap_or(502);
                let last = !(100..200).contains(&code) || code == 101;
                let mut out = response_head(code, response.reason.unwrap_or(""), response.headers);
                if last {
                    let protocol = response
                        .headers
                        .iter()
                        .find(|h| h.name.eq_ignore_ascii_case("upgrade"))
                        .map(|h| h.value.to_vec())
                        .filter(|_| upgrade && code == 101);
                    let answer = match protocol {
                        Some(protocol) => {
                            out.extend_from_slice(b"Connection: Upgrade\r\nUpgrade: ");
                            out.extend_from_slice(&protocol);
                            out.extend_from_slice(b"\r\n\r\n");
                            Answer::Switched
                        }
                        None => {
                            out.extend_from_slice(b"Connection: close\r\n\r\n");
                            Answer::Final
                        }
                    };
                    out.extend_from_slice(&buffer[length..]);
                    return client.write_all(&out).await.is_ok().then_some(answer);
                }
                interim += 1;
                out.extend_from_slice(b"\r\n");
                if interim > MAX_INTERIM || client.write_all(&out).await.is_err() {
                    return None;
                }
                buffer.drain(..length);
                continue;
            }
            Ok(httparse::Status::Partial) if buffer.len() < MAX_HEAD => {}
            _ => return None,
        }
        let Ok(read) = upstream.read(&mut chunk).await else {
            return None;
        };
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn response_head(code: u16, reason: &str, headers: &[httparse::Header<'_>]) -> Vec<u8> {
    let named = tokens(
        &headers
            .iter()
            .map(|h| (h.name.to_owned(), h.value.to_vec()))
            .collect::<Vec<_>>(),
        "connection",
    );
    let mut out = format!("HTTP/1.1 {code} {reason}\r\n").into_bytes();
    for header in headers {
        let lower = header.name.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || named.contains(&lower) {
            continue;
        }
        out.extend_from_slice(header.name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(header.value);
        out.extend_from_slice(b"\r\n");
    }
    out
}

async fn dial(host: &str, port: u16, shared: &Shared) -> Result<Box<dyn Upstream>, Failure> {
    let destination = match shared.reach {
        Reach::Shared => classify_destination(host, port).await,
        Reach::Loopback => match loopback_host(host) {
            Some(host) => Destination::Tunnel { host, port },
            None => Destination::Refused(Refusal::NotAllowed),
        },
    };
    match destination {
        Destination::Refused(refusal) => Err(Failure::Refused(refusal)),
        Destination::Tunnel { host, port } => {
            let started = Instant::now();
            let mut pause = FIRST_PAUSE;
            loop {
                match open(&host, port, shared).await {
                    Err(Failure::Open("limit")) if started.elapsed() + pause < LIMIT_WAIT => {
                        sleep(jittered(pause)).await;
                        pause = (pause * 2).min(LONGEST_PAUSE);
                    }
                    opened => return opened,
                }
            }
        }
        Destination::Direct(addresses) => {
            for address in addresses {
                if let Ok(Ok(socket)) = timeout(DIAL_LIMIT, TcpStream::connect(address)).await {
                    return Ok(Box::new(socket));
                }
            }
            Err(Failure::Unreachable)
        }
    }
}

fn jittered(pause: Duration) -> Duration {
    let [spread] = cc_protocol::secure::random::<1>();
    pause.mul_f64(0.75 + f64::from(spread) / 510.0)
}

async fn open(host: &str, port: u16, shared: &Shared) -> Result<Box<dyn Upstream>, Failure> {
    let (reply, answer) = oneshot::channel();
    shared
        .opens
        .send(OpenRequest {
            host: host.to_owned(),
            port,
            reply,
        })
        .map_err(|_| Failure::Open("unavailable"))?;
    match timeout(OPEN_LIMIT, answer).await {
        Ok(Ok(Ok(stream))) => Ok(Box::new(bridge(stream))),
        Ok(Ok(Err(code))) => Err(Failure::Open(code)),
        _ => Err(Failure::Open("unavailable")),
    }
}

fn bridge(stream: Stream) -> DuplexStream {
    let (ours, theirs) = tokio::io::duplex(2 * MAX_CHUNK);
    tokio::spawn(async move {
        let (mut reader, writer) = stream.split();
        let (mut from_proxy, mut to_proxy) = tokio::io::split(theirs);
        let upload = async {
            let mut buffer = vec![0u8; MAX_CHUNK];
            loop {
                match from_proxy.read(&mut buffer).await {
                    Ok(0) | Err(_) => {
                        writer.end();
                        break;
                    }
                    Ok(read) => {
                        if !writer.write(buffer[..read].to_vec()).await {
                            break;
                        }
                    }
                }
            }
            std::future::pending::<()>().await;
        };
        let download = async {
            loop {
                match reader.next().await {
                    StreamEvent::Data(bytes) => {
                        if to_proxy.write_all(&bytes).await.is_err() {
                            return;
                        }
                        reader.consumed(bytes.len());
                    }
                    StreamEvent::End => {
                        let _ = to_proxy.shutdown().await;
                        loop {
                            if matches!(reader.next().await, StreamEvent::Reset) {
                                return;
                            }
                        }
                    }
                    StreamEvent::Reset => return,
                }
            }
        };
        tokio::select! {
            _ = upload => {}
            _ = download => {}
        }
    });
    ours
}

async fn reject(socket: &mut TcpStream, status: u16, reason: &str) {
    let _ = socket
        .write_all(
            format!("HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await;
}

fn failure_message(failure: &Failure, port: Option<u16>, reach: Reach) -> String {
    let port = port.map(|p| p.to_string()).unwrap_or_default();
    if reach == Reach::Loopback {
        return match failure {
            Failure::Refused(_) | Failure::BadRequest => {
                "Preview opens your computer's localhost pages only.".into()
            }
            Failure::Open("refused" | "unreachable") => {
                format!("Nothing is listening on port {port} on your computer.")
            }
            Failure::Open("policy") => format!("Your computer doesn't share port {port}."),
            Failure::Open("limit") => {
                "Your computer is limiting traffic right now. Try again in a moment.".into()
            }
            Failure::Open(_) => {
                "Your computer isn't sharing its local web servers right now.".into()
            }
            Failure::Unreachable => "This address didn't answer.".into(),
        };
    }
    match failure {
        Failure::Refused(Refusal::LocalNetwork) => {
            "Live share opens the owner's localhost pages and internet addresses only, not addresses on a local network.".into()
        }
        Failure::Refused(Refusal::NotFound) => "This address couldn't be found.".into(),
        Failure::Refused(Refusal::NotAllowed) | Failure::BadRequest => "Live share can't open this address.".into(),
        Failure::Open("refused" | "unreachable") => format!("Nothing is listening on port {port} on the owner's computer."),
        Failure::Open("policy") => format!("The owner's computer doesn't share port {port}."),
        Failure::Open("limit") => "The owner's computer is limiting traffic right now. Try again in a moment.".into(),
        Failure::Open(_) => "The owner's computer isn't connected right now.".into(),
        Failure::Unreachable => "This address didn't answer.".into(),
    }
}

async fn respond_failure(
    socket: &mut TcpStream,
    failure: Failure,
    port: Option<u16>,
    reach: Reach,
) {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Couldn't open this page</title><meta name=\"color-scheme\" content=\"light dark\"><style>body{{font:15px system-ui,sans-serif;margin:48px auto;max-width:520px;padding:0 16px;line-height:1.5}}h1{{font-size:18px;font-weight:600}}</style></head><body><h1>Couldn't open this page</h1><p>{}</p></body></html>",
        failure_message(&failure, port, reach)
    );
    let status = match failure {
        Failure::BadRequest => "400 Bad Request",
        Failure::Refused(_) | Failure::Open("policy") => "403 Forbidden",
        _ => "502 Bad Gateway",
    };
    let _ = socket
        .write_all(
            format!(
                "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await;
}

struct Activity {
    base: Instant,
    last: AtomicU64,
}

impl Activity {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            base: Instant::now(),
            last: AtomicU64::new(0),
        })
    }
    fn touch(&self) {
        let elapsed = u64::try_from(self.base.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.last.store(elapsed, Ordering::Relaxed);
    }
    async fn idle(&self) {
        loop {
            let due =
                self.base + Duration::from_millis(self.last.load(Ordering::Relaxed)) + IDLE_LIMIT;
            if Instant::now() >= due {
                return;
            }
            sleep_until(due).await;
        }
    }
}

struct Active<T> {
    inner: T,
    activity: Arc<Activity>,
}

impl<T> Active<T> {
    fn new(inner: T, activity: Arc<Activity>) -> Self {
        Self { inner, activity }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Active<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        if matches!(poll, Poll::Ready(Ok(()))) && buf.filled().len() > before {
            self.activity.touch();
        }
        poll
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Active<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write(cx, buf);
        if matches!(poll, Poll::Ready(Ok(written)) if written > 0) {
            self.activity.touch();
        }
        poll
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
