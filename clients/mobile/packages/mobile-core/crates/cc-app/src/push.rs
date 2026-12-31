use cc_protocol::v8;
use serde_json::Value;
use std::sync::{
    Arc, Mutex, MutexGuard,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};

pub(crate) const CAPACITY: usize = 256;

pub(crate) struct Filter {
    pub(crate) computer: Option<String>,
    pub(crate) channels: &'static [&'static str],
    pub(crate) unreadable: bool,
    pub(crate) sessions: bool,
}

pub(crate) enum Delivery {
    Push(Push),
    Opened,
    Lagged { computer: String, _slot: Release },
}

pub(crate) struct Push {
    pub(crate) computer: String,
    pub(crate) message: Value,
    _slot: Release,
}

pub(crate) struct Release(Option<(Arc<Slot>, bool)>);
impl Drop for Release {
    fn drop(&mut self) {
        if let Some((slot, lagged)) = self.0.take() {
            if lagged {
                slot.lagged.store(false, Ordering::SeqCst);
            } else {
                slot.pending.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }
}

#[derive(Default)]
struct Slot {
    pending: AtomicUsize,
    lagged: AtomicBool,
}

pub(crate) type Sink = Box<dyn Fn(Delivery) -> bool + Send + Sync>;

struct Entry {
    id: u64,
    filter: Filter,
    sink: Sink,
    slot: Arc<Slot>,
}

#[derive(Default)]
pub(crate) struct Fanout {
    entries: Arc<Mutex<Vec<Entry>>>,
    ids: AtomicU64,
}

pub(crate) struct Subscription {
    id: u64,
    entries: std::sync::Weak<Mutex<Vec<Entry>>>,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(entries) = self.entries.upgrade() {
            lock(&entries).retain(|e| e.id != self.id);
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

enum Channel<'a> {
    Named(&'a str),
    Unreadable,
}

fn channel(message: &Value, read: impl FnOnce(Option<Channel<'_>>)) {
    let Some(envelope) = v8::as_map(v8::plain(message)) else {
        return read(None);
    };
    if envelope["name"] != "ipc.push" {
        return read(None);
    }
    let Some(payload) = v8::as_map(v8::plain(&envelope["payload"])) else {
        return read(None);
    };
    read(match &payload["channel"] {
        Value::Null => None,
        Value::String(name) => Some(Channel::Named(name)),
        _ => Some(Channel::Unreadable),
    });
}

impl Fanout {
    pub(crate) fn subscribe(&self, filter: Filter, sink: Sink) -> Subscription {
        let id = self.ids.fetch_add(1, Ordering::SeqCst);
        lock(&self.entries).push(Entry {
            id,
            filter,
            sink,
            slot: Arc::default(),
        });
        Subscription {
            id,
            entries: Arc::downgrade(&self.entries),
        }
    }

    pub(crate) fn message(&self, computer: &str, message: &Value) {
        channel(message, |channel| {
            let Some(channel) = channel else {
                return;
            };
            self.deliver(
                computer,
                |filter| match channel {
                    Channel::Named(name) => filter.channels.contains(&name),
                    Channel::Unreadable => filter.unreadable,
                },
                |slot| {
                    Delivery::Push(Push {
                        computer: computer.to_owned(),
                        message: message.clone(),
                        _slot: slot,
                    })
                },
            );
        });
    }

    pub(crate) fn opened(&self, computer: &str) {
        let mut entries = lock(&self.entries);
        entries.retain(|e| {
            if !e.filter.sessions || e.filter.computer.as_deref() != Some(computer) {
                return true;
            }
            (e.sink)(Delivery::Opened)
        });
    }

    fn deliver(
        &self,
        computer: &str,
        wants: impl Fn(&Filter) -> bool,
        push: impl Fn(Release) -> Delivery,
    ) {
        let mut entries = lock(&self.entries);
        entries.retain(|e| {
            if !e.filter.computer.as_deref().is_none_or(|c| c == computer) || !wants(&e.filter) {
                return true;
            }
            if e.slot.lagged.load(Ordering::SeqCst) {
                return true;
            }
            if e.slot.pending.load(Ordering::SeqCst) >= CAPACITY {
                e.slot.lagged.store(true, Ordering::SeqCst);
                return (e.sink)(Delivery::Lagged {
                    computer: computer.to_owned(),
                    _slot: Release(Some((e.slot.clone(), true))),
                });
            }
            e.slot.pending.fetch_add(1, Ordering::SeqCst);
            (e.sink)(push(Release(Some((e.slot.clone(), false)))))
        });
    }
}
