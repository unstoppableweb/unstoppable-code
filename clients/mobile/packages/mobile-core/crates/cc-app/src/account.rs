use crate::{
    bridge::{Inner, Taken, shutdown_failure},
    error::{Error, Result},
    ports::{AuthSession, BoxFuture, SignInStep, SignedIn},
};
use futures_util::{FutureExt, future::join_all};
use std::{
    collections::VecDeque,
    future::Future,
    sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::timeout,
};

fn left() -> Error {
    Error::new("account_changed")
}

pub(crate) struct Epoch {
    n: u64,
    account: OnceLock<Option<String>>,
}

impl Epoch {
    pub(crate) fn new(n: u64, account: Option<Option<String>>) -> Arc<Self> {
        let cell = OnceLock::new();
        if let Some(account) = account {
            let _ = cell.set(account);
        }
        Arc::new(Self { n, account: cell })
    }
}

#[derive(Clone)]
pub(crate) struct Scope {
    epoch: Arc<Epoch>,
    current: Option<watch::Receiver<Arc<Epoch>>>,
}

impl std::fmt::Debug for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Scope").field(&self.epoch.n).finish()
    }
}

impl Scope {
    pub(crate) fn unbound() -> Self {
        Self {
            epoch: Epoch::new(0, None),
            current: None,
        }
    }
    pub(crate) fn live(&self) -> bool {
        self.current
            .as_ref()
            .is_none_or(|current| current.borrow().n == self.epoch.n)
    }
    pub(crate) fn same(&self, other: &Scope) -> bool {
        self.epoch.n == other.epoch.n
    }
    pub(crate) fn check(&self) -> Result<()> {
        if self.live() { Ok(()) } else { Err(left()) }
    }
    pub(crate) fn within<T, F>(&self, work: F) -> impl Future<Output = Result<T>> + use<T, F>
    where
        F: Future<Output = Result<T>>,
    {
        let scope = self.clone();
        async move {
            scope.check()?;
            let result = work.await;
            scope.check()?;
            result
        }
    }
    pub(crate) fn account(&self) -> Option<String> {
        self.epoch.account.get().cloned().flatten()
    }
    pub(crate) fn ended(&self) -> impl Future<Output = ()> + Send + 'static {
        let (current, epoch) = (self.current.clone(), self.epoch.n);
        async move {
            if let Some(mut current) = current
                && current.wait_for(|e| e.n != epoch).await.is_ok()
            {
                return;
            }
            std::future::pending::<()>().await;
        }
    }
}

pub(crate) struct View<T> {
    rx: watch::Receiver<Arc<T>>,
    scope: Scope,
}

impl<T> Clone for View<T> {
    fn clone(&self) -> Self {
        Self {
            rx: self.rx.clone(),
            scope: self.scope.clone(),
        }
    }
}

impl<T> View<T> {
    pub(crate) fn new(rx: watch::Receiver<Arc<T>>, scope: Scope) -> Self {
        Self { rx, scope }
    }
    pub(crate) fn scope(&self) -> &Scope {
        &self.scope
    }
    pub(crate) fn current(&self) -> Option<Arc<T>> {
        self.scope.live().then(|| self.rx.borrow().clone())
    }
    pub(crate) fn latest(&mut self) -> Option<Arc<T>> {
        self.scope
            .live()
            .then(|| self.rx.borrow_and_update().clone())
    }
    pub(crate) async fn changed(&mut self) -> Result<()> {
        tokio::select! {
            biased;
            () = self.scope.ended() => Err(left()),
            changed = self.rx.changed() => changed.map_err(|_| shutdown_failure()),
        }
    }
}

pub(crate) struct Inbox<M> {
    rx: mpsc::UnboundedReceiver<M>,
    scope: Option<Scope>,
    keep: Option<fn(&M) -> bool>,
    closing: VecDeque<M>,
}

impl<M> Inbox<M> {
    pub(crate) fn new(rx: mpsc::UnboundedReceiver<M>, scope: Scope) -> Self {
        Self {
            rx,
            scope: Some(scope),
            keep: None,
            closing: VecDeque::new(),
        }
    }
    pub(crate) fn keeping(mut self, keep: fn(&M) -> bool) -> Self {
        self.keep = Some(keep);
        self
    }
    pub(crate) fn live(&self) -> bool {
        self.scope.as_ref().is_some_and(Scope::live)
    }
    pub(crate) async fn recv(&mut self, close: impl FnOnce() -> M) -> Option<M> {
        if let Some(msg) = self.closing.pop_front() {
            return Some(msg);
        }
        let Some(scope) = &self.scope else {
            return self.rx.recv().await;
        };
        let ended = scope.ended();
        tokio::select! {
            biased;
            () = ended => {
                self.scope = None;
                if let Some(keep) = self.keep {
                    for _ in 0..self.rx.len() {
                        let Ok(msg) = self.rx.try_recv() else { break };
                        if keep(&msg) {
                            self.closing.push_back(msg);
                        }
                    }
                }
                self.closing.push_back(close());
                self.closing.pop_front()
            }
            msg = self.rx.recv() => msg,
        }
    }
}

const WRITES_LIMIT: Duration = Duration::from_secs(3);
const RECHECK: Duration = Duration::from_millis(50);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone)]
pub(crate) struct Writes {
    _open: mpsc::Sender<()>,
}

pub(crate) struct Writers {
    open: mpsc::Sender<()>,
    closed: mpsc::Receiver<()>,
}

impl Default for Writers {
    fn default() -> Self {
        let (open, closed) = mpsc::channel(1);
        Self { open, closed }
    }
}

async fn settle(settled: Arc<watch::Sender<u64>>, left: u64, writers: Writers) {
    let Writers { open, mut closed } = writers;
    drop(open);
    let mut earlier = settled.subscribe();
    let _ = timeout(WRITES_LIMIT, async {
        let _ = earlier.wait_for(|s| *s >= left).await;
        closed.recv().await;
    })
    .await;
    settled.send_modify(|s| *s = (*s).max(left + 1));
}

struct Retired {
    flushed: JoinHandle<()>,
    taken: Taken,
    code: &'static str,
}

pub(crate) struct Flusher {
    records: String,
    request: Box<dyn Fn() -> Option<BoxFuture<'static, ()>> + Send + Sync>,
    stopped: Box<dyn Fn() -> bool + Send + Sync>,
}

impl Flusher {
    pub(crate) fn new<M, R>(
        records: String,
        inbox: &mpsc::UnboundedSender<M>,
        flush: fn(oneshot::Sender<R>) -> M,
    ) -> Self
    where
        M: Send + 'static,
        R: Send + 'static,
    {
        let (queue, probe) = (inbox.clone(), inbox.clone());
        Self {
            records,
            request: Box::new(move || {
                let (tx, rx) = oneshot::channel();
                queue.send(flush(tx)).ok()?;
                Some(Box::pin(async move {
                    let _ = rx.await;
                }))
            }),
            stopped: Box::new(move || probe.is_closed()),
        }
    }
}

impl Inner {
    pub(crate) fn flushes(&self, flusher: Flusher) {
        let mut flushers = lock(&self.flushers);
        flushers.retain(|f| !(f.stopped)());
        flushers.push(flusher);
    }
    pub(crate) fn flushed(&self, records: Option<&str>) -> impl Future<Output = ()> + Send + use<> {
        let pending: Vec<_> = {
            let mut flushers = lock(&self.flushers);
            flushers.retain(|f| !(f.stopped)());
            flushers
                .iter()
                .filter(|f| records.is_none_or(|r| f.records == r))
                .filter_map(|f| (f.request)())
                .collect()
        };
        async move {
            let _ = timeout(WRITES_LIMIT, join_all(pending)).await;
        }
    }
}

impl Inner {
    fn reported(&self) -> Option<String> {
        let status = self.auth.status().ok()?;
        match (status["status"].as_str(), status["user"]["id"].as_str()) {
            (Some("signedIn"), Some(id)) => Some(id.into()),
            _ => None,
        }
    }
    pub(crate) fn account(&self) -> Result<String> {
        let status = self.auth.status()?;
        match (status["status"].as_str(), status["user"]["id"].as_str()) {
            (Some("signedIn"), Some(id)) => {
                if self.scopes.borrow().account.get() == Some(&Some(id.to_owned())) {
                    Ok(id.into())
                } else {
                    Err(left())
                }
            }
            (Some("signedOut"), _) => Err(Error::http(401, "sign_in_required")),
            _ => Err(Error::new("session_unverified")),
        }
    }
    pub(crate) fn account_in(&self, scope: &Scope) -> Result<String> {
        scope.check()?;
        let account = self.account()?;
        if scope.account().as_deref() != Some(account.as_str()) {
            return Err(left());
        }
        Ok(account)
    }
    pub(crate) fn scope(&self) -> Scope {
        let current = self.scopes.subscribe();
        let epoch = current.borrow().clone();
        Scope {
            epoch,
            current: Some(current),
        }
    }
    pub(crate) fn writing_scope(&self) -> (Scope, Writes) {
        let writers = lock(&self.writers);
        (
            self.scope(),
            Writes {
                _open: writers.open.clone(),
            },
        )
    }
    pub(crate) async fn records_account(&self, scope: &Scope) -> Option<String> {
        let account = scope.account()?;
        let owned = timeout(WRITES_LIMIT, async {
            let mut ended = std::pin::pin!(scope.ended().fuse());
            while !self.owns_records(scope, &account) {
                tokio::select! {
                    () = &mut ended => {}
                    () = tokio::time::sleep(RECHECK) => {}
                }
            }
        })
        .await;
        owned.is_ok().then_some(account)
    }
    pub(crate) fn in_scope<T>(
        &self,
        scope: &Scope,
        effect: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let _writers = lock(&self.writers);
        scope.check()?;
        effect()
    }
    pub(crate) async fn disconnect_all_in(&self, scope: &Scope, code: &'static str) {
        let taken = {
            let _writers = lock(&self.writers);
            if !scope.live() {
                return;
            }
            self.take_all(code)
        };
        self.end_taken(taken, code).await;
    }
    fn owns_records(&self, scope: &Scope, account: &str) -> bool {
        let _writers = lock(&self.writers);
        !scope.live() || self.reported().as_deref() == Some(account)
    }
    pub(crate) fn settled(&self, scope: &Scope) -> impl Future<Output = ()> + Send + 'static {
        let (mut settled, epoch) = (self.settled.subscribe(), scope.epoch.n);
        async move {
            let _ = timeout(WRITES_LIMIT, settled.wait_for(|s| *s >= epoch)).await;
        }
    }
    fn end_scope(&self, writers: &mut Writers, next: Option<Option<String>>) -> JoinHandle<()> {
        let left = self.scopes.borrow().n;
        self.scopes.send_replace(Epoch::new(left + 1, next));
        let writers = std::mem::take(writers);
        tokio::spawn(settle(self.settled.clone(), left, writers))
    }
    fn retire(
        &self,
        writers: &mut Writers,
        next: Option<Option<String>>,
        code: &'static str,
    ) -> Retired {
        let flushed = self.end_scope(writers, next);
        self.clear_visibility();
        Retired {
            flushed,
            taken: self.take_scope(code),
            code,
        }
    }
    async fn left_scope(&self, retired: Retired) {
        let Retired {
            flushed,
            taken,
            code,
        } = retired;
        self.end_taken(taken, code).await;
        let _ = flushed.await;
    }
    pub(crate) async fn leave_account(&self, code: &'static str) {
        let retired = {
            let mut writers = lock(&self.writers);
            if self.reported().is_some() {
                return;
            }
            let retired = self.retire(&mut writers, Some(None), code);
            crate::saved::clear(self);
            retired
        };
        self.left_scope(retired).await;
    }
    pub(crate) async fn store_records(&self) {
        let flushed = self.end_scope(&mut lock(&self.writers), None);
        let _ = flushed.await;
    }
    fn enter(&self, account: &str, changed: bool) -> Option<Retired> {
        const CODE: &str = "account_changed";
        let mut writers = lock(&self.writers);
        let reported = self.reported();
        let current = self.scopes.borrow().clone();
        if reported.as_deref() != Some(account) {
            return match current.account.get() {
                Some(owner) if *owner != reported => Some(self.retire(&mut writers, None, CODE)),
                _ => None,
            };
        }
        let owner = Some(account.to_owned());
        if current.account.get() == Some(&owner)
            || (!changed && current.account.set(owner.clone()).is_ok())
        {
            return None;
        }
        Some(self.retire(&mut writers, Some(owner), CODE))
    }
    async fn signed_in(&self, signed_in: &SignedIn) {
        if let Some(retired) = self.enter(&signed_in.account_id, signed_in.account_changed()) {
            self.left_scope(retired).await;
        }
    }
    pub(crate) async fn observe(&self, session: AuthSession) -> AuthSession {
        match &session {
            AuthSession::SignedIn(s) => self.signed_in(s).await,
            AuthSession::SignedOut => self.leave_account("signed_out").await,
        }
        session
    }
    pub(crate) async fn observe_step(&self, step: SignInStep) -> SignInStep {
        if let SignInStep::SignedIn(s) = &step {
            self.signed_in(s).await;
        }
        step
    }
    pub(crate) async fn computer_account(&self) -> Result<String> {
        match self.auth.ensure_valid().await? {
            AuthSession::SignedIn(s) if !s.is_guest() => {
                self.signed_in(&s).await;
                Ok(s.account_id)
            }
            AuthSession::SignedIn(_) => Err(Error::new("account_required")),
            AuthSession::SignedOut => Err(Error::http(401, "sign_in_required")),
        }
    }
}
