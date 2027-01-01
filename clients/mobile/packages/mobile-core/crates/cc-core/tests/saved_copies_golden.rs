use base64::{Engine, engine::general_purpose::STANDARD};
use cc_app::api::{
    AccountView, ChatFailureKind, ChatFrame, ChatIntent, ChatOutcome, ChatRefView, ChatSettled,
    ChatsService, Core, FeedFrame, LinkPhase, MessageStatus, OverviewService, OverviewView,
    RecentAttention, RecentOrderKey, VisualHeightView, VisualOutcome, VisualOwnerView,
    VisualProblem, VisualRefView, WorktreeStatus,
};
use cc_app::ports::{
    AuthPort, AuthSession, BoxFuture, CachedRecord, Command, Emit, Notice, Notify, PeerSession,
    RelayConnector, RelayPort, Responder, SessionEnd, SignInStep,
};
use cc_protocol::{FailureKind, Result, RpcFailure, rpc, secure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc;

const ORIGIN: &str = "https://app.canopy.invalid";
const ACCOUNT: &str = "acct-saved";
const PROJECT: &str = "proj-1";
const WORKTREE: &str = "wt-1";
const CHAT: &str = "chat-1";
const MESSAGES: usize = 40;
const COWORK: &str = "cowork-1";
const COWORK_CHATS: usize = 5000;
const RECENT_LIMIT: usize = 30;
#[derive(Clone, Copy, PartialEq)]
enum Cowork {
    None,
    Many,
    AllWaiting,
}
#[derive(Default)]
struct Sends {
    ids: Mutex<Vec<String>>,
    answers: Mutex<VecDeque<Result<Value>>>,
}

type Ranges = Box<dyn Fn(&Value) -> Result<Value> + Send>;
#[derive(Clone)]
struct Desk {
    public: String,
    id: String,
    tag: &'static str,
    project: String,
    snapshot_fails: bool,
    cowork: Cowork,
    sends: Arc<Sends>,
    visual: Arc<Mutex<Option<Ranges>>>,
    unanswered: Arc<Mutex<Option<Vec<Responder>>>>,
}

impl Desk {
    fn new(seed: u8, tag: &'static str) -> Self {
        let public = secure::encode(&[seed; 32]);
        let id = secure::device_id(&public).expect("device id");
        Self {
            public,
            id,
            tag,
            project: format!("{tag} project"),
            snapshot_fails: false,
            cowork: Cowork::None,
            sends: Arc::default(),
            visual: Arc::default(),
            unanswered: Arc::default(),
        }
    }
    fn answers_next(&self, answer: Result<Value>) {
        self.sends
            .answers
            .lock()
            .expect("answers")
            .push_back(answer);
    }
    fn sent_ids(&self) -> Vec<String> {
        self.sends.ids.lock().expect("ids").clone()
    }
    fn with_cowork(self, cowork: Cowork) -> Self {
        Self { cowork, ..self }
    }
    fn cowork_chats(&self) -> Vec<Value> {
        let count = match self.cowork {
            Cowork::None => 0,
            Cowork::Many | Cowork::AllWaiting => COWORK_CHATS,
        };
        (0..count)
            .map(|i| {
                let waiting = self.cowork == Cowork::AllWaiting || i % 997 == 0;
                json!({"localId": format!("{:08x}-0000-4000-8000-{i:012x}", i),
                    "projectLocalId": COWORK,
                    "title": format!("{} Cowork chat {i}", self.tag),
                    "workEntryId": format!("{:08x}-1111-4000-8000-{i:012x}", i),
                    "workEntryNotificationSpaceId": format!("{:08x}-2222-4000-8000-{i:012x}", i),
                    "archived": self.cowork == Cowork::Many && i % 3 != 0,
                    "lastMessageAt": format!("2026-12-{:02}T{:02}:{:02}:00.000Z",
                        1 + i / 1440 % 28, i / 60 % 24, i % 60),
                    "hasUnread": i % 11 == 0,
                    "awaitingApproval": waiting})
            })
            .collect()
    }
    fn renamed_without_recents(&self) -> Self {
        Self {
            project: format!("{} project, renamed", self.tag),
            snapshot_fails: true,
            ..self.clone()
        }
    }
    fn peer(&self) -> Value {
        json!({"deviceId": self.id, "publicKey": self.public, "name": self.tag,
            "platform": "darwin", "kind": "desktop", "acceptsRemoteControl": true})
    }
    fn answer(&self, method: &str, params: &Value) -> Result<Value> {
        if method == "session.hello" {
            return Ok(
                json!({"version": {"protocolVersion": 7, "appVersion": "test"}, "name": self.tag}),
            );
        }
        let tag = self.tag;
        let channel = params["channel"].as_str().unwrap_or_default();
        if self.snapshot_fails && channel == "desktop:session-snapshot" {
            return Err(RpcFailure::new("snapshot_unavailable"));
        }
        if channel == "chat:send-message" {
            let id = params["args"][0]["userMessageId"].as_str().expect("an id");
            self.sends.ids.lock().expect("ids").push(id.to_owned());
            let next = self.sends.answers.lock().expect("answers").pop_front();
            return next.unwrap_or_else(|| Ok(json!({"disposition": "dispatched"})));
        }
        if channel == "chat:read-visual" {
            let answer = self.visual.lock().expect("visual");
            return answer.as_ref().expect("an answer")(&params["args"]);
        }
        Ok(match channel {
            "projects:load" => json!({"items": [{"id": PROJECT, "name": self.project,
                "type": "single-repo",
                "worktrees": [{"id": WORKTREE, "branchName": format!("{tag}-branch")}]}]}),
            "desktop:session-snapshot" => json!({
                "workspaces": [{"localId": PROJECT, "name": format!("{tag} project")},
                    {"localId": COWORK, "name": format!("{tag} Cowork"), "type": "cowork"}],
                "worktrees": [{"localId": WORKTREE, "workspaceLocalId": PROJECT,
                    "branch": format!("{tag}-branch")}],
                "chatSummaries": [{"chatId": CHAT, "scope": "worktree",
                    "title": format!("{tag} chat"), "workspaceLocalId": PROJECT,
                    "worktreeLocalId": WORKTREE, "lastMessageAt": "2026-12-12T10:00:00.000Z"}],
                "standaloneChats": self.cowork_chats(),
            }),
            "chat:get-state" => json!({"revision": 1,
                "tabsFile": {"tabs": [{"id": CHAT, "title": format!("{tag} chat")}]},
                "runtimeByChatId": {CHAT: {"status": "streaming"}}}),
            "chat:get-transcript-page" => json!({"transcriptRevision": 1, "before": null,
                "totalMessages": MESSAGES,
                "messages": (0..MESSAGES).map(|i| json!({"id": format!("m{i}"),
                    "role": if i % 2 == 0 { "user" } else { "assistant" },
                    "isStreaming": i + 1 == MESSAGES,
                    "blocks": [{"type": "text", "text": format!("{tag} message {i}")}]}))
                    .collect::<Vec<_>>()}),
            "chat-search:catalog" => json!({"entries": []}),
            "chat-project:list" => json!({"projects": []}),
            _ => Value::Null,
        })
    }
}

struct Relays {
    desks: Vec<Desk>,
    online: bool,
}

impl RelayConnector for Relays {
    fn open<'a>(
        &'a self,
        _token: &'a Value,
        _seed: [u8; 32],
        _name: &'a str,
        _platform: &'a str,
        notify: Notify,
    ) -> BoxFuture<'a, Result<Arc<dyn RelayPort>>> {
        let relay: Arc<dyn RelayPort> = Arc::new(Relay {
            desks: if self.online {
                self.desks.clone()
            } else {
                Vec::new()
            },
            notify,
            closed: AtomicBool::new(false),
        });
        Box::pin(async move { Ok(relay) })
    }
    fn usable(&self) -> Result<()> {
        Ok(())
    }
    fn rearm(&self) {}
}

struct Relay {
    desks: Vec<Desk>,
    notify: Notify,
    closed: AtomicBool,
}

impl Relay {
    fn desk(&self, id: &str) -> Option<&Desk> {
        self.desks.iter().find(|d| d.id == id)
    }
}

impl RelayPort for Relay {
    fn alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }
    fn announce(&self) -> bool {
        (self.notify)(Notice::Opened(self.peers()));
        self.alive()
    }
    fn peers(&self) -> Vec<Value> {
        self.desks.iter().map(Desk::peer).collect()
    }
    fn peer(&self, id: &str) -> Option<Value> {
        self.desk(id).map(Desk::peer)
    }
    fn open_session(
        &self,
        peer: &str,
        _public: &str,
        _seed: [u8; 32],
        emit: Emit,
    ) -> Result<Box<dyn PeerSession>> {
        let desk = self
            .desk(peer)
            .cloned()
            .ok_or_else(|| RpcFailure::new("peer_offline"))?;
        Ok(Box::new(Session { desk, emit }))
    }
    fn close(&self, reason: &str) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            (self.notify)(Notice::Closed {
                reason: reason.to_owned(),
                cause: "closed_by_device".into(),
            });
        }
    }
    fn probe(&self, _limit: Duration) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}
struct Session {
    desk: Desk,
    emit: Emit,
}

impl PeerSession for Session {
    fn set_visible(&mut self, _visible: bool) {}
    fn fail(&mut self, _code: &'static str, _reason: &str) {}
    fn establish<'a>(&'a mut self, _purpose: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async { Ok(String::new()) })
    }
    fn call<'a>(
        &'a mut self,
        method: &'a str,
        params: Value,
        _limit: Duration,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move { self.desk.answer(method, &params) })
    }
    fn close(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
    fn run(
        self: Box<Self>,
        version: u64,
        mut commands: mpsc::UnboundedReceiver<Command>,
    ) -> BoxFuture<'static, SessionEnd> {
        Box::pin(async move {
            let ended = loop {
                match commands.recv().await {
                    None => break "closed",
                    Some(Command::Request {
                        method,
                        params,
                        reply,
                        ..
                    }) => {
                        if params["channel"] == "chat:read-visual"
                            && let Some(unanswered) =
                                self.desk.unanswered.lock().expect("unanswered").as_mut()
                        {
                            unanswered.push(reply);
                            continue;
                        }
                        reply.send(self.desk.answer(&method, &params));
                    }
                    Some(Command::HostInfo { reply }) => {
                        let hello = rpc::hello_params(version);
                        reply.send(self.desk.answer("session.hello", &hello));
                    }
                    Some(Command::Visible(_) | Command::Preview { .. }) => {}
                    Some(Command::Close { code, .. }) => break code,
                }
            };
            (self.emit)(json!({"event": "closed", "computerId": self.desk.id,
                "code": ended, "reason": rpc::LOCAL_CLOSE}));
            SessionEnd {
                code: ended,
                reason: rpc::LOCAL_CLOSE.into(),
            }
        })
    }
}
struct Auth {
    hosted: Arc<dyn AuthPort>,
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
        Box::pin(async { Ok(json!({"token": "relay-token", "relayUrl": "wss://relay.invalid"})) })
    }
    fn http_request<'a>(&'a self, request: &'a Value) -> BoxFuture<'a, Result<Value>> {
        self.hosted.http_request(request)
    }
    fn cleanup_legacy_key<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Result<Value>> {
        self.hosted.cleanup_legacy_key(account)
    }
}

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "cc-saved-copies-{}-{nanos}-{n}",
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

struct Phone {
    core: Core,
    driver: tokio::runtime::Runtime,
    desks: Vec<Desk>,
    store: PathBuf,
}

impl Phone {
    fn open(dir: &Path, desks: &[Desk], online: bool) -> Self {
        let connectors = cc_infra::open(
            ORIGIN,
            dir.join("core.sqlite").to_str().expect("path"),
            &secure::encode(&[0x11; 32]),
            None,
            None,
        )
        .expect("connectors");
        for desk in desks {
            connectors
                .store
                .remember_pin(&desk.id, &desk.public)
                .expect("pin");
        }
        let auth: Arc<dyn AuthPort> = Arc::new(Auth {
            hosted: connectors.auth,
        });
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("runtime");
        let core = cc_app::ports::assemble(cc_app::ports::Assembly {
            runtime,
            auth,
            store: connectors.store,
            relays: Arc::new(Relays {
                desks: desks.to_vec(),
                online,
            }),
            origin: ORIGIN.into(),
            device_name: "Golden Phone".into(),
            platform: "linux".into(),
        });
        let driver = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("driver");
        Self {
            core,
            driver,
            desks: desks.to_vec(),
            store: dir.join("core.sqlite"),
        }
    }
    fn record(&self, desk: &Desk, kind: CachedRecord) -> Option<Value> {
        let store = cc_infra::Store::open(
            self.store.to_str().expect("path"),
            [0x11; 32],
            format!("{ORIGIN}/"),
        )
        .expect("store");
        store.cached(ACCOUNT, &desk.id, kind).expect("read")
    }
    fn sign_in(&self) -> AccountView {
        self.driver
            .block_on(
                self.core
                    .auth()
                    .adopt("app-token".into(), None, Some(ACCOUNT.into())),
            )
            .expect("adopt");
        let computers: Vec<Value> = self
            .desks
            .iter()
            .map(|d| json!({"id": d.id, "name": d.tag, "reconnect": true}))
            .collect();
        let record = json!({"version": 1, "accountId": ACCOUNT, "origin": ORIGIN,
            "computers": computers, "selectedId": self.desks[0].id,
            "credential": null, "creatingCredential": false});
        self.driver
            .block_on(
                self.core
                    .transport_bridge()
                    .save_computers(record.to_string(), true),
            )
            .expect("save");
        self.view()
    }

    fn view(&self) -> AccountView {
        self.driver
            .block_on(self.core.account().restore(ACCOUNT.into()))
            .expect("restore")
    }
    fn await_connected(&self) {
        until("both computers connect", || {
            let view = self.view();
            self.desks.iter().all(|desk| {
                view.connections
                    .iter()
                    .any(|c| c.computer_id == desk.id && c.phase == LinkPhase::Connected)
            })
        });
    }
    fn first_overview(&self, desk: &Desk) -> OverviewView {
        let overview = self
            .core
            .account()
            .overview(desk.id.clone(), "en-US".into())
            .expect("overview");
        let view = self
            .driver
            .block_on(async { overview.watch().next().await })
            .expect("view");
        self.driver.block_on(overview.close()).expect("close");
        view
    }
    fn read_overview(&self, desk: &Desk) -> OverviewView {
        let overview = self
            .core
            .account()
            .overview(desk.id.clone(), "en-US".into())
            .expect("overview");
        self.driver
            .block_on(overview.watch_overview())
            .expect("watch");
        let mut view = None;
        until("the live overview settles", || {
            let current = self
                .driver
                .block_on(async { overview.watch().next().await })
                .expect("view");
            let settled = !current.loading && (desk.snapshot_fails || current.has_recents);
            view = Some(current);
            settled
        });
        let view = view.expect("a view");
        assert!(view.error.is_none(), "{:?}", view.error);
        assert!(view.has_inventory, "live roster");
        assert_eq!(view.saved, desk.snapshot_fails);
        until("the overview is saved", || {
            self.record(desk, CachedRecord::Overview)
                .is_some_and(|record| {
                    let recents = !record["recents"].is_null();
                    record["projects"][0]["name"] == desk.project.as_str()
                        && (desk.snapshot_fails || recents == (desk.cowork != Cowork::AllWaiting))
                })
        });
        self.driver.block_on(overview.close()).expect("close");
        view
    }
    fn open_chat(&self, desk: &Desk) -> ChatsService {
        let chats = self.core.account().chats(desk.id.clone()).expect("chats");
        self.settle(
            &chats,
            ChatIntent::SetConnected {
                connected: true,
                generation: 1,
            },
        );
        let opened = self.settle(
            &chats,
            ChatIntent::Open {
                chat: chat_ref(desk),
                generation: 2,
            },
        );
        assert!(opened.failure.is_none(), "{:?}", opened.failure);
        chats
    }
    fn send(&self, chats: &ChatsService, text: &str, retry: bool) -> (ChatSettled, ChatFrame) {
        let settled = self.settle(
            chats,
            ChatIntent::Send {
                chat: None,
                text: text.into(),
                retry,
                dictated: false,
                attachment_paths: Vec::new(),
            },
        );
        let frame = self
            .driver
            .block_on(async { chats.watch().next().await })
            .expect("frame");
        (settled, frame)
    }
    fn read_chat(&self, desk: &Desk) {
        let chats = self.core.account().chats(desk.id.clone()).expect("chats");
        self.settle(
            &chats,
            ChatIntent::SetConnected {
                connected: true,
                generation: 1,
            },
        );
        let settled = self.settle(
            &chats,
            ChatIntent::Open {
                chat: chat_ref(desk),
                generation: 2,
            },
        );
        assert!(settled.failure.is_none(), "{:?}", settled.failure);
        self.settle(
            &chats,
            ChatIntent::Leave {
                expected: None,
                generation: 3,
            },
        );
        self.settle(&chats, ChatIntent::Close);
        until("the chat is saved", || {
            self.record(desk, CachedRecord::Transcripts).is_some()
        });
    }

    fn settle(&self, chats: &ChatsService, intent: ChatIntent) -> cc_app::api::ChatSettled {
        let ticket = chats.request(intent);
        self.driver
            .block_on(chats.settled(ticket))
            .expect("settled")
    }

    fn saved_chat(&self, desk: &Desk) -> Option<(ChatRefView, FeedFrame)> {
        let chats = self.core.account().chats(desk.id.clone()).expect("chats");
        let key = format!("{PROJECT}/{WORKTREE}/{CHAT}");
        let saved = chats.saved_transcript(key, true).map(|s| (s.chat, s.feed));
        chats.send(ChatIntent::Close);
        saved
    }

    fn sign_out(&self) {
        self.driver
            .block_on(self.core.auth().forget())
            .expect("sign out");
    }

    fn close(self) {
        self.driver.block_on(self.core.close());
    }
}

fn chat_ref(desk: &Desk) -> ChatRefView {
    ChatRefView {
        project_id: PROJECT.into(),
        worktree_id: WORKTREE.into(),
        id: CHAT.into(),
        title: format!("{} chat", desk.tag),
    }
}

fn texts(feed: &FeedFrame) -> Vec<String> {
    feed.messages.iter().map(|m| m.text.clone()).collect()
}

fn until(what: &str, mut ready: impl FnMut() -> bool) {
    for _ in 0..250 {
        if ready() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("{what}: never happened");
}
fn keys(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value
        .as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    keys.sort();
    keys
}

fn project_names(view: &OverviewView) -> Vec<String> {
    view.projects.iter().map(|p| p.name.clone()).collect()
}
fn shown_recents(view: &OverviewView) -> Vec<String> {
    let chats: Vec<_> = view.recents.iter().flat_map(|r| &r.chats).collect();
    let keys = chats
        .iter()
        .map(|c| RecentOrderKey {
            activity_at_ms: c.activity_at_ms,
            needs_you: c.attention == RecentAttention::AwaitingAnswer,
        })
        .collect();
    OverviewService::recent_order(vec![keys], RECENT_LIMIT)
        .into_iter()
        .map(|i| chats[i].chat.title.clone())
        .collect()
}

fn recent_titles(view: &OverviewView) -> Vec<String> {
    view.recents
        .iter()
        .flat_map(|r| &r.chats)
        .map(|c| c.chat.title.clone())
        .collect()
}

#[test]
fn a_restart_shows_each_computers_saved_copy_until_sign_out() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio"), Desk::new(9, "Laptop")];

    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    for desk in &desks {
        phone.read_overview(desk);
        phone.read_chat(desk);
    }
    phone.close();

    let phone = Phone::open(&dir.0, &desks, false);
    phone.sign_in();
    for desk in &desks {
        let view = phone.first_overview(desk);
        assert!(view.saved, "{}: the first view is the saved copy", desk.tag);
        assert!(view.has_inventory);
        assert_eq!(project_names(&view), [format!("{} project", desk.tag)]);
        assert_eq!(
            view.worktrees
                .iter()
                .map(|w| w.key.clone())
                .collect::<Vec<_>>(),
            [format!("{PROJECT}/{WORKTREE}")]
        );
        assert!(view.has_recents);
        assert_eq!(recent_titles(&view), [format!("{} chat", desk.tag)]);
        let chats = &view.worktrees[0].chats;
        assert_eq!(
            chats.status,
            WorktreeStatus::Idle,
            "{}: nothing working",
            desk.tag
        );
        assert!(!chats.is_streaming && chats.working_chats.is_empty());

        let (chat, feed) = phone.saved_chat(desk).expect("a saved chat");
        assert_eq!(chat, chat_ref(desk));
        let newest: Vec<String> = (MESSAGES - 30..MESSAGES)
            .map(|i| format!("{} message {i}", desk.tag))
            .collect();
        assert_eq!(
            texts(&feed),
            newest,
            "{}: its own 30 newest messages",
            desk.tag
        );
        assert!(
            feed.messages
                .iter()
                .all(|m| m.status == MessageStatus::Complete),
            "{}: no saved message is still streaming",
            desk.tag
        );

        let record = phone.record(desk, CachedRecord::Overview).expect("saved");
        assert_eq!(
            keys(&record),
            ["codeProjectIds", "projects", "recents", "v", "worktrees"]
        );
        assert_eq!(
            keys(&record["projects"][0]),
            [
                "always_show",
                "color",
                "id",
                "kind",
                "name",
                "order",
                "owner",
                "temporary"
            ]
        );
        assert_eq!(
            keys(&record["worktrees"][0]),
            [
                "base_row",
                "chats",
                "hidden",
                "id",
                "instance",
                "name",
                "order",
                "pipeline_status",
                "project_id",
                "project_name",
                "saved_status"
            ]
        );
    }

    phone.close();

    let renamed: Vec<Desk> = desks.iter().map(Desk::renamed_without_recents).collect();
    let phone = Phone::open(&dir.0, &renamed, true);
    phone.sign_in();
    phone.await_connected();
    for desk in &renamed {
        phone.read_overview(desk);
    }
    phone.close();
    let phone = Phone::open(&dir.0, &desks, false);
    phone.sign_in();
    for desk in &renamed {
        let view = phone.first_overview(desk);
        assert_eq!(project_names(&view), std::slice::from_ref(&desk.project));
        assert_eq!(
            recent_titles(&view),
            [format!("{} chat", desk.tag)],
            "{}: the saved Recents outlive a failed Recents read",
            desk.tag
        );
    }

    phone.sign_out();
    phone.sign_in();
    for desk in &desks {
        let view = phone.first_overview(desk);
        assert!(!view.saved && view.projects.is_empty() && !view.has_recents);
        assert!(phone.saved_chat(desk).is_none());
    }
    phone.close();
}

#[test]
fn a_computer_with_thousands_of_cowork_chats_keeps_its_saved_copy() {
    let dir = TempDir::new();
    let desks = [
        Desk::new(7, "Studio").with_cowork(Cowork::Many),
        Desk::new(9, "Laptop").with_cowork(Cowork::AllWaiting),
    ];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let live: Vec<OverviewView> = desks.iter().map(|d| phone.read_overview(d)).collect();
    phone.close();

    let phone = Phone::open(&dir.0, &desks, false);
    phone.sign_in();

    let (busy, live_busy) = (&desks[0], &live[0]);
    let view = phone.first_overview(busy);
    assert!(
        view.saved && view.has_recents,
        "the saved copy and its Recents"
    );
    assert_eq!(project_names(&view), std::slice::from_ref(&busy.project));
    let shown = shown_recents(live_busy);
    assert_eq!(shown.len(), RECENT_LIMIT);
    assert_eq!(shown_recents(&view), shown, "the live Recent's top rows");
    let record = phone.record(busy, CachedRecord::Overview).expect("saved");
    let kept = record["recents"]["standalone_chats"]
        .as_array()
        .expect("Cowork chats");
    assert!(
        kept.iter().all(|c| c["archived"] != json!(true)),
        "no archived chat is kept"
    );
    assert!(kept.len() < COWORK_CHATS / 10, "{} kept", kept.len());

    let waiting = &desks[1];
    let view = phone.first_overview(waiting);
    assert!(view.saved && !view.has_recents);
    assert_eq!(project_names(&view), std::slice::from_ref(&waiting.project));
    phone.close();
}
fn refusal(code: &str, message: &str) -> Result<Value> {
    Err(rpc::refusal(&json!({"code": code, "message": message})))
}

const NOT_SENT: &str = "external.chat_message_not_sent";
const NOT_SENT_COPY: &str =
    "Your message was not sent. It is not in this chat. Send it as a new message.";
const ACCEPTED: Option<ChatOutcome> = Some(ChatOutcome::Sent { accepted: true });
const UNCERTAIN: Option<ChatOutcome> = Some(ChatOutcome::Sent { accepted: false });
fn assert_let_go(settled: &ChatSettled, frame: &ChatFrame, desk: &Desk, draft: &str) {
    let failure = settled.failure.as_ref().expect("a refusal");
    assert_eq!(failure.kind, ChatFailureKind::Refused);
    assert_eq!(failure.code.as_deref(), Some(NOT_SENT));
    assert_eq!(settled.outcome, None);
    assert_eq!(failure.message, NOT_SENT_COPY);
    assert_eq!(frame.error.as_deref(), Some(NOT_SENT_COPY));
    assert_eq!(frame.pending_send, None);
    assert!(!frame.sending);
    let key = format!("{PROJECT}/{WORKTREE}/{CHAT}");
    assert!(
        frame.drafts.iter().any(|d| d.key == key && d.text == draft),
        "{}: the draft is kept",
        desk.tag
    );
}

#[test]
fn a_message_the_computer_did_not_send_goes_again_as_a_new_one() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio")];
    let desk = &desks[0];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let chats = phone.open_chat(desk);
    let draft = |text: &str, seq| {
        phone.settle(
            &chats,
            ChatIntent::SetDraft {
                chat: chat_ref(desk),
                text: text.into(),
                seq,
            },
        );
    };

    draft("Do it", 1);
    desk.answers_next(refusal(NOT_SENT, NOT_SENT_COPY));
    let (settled, frame) = phone.send(&chats, "Do it", false);
    assert_let_go(&settled, &frame, desk, "Do it");
    let (settled, frame) = phone.send(&chats, "Do it", false);
    assert_eq!(settled.failure, None);
    assert_eq!(settled.outcome, ACCEPTED);
    assert_eq!(frame.pending_send, None);
    let ids = desk.sent_ids();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1], "a new message has its own id");

    draft("And this", 2);
    desk.answers_next(Err(rpc::ended("session_ended")));
    let (settled, frame) = phone.send(&chats, "And this", false);
    assert_eq!(settled.outcome, UNCERTAIN);
    assert!(frame.pending_send.is_some());
    desk.answers_next(refusal(NOT_SENT, NOT_SENT_COPY));
    let (settled, frame) = phone.send(&chats, "And this", true);
    assert_let_go(&settled, &frame, desk, "And this");
    assert_eq!(phone.send(&chats, "And this", false).0.outcome, ACCEPTED);
    let ids = desk.sent_ids();
    assert_eq!(ids.len(), 5);
    assert_eq!(ids[2], ids[3], "the retry is the same message");
    assert_ne!(ids[3], ids[4]);

    phone.settle(&chats, ChatIntent::Close);
    phone.close();
}

#[test]
fn a_message_refused_over_a_saved_secret_keeps_its_text() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio")];
    let desk = &desks[0];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let chats = phone.open_chat(desk);
    let text = "Deploy with the saved key";
    phone.settle(
        &chats,
        ChatIntent::SetDraft {
            chat: chat_ref(desk),
            text: text.into(),
            seq: 1,
        },
    );
    let reason = "Couldn't send your message. This chat can't run in the background service yet.";
    desk.answers_next(refusal("external.service_unavailable", reason));
    let (settled, frame) = phone.send(&chats, text, false);
    assert_ne!(settled.outcome, ACCEPTED);
    assert!(frame.error.is_some_and(|shown| shown.contains(reason)));
    let key = format!("{PROJECT}/{WORKTREE}/{CHAT}");
    assert!(
        frame.drafts.iter().any(|d| d.key == key && d.text == text),
        "the draft is kept"
    );
    phone.settle(&chats, ChatIntent::Close);
    phone.close();
}

#[test]
fn a_message_that_may_have_been_sent_keeps_its_id() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio")];
    let desk = &desks[0];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let chats = phone.open_chat(desk);

    let unknown = "The outcome is unknown.";
    for (what, answer) in [
        ("an unknown outcome", refusal("app.unexpected", unknown)),
        (
            "nobody can say",
            refusal("external.chat_message_delivery_unknown", unknown),
        ),
        (
            "saved and not sent",
            refusal("external.chat_message_saved_not_sent", "Saved."),
        ),
        ("refused input", refusal("input.not_accepted", "No.")),
        (
            "a refusal with no code",
            Err(rpc::refusal(&json!({"message": "No."}))),
        ),
        ("a lost link", Err(rpc::ended("session_ended"))),
        ("a request that never left", Err(rpc::not_sent())),
        (
            "no answer in time",
            Err(RpcFailure::of(
                FailureKind::Timeout,
                "timeout",
                rpc::NO_ANSWER,
            )),
        ),
    ] {
        let before = desk.sent_ids().len();
        desk.answers_next(answer);
        let (settled, frame) = phone.send(&chats, "Do it", false);
        assert_eq!(settled.failure, None, "{what}");
        assert_eq!(settled.outcome, UNCERTAIN, "{what}");
        let ids = desk.sent_ids();
        assert_eq!(ids.len(), before + 1, "{what}");
        let pending = frame.pending_send.expect(what);
        assert_eq!(pending.id, ids[before], "{what}");

        let (settled, _) = phone.send(&chats, "Do it", false);
        assert_eq!(settled.outcome, None, "{what}");
        assert!(settled.failure.is_some(), "{what}");
        assert_eq!(desk.sent_ids().len(), before + 1, "{what}");

        let (settled, frame) = phone.send(&chats, "Do it", true);
        assert_eq!(settled.outcome, ACCEPTED, "{what}");
        assert_eq!(frame.pending_send, None, "{what}");
        assert_eq!(desk.sent_ids()[before + 1], ids[before], "{what}");
    }

    phone.settle(&chats, ChatIntent::Close);
    phone.close();
}

const MIB: usize = 1024 * 1024;

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn visual_of(bytes: &[u8]) -> VisualRefView {
    VisualRefView {
        visual_id: "vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b".into(),
        byte_length: u32::try_from(bytes.len()).expect("length"),
        sha256: sha256(bytes),
        title: "Latency by region".into(),
        max_height: 480,
        heights: Some(vec![VisualHeightView {
            width: 340.0,
            height: 212.5,
        }]),
    }
}

fn ranges(bytes: Vec<u8>, change: impl Fn(&mut Value) + Send + 'static) -> Ranges {
    Box::new(move |args| {
        let at = |key: &str| usize::try_from(args[0][key].as_u64().expect(key)).expect(key);
        let (offset, end) = (at("offset"), bytes.len().min(at("offset") + at("limit")));
        let mut page = json!({"offset": offset, "length": end - offset,
            "byteLength": bytes.len(), "sha256": sha256(&bytes),
            "data": STANDARD.encode(&bytes[offset..end])});
        change(&mut page);
        Ok(page)
    })
}

fn visual_owner() -> VisualOwnerView {
    VisualOwnerView {
        project_id: PROJECT.into(),
        worktree_id: WORKTREE.into(),
        chat_id: CHAT.into(),
        message_id: "m1".into(),
        tool_use_id: "toolu_1".into(),
    }
}

fn read_visual(
    phone: &Phone,
    chats: &ChatsService,
    desk: &Desk,
    visual: VisualRefView,
    answer: Ranges,
) -> VisualOutcome {
    *desk.visual.lock().expect("visual") = Some(answer);
    phone
        .driver
        .block_on(chats.visuals().open(visual_owner(), visual).document())
        .expect("an outcome")
}

fn problem(problem: VisualProblem) -> VisualOutcome {
    VisualOutcome::Problem { problem }
}

#[test]
fn a_visual_is_handed_over_only_whole_and_as_its_reference_says() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio")];
    let desk = &desks[0];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let chats = phone.open_chat(desk);
    let read = |visual, answer| read_visual(&phone, &chats, desk, visual, answer);

    let html = format!("<p>é</p>{}", "x".repeat(2 * MIB + 9));
    let bytes = html.clone().into_bytes();
    let asked: Arc<Mutex<Vec<Value>>> = Arc::default();
    let (log, answer) = (asked.clone(), ranges(bytes.clone(), |_| {}));
    let whole = read(
        visual_of(&bytes),
        Box::new(move |args| {
            log.lock().expect("asked").push(args.clone());
            answer(args)
        }),
    );
    assert!(whole == VisualOutcome::Document { html }, "the whole page");
    let mut asked = asked.lock().expect("asked").clone();
    asked.sort_by_key(|args| args[0]["offset"].as_u64());
    let sha = sha256(&bytes);
    let expected: Vec<Value> = [(0, MIB), (MIB, MIB), (2 * MIB, bytes.len() - 2 * MIB)]
        .iter()
        .map(|&(offset, limit)| {
            json!([{"projectId": PROJECT, "worktreeId": WORKTREE, "chatId": CHAT,
                "messageId": "m1", "toolUseId": "toolu_1", "offset": offset, "limit": limit,
                "reference": {"version": 1, "artifactId": format!("sha256-v1-{sha}"),
                    "visualId": "vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b",
                    "byteLength": bytes.len(), "sha256": sha, "mediaType": "text/html",
                    "title": "Latency by region", "maxHeight": 480, "heights": [[340.0, 212.5]]}}])
        })
        .collect();
    assert_eq!(asked, expected);

    let page = b"<p>Hello</p>".to_vec();
    let mut other = page.clone();
    other[4] = b'J';
    let of_other_bytes = {
        let sha = sha256(&page);
        ranges(other, move |reply| reply["sha256"] = json!(sha))
    };
    let not_text = vec![0xff, 0xfe, 0x00];
    for (what, visual, answer) in [
        ("other bytes", visual_of(&page), of_other_bytes),
        (
            "a short range",
            visual_of(&page),
            ranges(page.clone(), |r| r["data"] = json!("PHA+")),
        ),
        (
            "another length",
            visual_of(&page),
            ranges(page.clone(), |r| r["byteLength"] = json!(11)),
        ),
        (
            "another hash",
            visual_of(&page),
            ranges(page.clone(), |r| r["sha256"] = json!("0".repeat(64))),
        ),
        (
            "another offset",
            visual_of(&page),
            ranges(page.clone(), |r| r["offset"] = json!(1)),
        ),
        (
            "no base64",
            visual_of(&page),
            ranges(page.clone(), |r| r["data"] = json!("<p>Hello</p>")),
        ),
        (
            "no text",
            visual_of(&not_text),
            ranges(not_text.clone(), |_| {}),
        ),
    ] {
        assert_eq!(
            read(visual, answer),
            problem(VisualProblem::Damaged),
            "{what}"
        );
    }

    let refused = |code: &'static str| -> Ranges { Box::new(move |_| refusal(code, "No.")) };
    assert_eq!(
        read(visual_of(&page), refused("remote_channel_unavailable")),
        problem(VisualProblem::OutdatedHost)
    );
    assert_eq!(
        read(visual_of(&page), refused("app.unexpected")),
        problem(VisualProblem::Unavailable)
    );
    assert_eq!(
        read(
            visual_of(&page),
            Box::new(|_| Err(rpc::ended("session_ended")))
        ),
        problem(VisualProblem::Offline)
    );
    phone.settle(&chats, ChatIntent::Close);
    phone.close();

    let phone = Phone::open(&dir.0, &desks, false);
    phone.sign_in();
    let chats = phone.core.account().chats(desk.id.clone()).expect("chats");
    assert_eq!(
        read_visual(&phone, &chats, desk, visual_of(&page), ranges(page, |_| {})),
        problem(VisualProblem::Offline)
    );
    phone.close();
}

#[test]
fn a_computer_is_asked_for_two_visuals_at_once_whichever_chat_shows_them() {
    let dir = TempDir::new();
    let desks = [Desk::new(7, "Studio")];
    let desk = &desks[0];
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    let task = phone.open_chat(desk);
    let orchestrator = phone
        .core
        .account()
        .orchestrator(desk.id.clone())
        .expect("orchestrator");
    *desk.unanswered.lock().expect("unanswered") = Some(Vec::new());
    let asked = || {
        let unanswered = desk.unanswered.lock().expect("unanswered");
        unanswered.as_ref().expect("held").len()
    };
    let page = b"<p>Hello</p>".to_vec();
    let open = |chats: &ChatsService| {
        let read = chats.visuals().open(visual_owner(), visual_of(&page));
        let reading = read.clone();
        (
            read,
            phone
                .driver
                .spawn(async move { reading.document().await.expect("an outcome") }),
        )
    };
    let pause = || {
        phone
            .driver
            .block_on(async { tokio::time::sleep(Duration::from_millis(200)).await });
    };

    let left = [open(&task), open(&task)];
    pause();
    until("the task chat asks for two", || asked() == 2);
    for (read, outcome) in left {
        read.stop();
        assert_eq!(
            phone.driver.block_on(outcome).expect("joined"),
            VisualOutcome::Stopped
        );
    }

    let shown = [
        open(&orchestrator.chats()),
        open(&orchestrator.chats()),
        open(&task),
    ];
    pause();
    assert_eq!(asked(), 2, "both places are still with the computer");

    let answer = ranges(page.clone(), |_| {});
    let args = json!([{"offset": 0, "limit": page.len()}]);
    let held = desk
        .unanswered
        .lock()
        .expect("unanswered")
        .replace(Vec::new());
    for reply in held.expect("held") {
        reply.send(answer(&args));
    }
    pause();
    until("two more are asked for", || asked() == 2);
    *desk.visual.lock().expect("visual") = Some(answer);
    let held = desk.unanswered.lock().expect("unanswered").take();
    for reply in held.expect("held") {
        reply.send(ranges(page.clone(), |_| {})(&args));
    }
    for (_, outcome) in shown {
        assert_eq!(
            phone.driver.block_on(outcome).expect("joined"),
            VisualOutcome::Document {
                html: "<p>Hello</p>".into()
            }
        );
    }

    phone.settle(&task, ChatIntent::Close);
    phone.close();
}
