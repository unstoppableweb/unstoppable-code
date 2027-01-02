mod account;
mod activity;
pub mod api;
mod assemble;
mod bridge;
mod cache;
mod chats;
mod computers;
mod content;
mod copy;
mod error;
mod failures;
mod files;
mod home;
mod interest;
mod orchestrator;
mod outbox;
mod overview;
mod owners;
mod pipelines;
pub mod ports;
mod projects;
mod push;
mod saved;
mod usage;
mod visuals;
mod worktrees;

#[cfg(cc_scratch)]
#[rustfmt::skip]
#[path = "__scratch__/mod.rs"]
mod scratch;
