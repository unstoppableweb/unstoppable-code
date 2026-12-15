//! The recent chats' transcript tails the phone saves (CAN-10068): the
//! selected chat's newest messages once the computer confirmed them, kept
//! as the newest tail and stored [`DELAY`] after they last changed (at most
//! [`MAX_WAIT`] after the first change). Only the main surface saves them;
//! the Orchestrator's chats are not kept.
use super::{Actor, Msg};
use crate::{ports::CachedRecord, saved};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// How long after the last change the tails are stored, so a streaming reply
/// is encoded and stored once it settles rather than on every push.
const DELAY: Duration = Duration::from_secs(2);
/// A reply that keeps streaming is still stored this often.
const MAX_WAIT: Duration = Duration::from_secs(10);

/// What identifies a version of the selected chat's messages.
type Seen = (String, i64, i64, usize, Option<u64>);

#[derive(Default)]
pub(super) struct Tails {
    /// `None` on a surface that saves none.
    saved: Option<saved::Tails>,
    writes: saved::Writes,
    pub(super) timer: Option<u64>,
    /// When the first change the timer waits for arrived.
    since: Option<Instant>,
    seen: Option<Seen>,
    /// The last write failed in the store: the next store writes again.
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
    /// The selected chat in step with the computer, if it is.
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

    /// After each applied message: a changed selected chat is saved
    /// [`DELAY`] after its last change. Cheap; the tail is encoded only when
    /// the timer fires.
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
        // Each change pushes the save back, up to MAX_WAIT after the first.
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

    /// Keeps the selected chat's tail now (the timer fired, or it is about
    /// to be left) and stores the tails if that changed them.
    pub(super) fn store_tails(&mut self) {
        self.tails.timer = None;
        self.tails.since = None;
        let state = self.current_seen().and_then(|_| self.state().cloned());
        if state.is_none() {
            // Out of step (disconnected or hydrating): the next change seen
            // in step arms the timer again.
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
