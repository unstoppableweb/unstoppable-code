use serde_json::Value;
use std::collections::HashMap;

pub(crate) const SCOPES: &str = "chat:set-state-scopes";
pub(crate) const INTEREST: &str = "chat:set-interest";

pub(crate) fn owned(channel: &str) -> bool {
    channel == SCOPES || channel == INTEREST
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Holder {
    Bridge,
    Overview,
    Chats,
    Orchestrator,
}

#[derive(Default)]
struct Surface {
    claims: HashMap<(Holder, &'static str), (u64, Value)>,
    sent: HashMap<&'static str, Value>,
}

#[derive(Default)]
pub(crate) struct Arbiter {
    surfaces: HashMap<(String, String), Surface>,
    order: u64,
}

fn channel_key(channel: &str) -> &'static str {
    if channel == SCOPES { SCOPES } else { INTEREST }
}

impl Arbiter {
    fn surface(&mut self, computer: &str, surface: &str) -> &mut Surface {
        self.surfaces
            .entry((computer.to_owned(), surface.to_owned()))
            .or_default()
    }

    pub(crate) fn bridge_write(
        &mut self,
        computer: &str,
        surface: &str,
        channel: &str,
        args: &Value,
    ) {
        self.write(computer, surface, Holder::Bridge, channel, args);
    }

    pub(crate) fn write(
        &mut self,
        computer: &str,
        surface: &str,
        holder: Holder,
        channel: &str,
        args: &Value,
    ) {
        self.order += 1;
        let order = self.order;
        let channel = channel_key(channel);
        let state = self.surface(computer, surface);
        state
            .claims
            .insert((holder, channel), (order, args.clone()));
        state.sent.insert(channel, args.clone());
    }

    pub(crate) fn claim(
        &mut self,
        computer: &str,
        surface: &str,
        holder: Holder,
        channel: &str,
        args: Value,
    ) -> Option<Value> {
        self.order += 1;
        let order = self.order;
        let channel = channel_key(channel);
        let state = self.surface(computer, surface);
        state.claims.insert((holder, channel), (order, args));
        let newest = state
            .claims
            .iter()
            .filter(|((_, c), _)| *c == channel)
            .max_by_key(|(_, (order, _))| *order)
            .map(|(_, (_, args))| args.clone())?;
        if state.sent.get(channel) == Some(&newest) {
            return None;
        }
        state.sent.insert(channel, newest.clone());
        Some(newest)
    }

    pub(crate) fn unsent(&mut self, computer: &str, surface: &str, channel: &str) {
        self.surface(computer, surface)
            .sent
            .remove(channel_key(channel));
    }

    pub(crate) fn release(&mut self, computer: &str, holder: Holder) {
        for ((c, _), state) in self.surfaces.iter_mut() {
            if c == computer {
                state.claims.retain(|(h, _), _| *h != holder);
            }
        }
    }

    pub(crate) fn session_opened(&mut self, computer: &str) {
        for ((c, _), state) in self.surfaces.iter_mut() {
            if c == computer {
                state.sent.clear();
                state.claims.retain(|(h, _), _| *h != Holder::Bridge);
            }
        }
    }
}
