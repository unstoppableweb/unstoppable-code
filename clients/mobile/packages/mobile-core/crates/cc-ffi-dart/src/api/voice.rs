//! A computer's voice calls (mobile only): signaling for the phone's WebRTC
//! peer connection and the call's events. The computer's voice agent sends
//! handoffs to the call's chat itself. Audio never crosses this boundary.
use super::{core::CoreFailure, handler};
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IceServerView {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IceCandidateView {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    pub sdp_m_line_index: Option<u32>,
}

/// The computer's speech models while it downloads them for a call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechModelsView {
    /// `downloading`, `verifying`, `installed` or `failed`.
    pub state: String,
    pub received_bytes: u64,
    pub total_bytes: u64,
    /// `source_unavailable`, `network`, `checksum`, `storage` or
    /// `cancelled`, while `failed`.
    pub failure: Option<String>,
}

/// The chat a call talks to; its agent receives the call's handoffs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceChatTarget {
    pub project_id: String,
    pub worktree_id: String,
    pub chat_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceCapabilitiesView {
    pub available: bool,
    /// `disabled`, `speech_models_downloading`, `speech_models_unavailable`,
    /// `speech_models_missing`, `language_model_unavailable`, `busy` or
    /// `unsupported_version`, when unavailable.
    pub reason: Option<String>,
    /// With `speech_models_downloading` or `speech_models_unavailable`.
    pub speech_models: Option<SpeechModelsView>,
    pub model_label: Option<String>,
    /// Replies come from a model on the computer (no hosted fallback).
    pub model_on_computer: bool,
    /// Short-lived; fetched again for every call.
    pub ice_servers: Vec<IceServerView>,
    pub relay_only: bool,
    /// The computer takes a greeting in `start`, sends `GreetingReady` once
    /// it can play it, and waits for `VoiceControl::Begin`.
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
    /// Answers a call started with a greeting, after `GreetingReady`.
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
    /// A call started with a greeting can speak now. Once per call.
    GreetingReady {
        call_id: String,
    },
}

impl From<cc_core::SpeechModelsView> for SpeechModelsView {
    fn from(v: cc_core::SpeechModelsView) -> Self {
        Self {
            state: v.state,
            received_bytes: v.received_bytes,
            total_bytes: v.total_bytes,
            failure: v.failure,
        }
    }
}

impl From<VoiceChatTarget> for cc_core::VoiceChatTarget {
    fn from(v: VoiceChatTarget) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            chat_id: v.chat_id,
        }
    }
}

impl From<cc_core::IceServerView> for IceServerView {
    fn from(v: cc_core::IceServerView) -> Self {
        Self {
            urls: v.urls,
            username: v.username,
            credential: v.credential,
        }
    }
}

impl From<cc_core::IceCandidateView> for IceCandidateView {
    fn from(v: cc_core::IceCandidateView) -> Self {
        Self {
            candidate: v.candidate,
            sdp_mid: v.sdp_mid,
            sdp_m_line_index: v.sdp_m_line_index,
        }
    }
}

impl From<IceCandidateView> for cc_core::IceCandidateView {
    fn from(v: IceCandidateView) -> Self {
        Self {
            candidate: v.candidate,
            sdp_mid: v.sdp_mid,
            sdp_m_line_index: v.sdp_m_line_index,
        }
    }
}

impl From<cc_core::VoiceEventView> for VoiceEventView {
    fn from(v: cc_core::VoiceEventView) -> Self {
        use cc_core::VoiceEventView as E;
        match v {
            E::Ice {
                call_id,
                candidates,
            } => Self::Ice {
                call_id,
                candidates: candidates.into_iter().map(Into::into).collect(),
            },
            E::State {
                call_id,
                state,
                reason,
            } => Self::State {
                call_id,
                state,
                reason,
            },
            E::Caption {
                call_id,
                assistant,
                text,
                is_final,
            } => Self::Caption {
                call_id,
                assistant,
                text,
                is_final,
            },
            E::Handoff {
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
            E::SpeechModels(models) => Self::SpeechModels(models.into()),
            E::GreetingReady { call_id } => Self::GreetingReady { call_id },
        }
    }
}

/// One computer's voice calls. Built by `AccountService.voice`.
#[frb(opaque)]
#[derive(Clone)]
pub struct VoiceService {
    inner: cc_core::VoiceService,
}

impl VoiceService {
    pub(crate) fn new(inner: cc_core::VoiceService) -> Self {
        Self { inner }
    }
    /// Whether the computer takes a call now. Fails on a computer that
    /// predates calls; offer none then.
    pub async fn capabilities(&self) -> Result<VoiceCapabilitiesView, CoreFailure> {
        let v = self.inner.capabilities().await?;
        Ok(VoiceCapabilitiesView {
            available: v.available,
            reason: v.reason,
            speech_models: v.speech_models.map(Into::into),
            model_label: v.model_label,
            model_on_computer: v.model_on_computer,
            ice_servers: v.ice_servers.into_iter().map(Into::into).collect(),
            relay_only: v.relay_only,
            answer_on_ready: v.answer_on_ready,
        })
    }
    /// Offers the phone's media for a call with `target`'s chat. Send
    /// `greeting` only when the capabilities say `answer_on_ready`.
    pub async fn start(
        &self,
        call_id: String,
        offer_sdp: String,
        target: VoiceChatTarget,
        greeting: Option<String>,
    ) -> Result<VoiceStartView, CoreFailure> {
        let v = self
            .inner
            .start(call_id, offer_sdp, target.into(), greeting)
            .await?;
        Ok(VoiceStartView {
            answer_sdp: v.answer_sdp,
            expires_at: v.expires_at,
        })
    }
    pub async fn add_ice(
        &self,
        call_id: String,
        candidates: Vec<IceCandidateView>,
    ) -> Result<(), CoreFailure> {
        Ok(self
            .inner
            .add_ice(call_id, candidates.into_iter().map(Into::into).collect())
            .await?)
    }
    pub async fn control(&self, call_id: String, control: VoiceControl) -> Result<(), CoreFailure> {
        let control = match control {
            VoiceControl::Mute => cc_core::VoiceControl::Mute,
            VoiceControl::Unmute => cc_core::VoiceControl::Unmute,
            VoiceControl::StopSpeaking => cc_core::VoiceControl::StopSpeaking,
            VoiceControl::Begin => cc_core::VoiceControl::Begin,
        };
        Ok(self.inner.control(call_id, control).await?)
    }
    pub async fn answer_handoff(
        &self,
        call_id: String,
        handoff_id: String,
        answer: VoiceHandoffAnswer,
    ) -> Result<(), CoreFailure> {
        let answer = match answer {
            VoiceHandoffAnswer::Confirm => cc_core::VoiceHandoffAnswer::Confirm,
            VoiceHandoffAnswer::Decline => cc_core::VoiceHandoffAnswer::Decline,
        };
        Ok(self
            .inner
            .answer_handoff(call_id, handoff_id, answer)
            .await?)
    }
    /// Ends the call. Handed-off work keeps running.
    pub async fn hangup(&self, call_id: String) -> Result<(), CoreFailure> {
        Ok(self.inner.hangup(call_id).await?)
    }
    /// The computer's call events from now on, until the stream is closed.
    pub fn events(&self, sink: StreamSink<VoiceEventView>) {
        let mut events = self.inner.events();
        handler::runtime().spawn(async move {
            while let Some(event) = events.next().await {
                if sink.add(event.into()).is_err() {
                    break;
                }
            }
        });
    }
}
