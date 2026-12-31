use crate::account::View;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

enum Owner {
    Open(watch::Sender<()>),
    Closed,
}

#[derive(Clone, Default)]
pub(crate) struct Owners(Arc<Mutex<HashMap<u64, Owner>>>);

impl Owners {
    pub(crate) fn end(&self, token: u64) -> End {
        let mut owners = self.0.lock().unwrap_or_else(|p| p.into_inner());
        match owners.get(&token) {
            Some(Owner::Open(tx)) => End(tx.subscribe()),
            Some(Owner::Closed) => {
                owners.remove(&token);
                End(watch::channel(()).1)
            }
            None => {
                let (tx, rx) = watch::channel(());
                owners.insert(token, Owner::Open(tx));
                End(rx)
            }
        }
    }
    pub(crate) fn close(&self, token: u64) {
        let mut owners = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(Owner::Open(_)) = owners.insert(token, Owner::Closed) {
            owners.remove(&token);
        }
    }
}

pub(crate) struct End(watch::Receiver<()>);

impl End {
    pub(crate) fn reached(&self) -> bool {
        self.0.has_changed().is_err()
    }
    pub(crate) async fn or_changed<T>(&mut self, view: &mut View<T>) -> Option<()> {
        tokio::select! {
            biased;
            _ = self.0.wait_for(|_| false) => None,
            changed = view.changed() => changed.ok(),
        }
    }
}
