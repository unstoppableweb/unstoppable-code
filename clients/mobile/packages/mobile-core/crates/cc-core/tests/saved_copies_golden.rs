//! Golden: Computer Connect saved copies (Rust), CAN-10068.
//!
//! The real core, store and hosted auth, with a scripted relay listing two
//! paired computers whose sessions answer the desktop reads in process.
//! The two computers name the same project, worktree and chat ids.
//!
//! - After the live overview and a chat were read, a core opened again on
//!   the same store with both computers offline shows each computer's own
//!   projects and Recents from the first view (marked saved), and each
//!   computer's saved chat with its own newest messages, at most 30. Nothing
//!   saved shows as still working or streaming, though both were when saved.
//! - The saved overview keeps its record shape; changing it needs a version
//!   bump (`cc-app::saved`).
//! - A later live session whose Recents read fails saves its new roster
//!   and keeps the saved Recents.
//! - Signing out deletes them: the next sign-in of the same account shows
//!   nothing saved.
//! - A computer with thousands of Cowork chats, over the saved overview's
//!   size cap, still has a saved copy: it keeps the Cowork chats Recent can
//!   show, so the saved Recent lists the live one's top rows. When even those
//!   are over the cap, the roster is saved without Recents.
use cc_app::api::{
    AccountView, ChatIntent, ChatRefView, ChatsService, Core, FeedFrame, LinkPhase, MessageStatus,
    OverviewService, OverviewView, RecentAttention, RecentOrderKey, WorktreeStatus,
};
use cc_app::ports::{
    AuthPort, AuthSession, BoxFuture, CachedRecord, Command, Emit, Notice, Notify, PeerSession,
    RelayConnector, RelayPort, SessionEnd, SignInStep,
};
use cc_protocol::{Result, RpcFailure, rpc, secure};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc;

const ORIGIN: &str = "https://app.canopy.invalid";
const ACCOUNT: &str = "acct-saved";
/// Both computers use these ids.
const PROJECT: &str = "proj-1";
const WORKTREE: &str = "wt-1";
const CHAT: &str = "chat-1";
/// More than the 30 newest messages a saved chat keeps.
const MESSAGES: usize = 40;
/// A busy computer's Cowork project.
const COWORK: &str = "cowork-1";
/// Enough Cowork chats that all of them are over the saved overview's
/// 1 MiB cap.
const COWORK_CHATS: usize = 5000;
/// The rows Home's Recent shows per computer (`recentChatsLimit`).
const RECENT_LIMIT: usize = 30;

/// Which Cowork chats a computer's snapshot lists.
#[derive(Clone, Copy, PartialEq)]
enum Cowork {
    None,
    /// [`COWORK_CHATS`] chats, most archived, a few waiting on the person.
    Many,
    /// [`COWORK_CHATS`] chats, none archived, every one waiting on the
    /// person.
    AllWaiting,
}

/// One scripted computer: its relay key and what its desktop answers.
#[derive(Clone)]
struct Desk {
    public: String,
    id: String,
    /// Distinguishes everything this computer shows.
    tag: &'static str,
    /// Names its one project.
    project: String,
    /// Its desktop refuses `desktop:session-snapshot`, so no Recents load.
    snapshot_fails: bool,
    cowork: Cowork,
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
        }
    }
    fn with_cowork(self, cowork: Cowork) -> Self {
        Self { cowork, ..self }
    }
    /// The snapshot's Cowork chats: ids as long as the desktop's, and newer
    /// with each index.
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
    /// The same computer after its project was renamed, unable to read its
    /// Recents.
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
                    // The newest reply is still streaming.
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

/// A session whose desktop answers every request at once.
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
                        reply.send(self.desk.answer(&method, &params));
                    }
                    Some(Command::HostInfo { reply }) => {
                        let hello = rpc::hello_params(version);
                        reply.send(self.desk.answer("session.hello", &hello));
                    }
                    Some(Command::Visible(_)) => {}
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

/// Hosted auth whose relay tokens reach no service.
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
        // Tests run in parallel, and the clock may not tell them apart.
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
    /// A core on the store in `dir`, with both computers paired and, when
    /// `online`, listed by the relay.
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

    /// What the store holds of `desk` now, read beside the open core.
    fn record(&self, desk: &Desk, kind: CachedRecord) -> Option<Value> {
        let store = cc_infra::Store::open(
            self.store.to_str().expect("path"),
            [0x11; 32],
            format!("{ORIGIN}/"),
        )
        .expect("store");
        store.cached(ACCOUNT, &desk.id, kind).expect("read")
    }

    /// Signs the account in and restores it with both computers saved.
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

    /// Waits until both computers connect. The sign-in's restore
    /// reconnects each saved computer on its own; a connect of one it
    /// already connected would start a second session, which the core
    /// refuses (`session_exists`) and marks failed, so none is sent here.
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

    /// The overview's first view.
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

    /// Reads the live overview, then waits until the saved copy names its
    /// project. Returns the live view.
    fn read_overview(&self, desk: &Desk) -> OverviewView {
        let overview = self
            .core
            .account()
            .overview(desk.id.clone(), "en-US".into())
            .expect("overview");
        self.driver
            .block_on(overview.watch_overview())
            .expect("watch");
        // An overview of a connected computer refreshes on its own as it
        // opens; `watch_overview` settles at once when that refresh already
        // runs, before its reads answer. The live view is the one after it.
        let mut view = None;
        until("the live overview settles", || {
            let current = self
                .driver
                .block_on(async { overview.watch().next().await })
                .expect("view");
            // Recents are read after the roster.
            let settled = !current.loading && (desk.snapshot_fails || current.has_recents);
            view = Some(current);
            settled
        });
        let view = view.expect("a view");
        assert!(view.error.is_none(), "{:?}", view.error);
        assert!(view.has_inventory, "live roster");
        // Without live Recents the saved ones stay on show.
        assert_eq!(view.saved, desk.snapshot_fails);
        until("the overview is saved", || {
            self.record(desk, CachedRecord::Overview)
                .is_some_and(|record| {
                    let recents = !record["recents"].is_null();
                    record["projects"][0]["name"] == desk.project.as_str()
                        && (desk.snapshot_fails
                            // Recents too large to save are left out.
                            || recents == (desk.cowork != Cowork::AllWaiting))
                })
        });
        self.driver.block_on(overview.close()).expect("close");
        view
    }

    /// Opens the chat live, then leaves it, which saves its tail.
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
        let saved = chats.saved_transcript(key).map(|s| (s.chat, s.feed));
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

/// An object's keys, sorted.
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

/// The titles Home's Recent shows: those that need the person first, then
/// the newest, [`RECENT_LIMIT`] of them.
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

    // Live: both computers answer; their overviews and chat are read.
    let phone = Phone::open(&dir.0, &desks, true);
    phone.sign_in();
    phone.await_connected();
    for desk in &desks {
        phone.read_overview(desk);
        phone.read_chat(desk);
    }
    phone.close();

    // Offline restart: each computer shows its own saved copy at once.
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

        // The record's shape, which the version pins.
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

    // A live session that reads no Recents saves the renamed roster and
    // keeps the saved Recents.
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

    // Signing out deletes them; the same account signs in to nothing saved.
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

    // Over the cap with every Cowork chat, it keeps the ones Recent shows.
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

    // When the chats Recent shows are over the cap too, the roster is saved
    // without Recents.
    let waiting = &desks[1];
    let view = phone.first_overview(waiting);
    assert!(view.saved && !view.has_recents);
    assert_eq!(project_names(&view), std::slice::from_ref(&waiting.project));
    phone.close();
}
