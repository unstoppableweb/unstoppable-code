//! A computer's voice calls (mobile only): the signaling that lets this
//! phone be the microphone and speaker of a conversation the computer runs.
//!
//! Audio never passes through here: the app's WebRTC peer connection
//! carries it. This service speaks exactly one desktop channel,
//! `voice-call:signal` at call protocol version 2, and reads exactly one
//! push, `voice-call:event`. A call talks to one chat, named at `start`; the
//! computer's voice agent sends handoffs to that chat itself, so the phone
//! only answers a proposed one.
use super::{CoreFailure, CoreInner};
use crate::chats::Peer;
use crate::push::{Delivery, Filter, Subscription};
use cc_protocol::dto::{bridge_value, desktop_value};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::mpsc;

const SIGNAL: &str = "voice-call:signal";
const EVENT: &str = "voice-call:event";
static OBSERVED: [&str; 1] = [EVENT];
/// Events a listener may fall behind by before newer ones are dropped.
const EVENT_CAPACITY: usize = 256;
/// The call protocol this phone speaks; it offers no call to a computer on
/// another version.
const PROTOCOL_VERSION: u64 = 2;
/// The reason a computer on another call protocol version is unavailable.
const UNSUPPORTED_VERSION: &str = "unsupported_version";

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

/// The computer's speech models while it downloads them for a call. Byte
/// counts sum the recognition model and the voices.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechModelsView {
    /// `downloading`, `verifying`, `installed` or `failed`.
    pub state: String,
    #[serde(default, deserialize_with = "whole")]
    pub received_bytes: u64,
    #[serde(default, deserialize_with = "whole")]
    pub total_bytes: u64,
    /// Why, while `failed`: `source_unavailable`, `network`, `checksum`,
    /// `storage` or `cancelled`.
    pub failure: Option<String>,
}

/// The chat a call talks to. Its agent receives the call's handoffs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceChatTarget {
    pub project_id: String,
    pub worktree_id: String,
    pub chat_id: String,
}

/// Whether the computer can take a call now, and how to reach it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceCapabilitiesView {
    pub available: bool,
    /// Why not, when unavailable: `disabled`, `speech_models_downloading`,
    /// `speech_models_unavailable`, `speech_models_missing`,
    /// `language_model_unavailable`, `busy`, or `unsupported_version` for a
    /// computer on another call protocol version.
    pub reason: Option<String>,
    /// With `speech_models_downloading` or `speech_models_unavailable`.
    pub speech_models: Option<SpeechModelsView>,
    /// The text model replies come from, as the computer names it.
    pub model_label: Option<String>,
    /// The text model runs on the computer (never a hosted fallback).
    pub model_on_computer: bool,
    /// Short-lived; fetched again for every call.
    pub ice_servers: Vec<IceServerView>,
    pub relay_only: bool,
    /// The computer takes a greeting in [`VoiceService::start`], sends
    /// [`VoiceEventView::GreetingReady`] once it can play it, and waits for
    /// [`VoiceControl::Begin`]. False on a computer that predates it.
    pub answer_on_ready: bool,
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
    /// Answers a call started with a greeting, after
    /// [`VoiceEventView::GreetingReady`]: the greeting plays and listening
    /// starts.
    Begin,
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
        /// `proposed`, `sent`, `working`, `waiting`, `done`, `failed` or
        /// `declined`.
        status: String,
        title: String,
        request: Option<String>,
    },
    /// Speech model download progress, not tied to a call. The last one is
    /// `installed` (ask for capabilities again) or `failed`.
    SpeechModels(SpeechModelsView),
    /// A call started with a greeting can speak: its media is connected and
    /// the greeting's audio is ready to play. Once per call.
    GreetingReady { call_id: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapabilitiesWire {
    #[serde(default, deserialize_with = "whole")]
    version: u64,
    available: bool,
    reason: Option<String>,
    speech_models: Option<SpeechModelsView>,
    language_model: Option<LanguageModelWire>,
    #[serde(default)]
    ice_servers: Vec<IceServerView>,
    #[serde(default)]
    relay_only: bool,
    #[serde(default)]
    answer_on_ready: bool,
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
    /// Epoch milliseconds: a JavaScript number past 2^31, so the desktop's
    /// V8 value is a double.
    expires_at: f64,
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
    },
    #[serde(rename = "speech-models")]
    SpeechModels(SpeechModelsView),
    #[serde(rename = "greeting-ready", rename_all = "camelCase")]
    GreetingReady { call_id: String },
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
            } => Self::Handoff {
                call_id,
                handoff_id,
                status,
                title,
                request,
            },
            EventWire::SpeechModels(models) => Self::SpeechModels(models),
            EventWire::GreetingReady { call_id } => Self::GreetingReady { call_id },
        }
    }
}

/// A whole JavaScript number. The desktop's V8 serializer sends one past
/// 2^31 as a double (a download's byte counts, `expiresAt`), so this takes
/// either form; a negative or fractional part is dropped.
fn whole<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    let number = f64::deserialize(deserializer)?;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(if number.is_finite() && number > 0.0 {
        number.trunc() as u64
    } else {
        0
    })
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
}

impl VoiceService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: Peer) -> Self {
        Self { inner, computer }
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
    /// refuses the channel; that fails, and the phone offers no call. A
    /// computer on another call protocol version is `unsupported_version`.
    pub async fn capabilities(&self) -> Result<VoiceCapabilitiesView, CoreFailure> {
        let wire: CapabilitiesWire = decode(self.signal(json!({"op": "capabilities"})).await?)?;
        if wire.version != PROTOCOL_VERSION {
            return Ok(VoiceCapabilitiesView {
                available: false,
                reason: Some(UNSUPPORTED_VERSION.to_owned()),
                speech_models: None,
                model_label: None,
                model_on_computer: false,
                ice_servers: Vec::new(),
                relay_only: false,
                answer_on_ready: false,
            });
        }
        Ok(VoiceCapabilitiesView {
            available: wire.available,
            reason: wire.reason,
            speech_models: wire.speech_models,
            model_on_computer: wire
                .language_model
                .as_ref()
                .is_some_and(|m| m.placement == "local"),
            model_label: wire.language_model.map(|m| m.label),
            ice_servers: wire.ice_servers,
            relay_only: wire.relay_only,
            answer_on_ready: wire.answer_on_ready,
        })
    }

    /// Offers the phone's media for a call with `target`'s chat; the
    /// computer answers. A chat that is gone or read-only fails with
    /// `voice_call_chat_unavailable`. `greeting` goes only to a computer
    /// whose capabilities say `answer_on_ready`, which refuses no field it
    /// knows; an older one would refuse the start.
    pub async fn start(
        &self,
        call_id: String,
        offer_sdp: String,
        target: VoiceChatTarget,
        greeting: Option<String>,
    ) -> Result<VoiceStartView, CoreFailure> {
        let mut request = json!({
            "op": "start",
            "callId": call_id,
            "offer": {"type": "offer", "sdp": offer_sdp},
            "target": {
                "projectId": target.project_id,
                "worktreeId": target.worktree_id,
                "chatId": target.chat_id,
            },
        });
        if let Some(greeting) = greeting {
            request["greeting"] = Value::String(greeting);
        }
        let wire: StartWire = decode(self.signal(request).await?)?;
        #[allow(clippy::cast_possible_truncation)]
        Ok(VoiceStartView {
            answer_sdp: wire.answer.sdp,
            expires_at: wire.expires_at.trunc() as i64,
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
            VoiceControl::Begin => "begin",
        };
        self.signal(json!({"op": "control", "callId": call_id, "action": action}))
            .await
            .map(drop)
    }

    /// Answers a proposed handoff with a tap instead of a spoken yes or no;
    /// the computer's voice agent sends it.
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
