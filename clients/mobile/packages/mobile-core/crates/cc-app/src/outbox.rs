use crate::account::{Scope, View};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::{mpsc, oneshot, watch};

enum Item<T> {
    Message(T),
    Flush(oneshot::Sender<()>),
}

pub(crate) struct Outbox<T> {
    tx: Mutex<Option<mpsc::UnboundedSender<Item<T>>>>,
}

impl<T> Outbox<T> {
    pub(crate) fn new() -> Self {
        Self {
            tx: Mutex::new(None),
        }
    }
    fn lock(&self) -> MutexGuard<'_, Option<mpsc::UnboundedSender<Item<T>>>> {
        self.tx.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub(crate) fn send(&self, message: T) {
        if let Some(tx) = self.lock().as_ref() {
            let _ = tx.send(Item::Message(message));
        }
    }
    pub(crate) fn subscribe(&self) -> Subscription<T> {
        let (tx, rx) = mpsc::unbounded_channel();
        *self.lock() = Some(tx);
        Subscription {
            source: Source::Queue(rx),
        }
    }
    pub(crate) async fn flush(&self) {
        let taken = {
            let tx = self.lock();
            tx.as_ref().and_then(|tx| {
                let (ack, taken) = oneshot::channel();
                tx.send(Item::Flush(ack)).ok().map(|()| taken)
            })
        };
        if let Some(taken) = taken {
            let _ = taken.await;
        }
    }
    pub(crate) fn close(&self) {
        *self.lock() = None;
    }
}

pub struct Subscription<T> {
    source: Source<T>,
}

enum Source<T> {
    Queue(mpsc::UnboundedReceiver<Item<T>>),
    Watch { view: View<T>, first: bool },
}

impl<T: Clone> Subscription<T> {
    pub(crate) fn watch(rx: watch::Receiver<Arc<T>>) -> Self {
        Self::view(View::new(rx, Scope::unbound()))
    }
    pub(crate) fn view(view: View<T>) -> Self {
        Self {
            source: Source::Watch { view, first: true },
        }
    }
    pub async fn next(&mut self) -> Option<T> {
        match &mut self.source {
            Source::Queue(rx) => loop {
                match rx.recv().await? {
                    Item::Message(message) => return Some(message),
                    Item::Flush(ack) => {
                        let _ = ack.send(());
                    }
                }
            },
            Source::Watch { view, first } => {
                if !std::mem::take(first) {
                    view.changed().await.ok()?;
                }
                let latest = view.latest()?;
                Some(T::clone(&latest))
            }
        }
    }
    pub fn blocking_next(&mut self) -> Option<T> {
        match &mut self.source {
            Source::Queue(rx) => loop {
                match rx.blocking_recv()? {
                    Item::Message(message) => return Some(message),
                    Item::Flush(ack) => {
                        let _ = ack.send(());
                    }
                }
            },
            Source::Watch { .. } => tokio::runtime::Builder::new_current_thread()
                .build()
                .ok()?
                .block_on(self.next()),
        }
    }
}
