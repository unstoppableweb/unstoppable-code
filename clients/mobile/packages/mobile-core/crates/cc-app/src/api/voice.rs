//! A computer's voice calls (mobile only): the signaling that lets this
//! phone be the microphone and speaker of a conversation the computer runs.
//!
//! Audio never passes through here: the app's WebRTC peer connection
//! carries it. This service speaks exactly one desktop channel,
//! `voice-call:signal`, and reads exactly one push, `voice-call:event`. A
//! confirmed handoff is sent like any Orchestrator message from this phone
//! (`work-entries:create`, `chat:command`, `chat:send-message`), with IDs
//! derived from the handoff ID, so a retry never sends it twice.
use super::{CoreFailure, CoreInner};
use crate::chats::Peer;
use crate::push::{Delivery, Filter, Subscription};
use cc_protocol::dto::{bridge_value, desktop_value};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
};
use tokio::sync::mpsc;

const SIGNAL: &str = "voice-call:signal";
const EVENT: &str = "voice-call:event";
static OBSERVED: [&str; 1] = [EVENT];
/// Events a listener may fall behind by before newer ones are dropped.
const EVENT_CAPACITY: usize = 256;
/// The Orchestrator's project on the desktop.
const ORCHESTRATOR_PROJECT: &str = "app-advisor";

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct IceServerView {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceCandidateView {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    pub sdp_m_line_index: Option<u32>,
}

/// Whether the computer can take a call now, and how to reach it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceCapabilitiesView {
    pub available: bool,
    /// Why not, when unavailable: `disabled`, `speech_models_missing`,
    /// `language_model_unavailable` or `busy`.
    pub reason: Option<String>,
    /// The text model replies come from, as the computer names it.
    pub model_label: Option<String>,
    /// The text model runs on the computer (never a hosted fallback).
    pub model_on_computer: bool,
    /// Short-lived; fetched again for every call.
    pub ice_servers: Vec<IceServerView>,
    pub relay_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceStartView {
    pub answer_sdp: String,
    /// Epoch milliseconds after which the computer ends the call.
    pub expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceControl {
    Mute,
    Unmute,
    /// Stops the reply being spoken. Handed-off work keeps running.
    StopSpeaking,
}

/// The person's answer to a proposed handoff, from a tap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceHandoffAnswer {
    Confirm,
    Decline,
}

/// One `voice-call:event`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceEventView {
    Ice {
        call_id: String,
        candidates: Vec<IceCandidateView>,
    },
    State {
        call_id: String,
        /// `connecting`, `listening`, `thinking`, `speaking`, `muted` or `ended`.
        state: String,
        reason: Option<String>,
    },
    Caption {
        call_id: String,
        assistant: bool,
        text: String,
        is_final: bool,
    },
    Handoff {
        call_id: String,
        handoff_id: String,
        /// `proposed`, `confirmed`, `sent`, `working`, `waiting`, `done`,
        /// `failed` or `declined`.
        status: String,
        title: String,
        request: Option<String>,
        chat_id: Option<String>,
    },
}

/// Where a handoff landed: the Orchestrator Work Entry and its tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffSentView {
    pub worktree_id: String,
    pub chat_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapabilitiesWire {
    available: bool,
    reason: Option<String>,
    language_model: Option<LanguageModelWire>,
    #[serde(default)]
    ice_servers: Vec<IceServerView>,
    #[serde(default)]
    relay_only: bool,
}

#[derive(Deserialize)]
struct LanguageModelWire {
    placement: String,
    label: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartWire {
    answer: AnswerWire,
    expires_at: i64,
}

#[derive(Deserialize)]
struct AnswerWire {
    sdp: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum EventWire {
    #[serde(rename_all = "camelCase")]
    Ice {
        call_id: String,
        candidates: Vec<IceCandidateView>,
    },
    #[serde(rename_all = "camelCase")]
    State {
        call_id: String,
        state: String,
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Caption {
        call_id: String,
        role: String,
        text: String,
        #[serde(rename = "final")]
        is_final: bool,
    },
    #[serde(rename_all = "camelCase")]
    Handoff {
        call_id: String,
        handoff_id: String,
        status: String,
        title: String,
        request: Option<String>,
        chat_id: Option<String>,
    },
}

impl From<EventWire> for VoiceEventView {
    fn from(wire: EventWire) -> Self {
        match wire {
            EventWire::Ice {
                call_id,
                candidates,
            } => Self::Ice {
                call_id,
                candidates,
            },
            EventWire::State {
                call_id,
                state,
                reason,
            } => Self::State {
                call_id,
                state,
                reason,
            },
            EventWire::Caption {
                call_id,
                role,
                text,
                is_final,
            } => Self::Caption {
                call_id,
                assistant: role == "assistant",
                text,
                is_final,
            },
            EventWire::Handoff {
                call_id,
                handoff_id,
                status,
                title,
                request,
                chat_id,
            } => Self::Handoff {
                call_id,
                handoff_id,
                status,
                title,
                request,
                chat_id,
            },
        }
    }
}

/// The call's events, as they arrive. Ends when dropped.
pub struct VoiceEvents {
    rx: mpsc::Receiver<VoiceEventView>,
    _subscription: Subscription,
}

impl VoiceEvents {
    pub async fn next(&mut self) -> Option<VoiceEventView> {
        self.rx.recv().await
    }
}

/// A desktop value in plain JSON (`$`-tagged values are never voice data).
fn plain(value: &Value) -> Value {
    bridge_value(&desktop_value(value))
}

/// The `ipc.push` payload's first argument, for the voice event channel.
fn event_of(message: &Value) -> Option<VoiceEventView> {
    let message = plain(message);
    if message["name"] != "ipc.push" || message["payload"]["channel"] != EVENT {
        return None;
    }
    let arg = message["payload"]["args"].get(0)?.clone();
    serde_json::from_value::<EventWire>(arg)
        .ok()
        .map(Into::into)
}

fn unreadable() -> CoreFailure {
    CoreFailure::local("invalid_reply")
}

fn decode<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, CoreFailure> {
    serde_json::from_value(value).map_err(|_| unreadable())
}

/// One computer's voice calls. Built by [`super::AccountService::voice`].
#[derive(Clone)]
pub struct VoiceService {
    inner: Arc<CoreInner>,
    computer: Peer,
    /// Handoffs sent from this service, by handoff ID.
    sent: Arc<Mutex<HashMap<String, HandoffSentView>>>,
}

impl VoiceService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: Peer) -> Self {
        Self {
            inner,
            computer,
            sent: Arc::default(),
        }
    }

    /// One desktop call on the computer's main surface, as plain JSON.
    async fn call(&self, channel: &'static str, args: Value) -> Result<Value, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                let rx = app.request(&computer, channel, vec![args])?;
                let reply = rx
                    .await
                    .unwrap_or_else(|_| Err(cc_protocol::rpc::ended("session_ended")))?;
                Ok(plain(&reply))
            }))
            .await
    }

    async fn signal(&self, request: Value) -> Result<Value, CoreFailure> {
        self.call(SIGNAL, request).await
    }

    /// Whether the computer takes calls now. A computer that predates calls
    /// refuses the channel; that fails, and the phone offers no call.
    pub async fn capabilities(&self) -> Result<VoiceCapabilitiesView, CoreFailure> {
        let wire: CapabilitiesWire = decode(self.signal(json!({"op": "capabilities"})).await?)?;
        Ok(VoiceCapabilitiesView {
            available: wire.available,
            reason: wire.reason,
            model_on_computer: wire
                .language_model
                .as_ref()
                .is_some_and(|m| m.placement == "local"),
            model_label: wire.language_model.map(|m| m.label),
            ice_servers: wire.ice_servers,
            relay_only: wire.relay_only,
        })
    }

    /// Offers the phone's media; the computer answers.
    pub async fn start(
        &self,
        call_id: String,
        offer_sdp: String,
    ) -> Result<VoiceStartView, CoreFailure> {
        let wire: StartWire = decode(
            self.signal(json!({
                "op": "start",
                "callId": call_id,
                "offer": {"type": "offer", "sdp": offer_sdp},
            }))
            .await?,
        )?;
        Ok(VoiceStartView {
            answer_sdp: wire.answer.sdp,
            expires_at: wire.expires_at,
        })
    }

    /// The phone's ICE candidates (at most 32 per call of this).
    pub async fn add_ice(
        &self,
        call_id: String,
        candidates: Vec<IceCandidateView>,
    ) -> Result<(), CoreFailure> {
        let candidates: Vec<Value> = candidates
            .into_iter()
            .take(32)
            .map(|c| {
                json!({
                    "candidate": c.candidate,
                    "sdpMid": c.sdp_mid,
                    "sdpMLineIndex": c.sdp_m_line_index,
                })
            })
            .collect();
        if candidates.is_empty() {
            return Ok(());
        }
        self.signal(json!({"op": "ice", "callId": call_id, "candidates": candidates}))
            .await
            .map(drop)
    }

    pub async fn control(&self, call_id: String, control: VoiceControl) -> Result<(), CoreFailure> {
        let action = match control {
            VoiceControl::Mute => "mute",
            VoiceControl::Unmute => "unmute",
            VoiceControl::StopSpeaking => "stop-speaking",
        };
        self.signal(json!({"op": "control", "callId": call_id, "action": action}))
            .await
            .map(drop)
    }

    /// Answers a proposed handoff with a tap instead of a spoken yes or no.
    pub async fn answer_handoff(
        &self,
        call_id: String,
        handoff_id: String,
        answer: VoiceHandoffAnswer,
    ) -> Result<(), CoreFailure> {
        let action = match answer {
            VoiceHandoffAnswer::Confirm => "confirm",
            VoiceHandoffAnswer::Decline => "decline",
        };
        self.signal(json!({
            "op": "handoff", "callId": call_id, "handoffId": handoff_id, "action": action,
        }))
        .await
        .map(drop)
    }

    /// Sends a confirmed handoff to the Orchestrator as this phone's message,
    /// then tells the call where it landed so the computer can report on it.
    /// The handoff ID is the message's `userMessageId`, so the desktop
    /// accepts it once; a repeat on this service returns the first result.
    pub async fn send_handoff(
        &self,
        call_id: String,
        handoff_id: String,
        title: String,
        request: String,
    ) -> Result<HandoffSentView, CoreFailure> {
        let known = self
            .sent
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&handoff_id)
            .cloned();
        let sent = match known {
            Some(sent) => sent,
            None => match self
                .send_to_orchestrator(&handoff_id, &title, &request)
                .await
            {
                Ok(sent) => {
                    self.sent
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(handoff_id.clone(), sent.clone());
                    sent
                }
                Err(failure) => {
                    let _ = self
                        .signal(json!({
                            "op": "handoff", "callId": call_id,
                            "handoffId": handoff_id, "action": "failed",
                        }))
                        .await;
                    return Err(failure);
                }
            },
        };
        self.signal(json!({
            "op": "handoff", "callId": call_id, "handoffId": handoff_id, "action": "sent",
            "worktreeId": sent.worktree_id, "chatId": sent.chat_id,
        }))
        .await?;
        Ok(sent)
    }

    async fn send_to_orchestrator(
        &self,
        handoff_id: &str,
        title: &str,
        request: &str,
    ) -> Result<HandoffSentView, CoreFailure> {
        let created = self
            .call(
                "work-entries:create",
                json!({"projectId": ORCHESTRATOR_PROJECT, "title": title}),
            )
            .await?;
        let worktree_id = created["entry"]["id"]
            .as_str()
            .ok_or_else(unreadable)?
            .to_owned();
        let receipt = self
            .call(
                "chat:command",
                json!({
                    "schemaVersion": 1,
                    "commandId": format!("{handoff_id}-tab"),
                    "projectId": ORCHESTRATOR_PROJECT,
                    "worktreeId": worktree_id,
                    "command": {
                        "type": "chat.create_tab",
                        "tabId": handoff_id,
                        "starter": true,
                        "title": title,
                    },
                }),
            )
            .await?;
        let outcome = receipt["outcome"].as_str().unwrap_or_default();
        if outcome != "applied" && outcome != "already_applied" {
            return Err(CoreFailure::local("handoff_refused"));
        }
        let chat_id = receipt["entityId"]
            .as_str()
            .unwrap_or(handoff_id)
            .to_owned();
        self.call(
            "chat:send-message",
            json!({
                "projectId": ORCHESTRATOR_PROJECT,
                "worktreeId": worktree_id,
                "chatId": chat_id,
                "userMessageId": handoff_id,
                "clientUserMessageId": handoff_id,
                "text": request,
                "inputMode": "voice",
            }),
        )
        .await?;
        Ok(HandoffSentView {
            worktree_id,
            chat_id,
        })
    }

    /// Ends the call. Handed-off work keeps running.
    pub async fn hangup(&self, call_id: String) -> Result<(), CoreFailure> {
        self.signal(json!({"op": "hangup", "callId": call_id}))
            .await
            .map(drop)
    }

    /// The computer's call events from now on.
    pub fn events(&self) -> VoiceEvents {
        let (tx, rx) = mpsc::channel(EVENT_CAPACITY);
        let subscription = self.inner.app.pushes.subscribe(
            Filter {
                computer: Some(self.computer.computer.clone()),
                channels: &OBSERVED,
                unreadable: false,
                sessions: false,
            },
            Box::new(move |delivery| match delivery {
                Delivery::Push(push) => {
                    if let Some(event) = event_of(&push.message) {
                        // A full listener drops the newest event, never blocks.
                        let _ = tx.try_send(event);
                    }
                    !tx.is_closed()
                }
                Delivery::Lagged { .. } | Delivery::Opened => !tx.is_closed(),
            }),
        );
        VoiceEvents {
            rx,
            _subscription: subscription,
        }
    }
}
