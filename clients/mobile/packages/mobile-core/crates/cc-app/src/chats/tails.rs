use super::{Actor, Msg};
use crate::{ports::CachedRecord, saved};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const DELAY: Duration = Duration::from_secs(2);
const MAX_WAIT: Duration = Duration::from_secs(10);

type Seen = (String, i64, i64, usize, Option<u64>);

#[derive(Default)]
pub(super) struct Tails {
    saved: Option<saved::Tails>,
    writes: saved::Writes,
    pub(super) timer: Option<u64>,
    since: Option<Instant>,
    seen: Option<Seen>,
    unsaved: Arc<AtomicBool>,
}

impl Tails {
    pub(super) fn new(saved: Option<saved::Tails>) -> Self {
        Self {
            saved,
            ..Self::default()
        }
    }
}

impl Actor {
    fn current_seen(&self) -> Option<Seen> {
        if !self.synchronized || self.hydrating || !self.connected {
            return None;
        }
        let state = self.state()?;
        Some((
            state.chat.key(),
            state.revision,
            state.transcript_revision,
            state.messages.len(),
            state.messages.last().map(|m| m.uid),
        ))
    }

    pub(super) fn note_tail(&mut self) {
        if self.tails.saved.is_none() || self.disposed {
            return;
        }
        let Some(seen) = self.current_seen() else {
            return;
        };
        if self.tails.seen.as_ref() == Some(&seen) {
            return;
        }
        self.tails.seen = Some(seen);
        let since = *self.tails.since.get_or_insert_with(Instant::now);
        if self.tails.timer.is_some() && since.elapsed() >= MAX_WAIT {
            return;
        }
        self.timers += 1;
        let token = self.timers;
        self.tails.timer = Some(token);
        let inbox = self.inbox.clone();
        tokio::spawn(async move {
            tokio::time::sleep(DELAY).await;
            let _ = inbox.send(Msg::TailsFlush(token));
        });
    }

    pub(super) fn store_tails(&mut self) {
        self.tails.timer = None;
        self.tails.since = None;
        let state = self.current_seen().and_then(|_| self.state().cloned());
        if state.is_none() {
            self.tails.seen = None;
        }
        let Some(tails) = &mut self.tails.saved else {
            return;
        };
        let changed = state.is_some_and(|state| tails.capture(&state));
        if !changed && !self.tails.unsaved.swap(false, Ordering::SeqCst) {
            return;
        }
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        self.tails.writes.write(
            &inner,
            &self.peer.scope,
            &self.peer.computer,
            CachedRecord::Transcripts,
            tails.encode(),
            {
                let unsaved = self.tails.unsaved.clone();
                move |stored| {
                    if !stored {
                        unsaved.store(true, Ordering::SeqCst);
                    }
                }
            },
        );
    }
}
