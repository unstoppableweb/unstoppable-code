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
const EVENT_CAPACITY: usize = 256;
const PROTOCOL_VERSION: u64 = 2;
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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechModelsView {
    pub state: String,
    #[serde(default, deserialize_with = "whole")]
    pub received_bytes: u64,
    #[serde(default, deserialize_with = "whole")]
    pub total_bytes: u64,
    pub failure: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceChatTarget {
    pub project_id: String,
    pub worktree_id: String,
    pub chat_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceCapabilitiesView {
    pub available: bool,
    pub reason: Option<String>,
    pub speech_models: Option<SpeechModelsView>,
    pub model_label: Option<String>,
    pub model_on_computer: bool,
    pub ice_servers: Vec<IceServerView>,
    pub relay_only: bool,
    pub answer_on_ready: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceStartView {
    pub answer_sdp: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceControl {
    Mute,
    Unmute,
    StopSpeaking,
    Begin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceHandoffAnswer {
    Confirm,
    Decline,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceEventView {
    Ice {
        call_id: String,
        candidates: Vec<IceCandidateView>,
    },
    State {
        call_id: String,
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
        status: String,
        title: String,
        request: Option<String>,
    },
    SpeechModels(SpeechModelsView),
    GreetingReady {
        call_id: String,
    },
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

fn whole<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    let number = f64::deserialize(deserializer)?;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(if number.is_finite() && number > 0.0 {
        number.trunc() as u64
    } else {
        0
    })
}

pub struct VoiceEvents {
    rx: mpsc::Receiver<VoiceEventView>,
    _subscription: Subscription,
}

impl VoiceEvents {
    pub async fn next(&mut self) -> Option<VoiceEventView> {
        self.rx.recv().await
    }
}

fn plain(value: &Value) -> Value {
    bridge_value(&desktop_value(value))
}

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

#[derive(Clone)]
pub struct VoiceService {
    inner: Arc<CoreInner>,
    computer: Peer,
}

impl VoiceService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: Peer) -> Self {
        Self { inner, computer }
    }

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

    pub async fn hangup(&self, call_id: String) -> Result<(), CoreFailure> {
        self.signal(json!({"op": "hangup", "callId": call_id}))
            .await
            .map(drop)
    }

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
