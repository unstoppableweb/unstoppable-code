//! Golden: Computer Connect core lifecycle (Rust), recovery after a relay
//! replacement.
//!
//! The real account service, store and hosted auth, with a scripted relay
//! connector that keeps the production connector's contract
//! (`relay_replaced_golden.rs`): once it replaced a socket, every open and
//! `usable` fails `relay_replaced` until `rearm`. Hosted auth is unchanged
//! except that relay tokens are counted and sent nowhere.
//!
//! - After a replacement, nothing automatic reopens the relay: the
//!   discovery backoff, a resume from the background, or the same account
//!   restoring again. Try again does, and so does binding another account.
//! - A tap on a computer the relay doesn't list, or a reconnect that can't
//!   start, is refused and leaves the replacement terminal.
//! - A `relay_replaced` from a discovery or a connect that started before
//!   the person's connect does not make the replacement terminal again; a
//!   connect the person retried while that one ran starts again.
use cc_app::api::{AccountView, AppLifecycle, Core};
use cc_app::ports::{
    AuthPort, AuthSession, BoxFuture, Emit, Notify, PeerSession, RelayConnector, RelayPort,
    SignInStep,
};
use cc_protocol::{Result, RpcFailure, secure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::oneshot;

const ORIGIN: &str = "https://app.canopy.invalid";
/// Past the first discovery backoff (2 s).
const PAST_BACKOFF: Duration = Duration::from_millis(2600);

fn replaced() -> RpcFailure {
    RpcFailure::local(
        "relay_replaced",
        "Another connection for this device replaced this one.",
    )
}

/// What one relay open does.
enum Open {
    /// The relay replaces the socket: this and every later open fail.
    Replace,
    /// A refusal from before the person's latest step, delivered once the
    /// sender fires (the race a stale result comes from). It leaves the
    /// connector as the rearm left it; a replacement detected after the
    /// rearm is a new one, which [`Open::Replace`] covers.
    LateRefusal(oneshot::Receiver<()>),
    /// Registers, listing no computers.
    Register,
}

#[derive(Default)]
struct Scripted {
    replaced: AtomicBool,
    /// Every relay attempt, refused or not (`usable` runs before each).
    attempts: AtomicUsize,
    /// Sockets opened.
    opens: AtomicUsize,
    plan: Mutex<VecDeque<Open>>,
}

impl RelayConnector for Scripted {
    fn open<'a>(
        &'a self,
        _token: &'a Value,
        _seed: [u8; 32],
        _name: &'a str,
        _platform: &'a str,
        _notify: Notify,
    ) -> BoxFuture<'a, Result<Arc<dyn RelayPort>>> {
        Box::pin(async move {
            self.usable()?;
            self.opens.fetch_add(1, Ordering::SeqCst);
            let step = self.plan.lock().expect("plan").pop_front();
            match step.unwrap_or(Open::Register) {
                Open::Replace => {
                    self.replaced.store(true, Ordering::SeqCst);
                    Err(replaced())
                }
                Open::LateRefusal(go) => {
                    let _ = go.await;
                    Err(replaced())
                }
                Open::Register => {
                    let relay: Arc<dyn RelayPort> = Arc::new(Registered::default());
                    Ok(relay)
                }
            }
        })
    }
    fn usable(&self) -> Result<()> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        if self.replaced.load(Ordering::SeqCst) {
            return Err(replaced());
        }
        Ok(())
    }
    fn rearm(&self) {
        self.replaced.store(false, Ordering::SeqCst);
    }
}

/// A registered relay socket that lists no computers.
#[derive(Default)]
struct Registered {
    closed: AtomicBool,
}

impl RelayPort for Registered {
    fn alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }
    fn announce(&self) -> bool {
        self.alive()
    }
    fn peers(&self) -> Vec<Value> {
        Vec::new()
    }
    fn peer(&self, _id: &str) -> Option<Value> {
        None
    }
    fn open_session(
        &self,
        _peer: &str,
        _public: &str,
        _seed: [u8; 32],
        _emit: Emit,
    ) -> Result<Box<dyn PeerSession>> {
        Err(RpcFailure::new("peer_offline"))
    }
    fn close(&self, _reason: &str) {
        self.closed.store(true, Ordering::SeqCst);
    }
    fn probe(&self, _limit: Duration) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}

/// Hosted auth with counted relay tokens that reach no service.
struct Auth {
    hosted: Arc<dyn AuthPort>,
    tokens: Arc<AtomicUsize>,
}

impl AuthPort for Auth {
    fn status(&self) -> Result<Value> {
        self.hosted.status()
    }
    fn restore(&self) -> BoxFuture<'_, Result<AuthSession>> {
        self.hosted.restore()
    }
    fn ensure_valid(&self) -> BoxFuture<'_, Result<AuthSession>> {
        self.hosted.ensure_valid()
    }
    fn revalidate_after_auth_failure(&self) -> BoxFuture<'_, Result<AuthSession>> {
        self.hosted.revalidate_after_auth_failure()
    }
    fn adopt<'a>(
        &'a self,
        token: &'a str,
        proof: Option<&'a str>,
    ) -> BoxFuture<'a, Result<AuthSession>> {
        self.hosted.adopt(token, proof)
    }
    fn adopt_app_session(
        &self,
        token: &str,
        proof: Option<&str>,
        account_id: &str,
    ) -> Result<AuthSession> {
        self.hosted.adopt_app_session(token, proof, account_id)
    }
    fn app_owned(&self) -> bool {
        self.hosted.app_owned()
    }
    fn forget(&self) -> Result<()> {
        self.hosted.forget()
    }
    fn forget_if_token(&self, token: &str) -> Result<bool> {
        self.hosted.forget_if_token(token)
    }
    fn sign_out(&self) -> BoxFuture<'_, Result<()>> {
        self.hosted.sign_out()
    }
    fn cancel_sign_in(&self) {
        self.hosted.cancel_sign_in();
    }
    fn begin_oauth(&self, provider: &str, callback_url: &str) -> Result<Value> {
        self.hosted.begin_oauth(provider, callback_url)
    }
    fn oauth_callback<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<SignInStep>> {
        self.hosted.oauth_callback(url)
    }
    fn apple_begin(&self) -> Value {
        self.hosted.apple_begin()
    }
    fn apple_complete<'a>(
        &'a self,
        identity_token: &'a str,
        name: Option<&'a str>,
    ) -> BoxFuture<'a, Result<SignInStep>> {
        self.hosted.apple_complete(identity_token, name)
    }
    fn two_factor<'a>(
        &'a self,
        challenge: &'a str,
        code: &'a str,
    ) -> BoxFuture<'a, Result<SignInStep>> {
        self.hosted.two_factor(challenge, code)
    }
    fn email_sign_in<'a>(
        &'a self,
        email: &'a str,
        password: &'a str,
    ) -> BoxFuture<'a, Result<SignInStep>> {
        self.hosted.email_sign_in(email, password)
    }
    fn email_action<'a>(
        &'a self,
        action: &'a str,
        body: &'a Value,
    ) -> BoxFuture<'a, Result<Value>> {
        self.hosted.email_action(action, body)
    }
    fn relay_token<'a>(&'a self, _device_id: &'a str) -> BoxFuture<'a, Result<Value>> {
        self.tokens.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(json!({"token": "relay-token", "relayUrl": "wss://relay.invalid"})) })
    }
    fn http_request<'a>(&'a self, request: &'a Value) -> BoxFuture<'a, Result<Value>> {
        self.hosted.http_request(request)
    }
    fn cleanup_legacy_key<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Result<Value>> {
        self.hosted.cleanup_legacy_key(account)
    }
}

/// A store directory removed with the fixture.
struct TempDir(PathBuf);
impl TempDir {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "cc-relay-recovery-{name}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Fixture {
    // Dropped in this order: the core closes before its store goes.
    core: Core,
    relays: Arc<Scripted>,
    tokens: Arc<AtomicUsize>,
    driver: tokio::runtime::Runtime,
    computer: String,
    _dir: TempDir,
}

fn fixture(name: &str, plan: Vec<Open>) -> Fixture {
    let dir = TempDir::new(name);
    let connectors = cc_infra::open(
        ORIGIN,
        dir.0.join("core.sqlite").to_str().expect("path"),
        &secure::encode(&[0x11; 32]),
        None,
        None,
    )
    .expect("connectors");
    let public = secure::encode(&[7; 32]);
    let computer = secure::device_id(&public).expect("device id");
    connectors
        .store
        .remember_pin(&computer, &public)
        .expect("pin");
    let relays = Arc::new(Scripted {
        plan: Mutex::new(plan.into()),
        ..Scripted::default()
    });
    let tokens = Arc::new(AtomicUsize::new(0));
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("runtime");
    let core = cc_app::ports::assemble(cc_app::ports::Assembly {
        runtime,
        auth: Arc::new(Auth {
            hosted: connectors.auth,
            tokens: tokens.clone(),
        }),
        store: connectors.store,
        relays: relays.clone(),
        origin: ORIGIN.into(),
        device_name: "Golden Phone".into(),
        platform: "linux".into(),
    });
    let driver = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("driver");
    Fixture {
        core,
        relays,
        tokens,
        driver,
        computer,
        _dir: dir,
    }
}

impl Fixture {
    /// Signs `account` in, saves its one computer when `saved`, and binds
    /// it; a saved computer makes the restore find computers on its own.
    fn sign_in(&self, account: &str, saved: bool) -> u64 {
        self.driver
            .block_on(
                self.core
                    .auth()
                    .adopt("app-token".into(), None, Some(account.into())),
            )
            .expect("adopt");
        if saved {
            let record = json!({"version": 1, "accountId": account, "origin": ORIGIN,
                "computers": [{"id": self.computer, "name": "Desk", "reconnect": true}],
                "selectedId": self.computer, "credential": null,
                "creatingCredential": false});
            self.driver
                .block_on(
                    self.core
                        .transport_bridge()
                        .save_computers(record.to_string(), true),
                )
                .expect("save");
        }
        self.view(account).binding
    }
    fn view(&self, account: &str) -> AccountView {
        self.driver
            .block_on(self.core.account().restore(account.into()))
            .expect("restore")
    }
    /// The view once discovery and every connect settled.
    fn settled(&self, account: &str) -> AccountView {
        for _ in 0..250 {
            let view = self.view(account);
            if !view.busy && !view.finding && view.connections.iter().all(|c| !c.phase.busy()) {
                return view;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("never settled");
    }
    /// The person connects the computer from its connection.
    fn connect_link(&self, binding: u64) {
        self.driver
            .block_on(
                self.core
                    .account()
                    .connection(self.computer.clone(), binding)
                    .connect(),
            )
            .expect("connect");
    }
    fn link(&self, view: &AccountView) -> cc_app::api::ConnectionView {
        view.connections
            .iter()
            .find(|c| c.computer_id == self.computer)
            .cloned()
            .expect("link")
    }
    fn find(&self, binding: u64) {
        self.driver
            .block_on(self.core.account().find_computers(binding))
            .expect("find");
    }
    fn lifecycle(&self, state: AppLifecycle) {
        self.driver
            .block_on(self.core.account().app_lifecycle(state))
            .expect("lifecycle");
    }
    fn relay(&self) -> std::result::Result<(), String> {
        self.driver
            .block_on(self.core.transport_bridge().computers())
            .map(|_| ())
            .map_err(|e| e.code)
    }
    fn opens(&self) -> usize {
        self.relays.opens.load(Ordering::SeqCst)
    }
    /// Waits until exactly `n` relay opens started. Opens run one at a
    /// time, so one still waiting on its step holds off every later one.
    fn until_opened(&self, n: usize) {
        for _ in 0..250 {
            if self.opens() >= n {
                assert_eq!(self.opens(), n, "more relay opens than expected");
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("the relay never opened {n} times");
    }
    fn attempts(&self) -> usize {
        self.relays.attempts.load(Ordering::SeqCst)
    }
    fn tokens(&self) -> usize {
        self.tokens.load(Ordering::SeqCst)
    }
}

#[test]
fn only_a_step_of_the_persons_recovers_from_a_replacement() {
    let f = fixture("explicit", vec![Open::Replace]);
    let binding = f.sign_in("acct-1", true);
    let view = f.settled("acct-1");
    assert!(view.error.is_some(), "the replacement is reported");
    assert_eq!((f.opens(), f.tokens()), (1, 1));

    // The discovery backoff would have retried by now.
    let refused = f.attempts();
    std::thread::sleep(PAST_BACKOFF);
    assert_eq!(f.attempts(), refused, "no automatic retry is scheduled");
    // Back from the background within the grace: a relay recheck.
    f.lifecycle(AppLifecycle::Hidden);
    f.lifecycle(AppLifecycle::Resumed);
    // The same account restoring again binds nothing new.
    f.sign_in("acct-1", false);
    let view = f.settled("acct-1");
    assert!(view.error.is_some(), "still replaced");
    assert_eq!(
        (f.opens(), f.tokens()),
        (1, 1),
        "nothing automatic reopened the relay or fetched a token"
    );

    // Try again.
    f.find(binding);
    let view = f.settled("acct-1");
    assert_eq!(view.error, None);
    assert!(view.discovered);
    assert_eq!((f.opens(), f.tokens()), (2, 2));
}

#[test]
fn another_account_recovers_from_a_replacement() {
    let f = fixture("rebind", vec![Open::Replace]);
    f.sign_in("acct-1", false);
    assert_eq!(f.relay(), Err("relay_replaced".into()));
    f.sign_in("acct-2", false);
    assert_eq!(f.relay(), Ok(()));
    assert_eq!(f.opens(), 2);
}

#[test]
fn a_refusal_from_before_a_retry_is_not_terminal() {
    let (go, late) = oneshot::channel();
    let f = fixture("stale", vec![Open::LateRefusal(late)]);
    let binding = f.sign_in("acct-1", true);
    // The restore's discovery is waiting for the relay. Meanwhile the
    // person reconnects the computer, and only then does the refusal from
    // before that arrive.
    assert!(f.view("acct-1").finding);
    // The discovery must have taken the open: a connect that opened first
    // would get the refusal itself, after the person's step, which is a
    // new replacement.
    f.until_opened(1);
    f.driver
        .block_on(
            f.core
                .account()
                .connection(f.computer.clone(), binding)
                .connect(),
        )
        .expect("connect");
    go.send(()).expect("refusal delivered");
    let view = f.settled("acct-1");
    assert_eq!(view.error, None, "not reported as replaced");
    // The connect opened the relay after the refusal; the scripted relay
    // lists no computers, so the connect itself fails, but not as replaced.
    assert_eq!(f.opens(), 2);
    let link = view
        .connections
        .iter()
        .find(|c| c.computer_id == f.computer)
        .expect("link");
    assert!(!link.recovery_expired, "{:?}", link.error);
}

#[test]
fn a_refused_tap_keeps_the_replacement() {
    let f = fixture("refused-tap", vec![Open::Replace]);
    let binding = f.sign_in("acct-1", true);
    f.settled("acct-1");
    assert_eq!(f.opens(), 1);
    // The relay lists no computers now: the tap is refused.
    f.driver
        .block_on(f.core.account().connect(f.computer.clone(), binding))
        .expect("tap");
    assert!(
        f.relays.replaced.load(Ordering::SeqCst),
        "the connector stays replaced"
    );
    // So an automatic path still finds it replaced.
    f.lifecycle(AppLifecycle::Hidden);
    f.lifecycle(AppLifecycle::Resumed);
    f.settled("acct-1");
    assert!(f.relays.replaced.load(Ordering::SeqCst), "still replaced");
    assert_eq!((f.opens(), f.tokens()), (1, 1));
}

#[test]
fn a_reconnect_that_cannot_start_keeps_the_replacement() {
    let f = fixture("refused-reconnect", vec![Open::Replace]);
    let binding = f.sign_in("acct-1", true);
    f.settled("acct-1");
    assert_eq!(f.opens(), 1);
    // The saved computer was never connected in this session, so a
    // reconnect of it starts nothing.
    f.driver
        .block_on(
            f.core
                .account()
                .connection(f.computer.clone(), binding)
                .reconnect(),
        )
        .expect("reconnect");
    assert!(
        f.relays.replaced.load(Ordering::SeqCst),
        "the connector stays replaced"
    );
    // So an automatic path still finds it replaced.
    f.lifecycle(AppLifecycle::Hidden);
    f.lifecycle(AppLifecycle::Resumed);
    f.settled("acct-1");
    assert!(f.relays.replaced.load(Ordering::SeqCst), "still replaced");
    assert_eq!((f.opens(), f.tokens()), (1, 1));
}

#[test]
fn a_connect_retried_while_a_refused_one_ran_starts_again() {
    let (go, late) = oneshot::channel();
    let f = fixture("stale-connect", vec![Open::LateRefusal(late)]);
    let binding = f.sign_in("acct-1", false);
    // The person connects; the connect waits for the relay.
    f.connect_link(binding);
    assert!(f.link(&f.view("acct-1")).phase.busy());
    // They connect again while it runs, and only then does the refusal
    // from before that arrive.
    f.connect_link(binding);
    go.send(()).expect("refusal delivered");
    let view = f.settled("acct-1");
    let link = f.link(&view);
    assert!(!link.recovery_expired, "not terminal: {:?}", link.error);
    // The retried connect opened the relay again; the scripted relay lists
    // no computers, so it fails, but not as replaced.
    assert_eq!(f.opens(), 2, "the retried connect ran");
    assert_eq!(view.error, None);
}
