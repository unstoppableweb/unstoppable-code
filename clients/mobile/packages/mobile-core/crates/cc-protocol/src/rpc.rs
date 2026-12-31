use crate::{FailureKind as Kind, Result, RpcFailure as Error, desktop::Unreadable, v8};
use serde_json::{Value, json};

pub const MIN_PROTOCOL: u64 = 7;
pub const TESTED_PROTOCOL: u64 = 36;
pub const APP_VERSION: &str = "mobile-prototype";
pub const ENDED: &str = "The connection to the computer ended.";
pub const LOCAL_CLOSE: &str = "Closed by this device.";
pub const NO_ANSWER: &str = "The desktop peer did not answer. Reconnect to try again.";
pub const NOT_SENT_MESSAGE: &str = "The request could not be sent.";

pub fn ended(code: &str) -> Error {
    Error::of(Kind::Ended, code, ENDED)
}
pub fn not_sent() -> Error {
    Error::of(Kind::NotSent, "session_ended", ENDED)
}
pub fn not_connected() -> Error {
    Error::local("not_connected", "Connect to a computer first.")
}
pub fn no_session() -> Error {
    Error::of(
        Kind::NotSent,
        "not_connected",
        "Connect to a computer first.",
    )
}
pub fn timed_out() -> Error {
    Error::of(Kind::Timeout, "timeout", NO_ANSWER)
}
pub fn send_failed() -> Error {
    Error::local("send_failed", NOT_SENT_MESSAGE)
}
pub fn unwritten() -> Error {
    Error::of(Kind::NotSent, "send_failed", NOT_SENT_MESSAGE)
}
pub fn reply_too_large() -> Error {
    Error::local(
        "reply_too_large",
        "The computer's reply is too large to open on this phone.",
    )
}
pub fn unreadable_reply() -> Error {
    Error::local(
        "unreadable_reply",
        "This phone can't read the computer's reply. Update the app and try again.",
    )
}

pub fn envelope(peer: &str, session: &[u8; 16], kind: u8, body: &[u8]) -> Result<Vec<u8>> {
    let mut frame = vec![1, 22];
    frame.extend(peer.as_bytes());
    frame.push(kind);
    frame.extend(session);
    frame.extend(body);
    if peer.len() != 22 || frame.len() > 65536 {
        return Err(Error::new("invalid_frame"));
    }
    Ok(frame)
}

pub fn refusal(error: &Value) -> Error {
    let message = match error["message"].as_str() {
        Some(message) => {
            let mut units = 0;
            message
                .chars()
                .take_while(|c| {
                    units += c.len_utf16();
                    units <= 4096
                })
                .collect::<String>()
        }
        None => "The desktop refused the request.".into(),
    };
    Error::of(
        Kind::Refused,
        error["code"].as_str().unwrap_or("desktop_refused"),
        &message,
    )
}

pub const WEB_PREVIEW_VERSION: u64 = 1;

pub fn hello_params(version: u64) -> Value {
    json!({
        "version":{"protocolVersion":version,"appVersion":APP_VERSION},
        "webPreview":{"version":WEB_PREVIEW_VERSION},
    })
}

pub fn offers_web_preview(hello: &Value) -> bool {
    let features = v8::plain(&v8::plain(hello)["features"]);
    v8::plain(&features["webPreview"])["version"]
        .as_u64()
        .is_some_and(|v| v >= WEB_PREVIEW_VERSION)
}

pub fn read_version(hello: &Value) -> Result<u64> {
    let version = v8::plain(&v8::plain(hello)["version"])["protocolVersion"]
        .as_u64()
        .filter(|v| *v >= 1)
        .ok_or_else(|| {
            Error::local(
                "unreadable_version",
                "The computer sent an unreadable connection version. Update the desktop app and try again.",
            )
        })?;
    if version < MIN_PROTOCOL {
        let mut error = Error::local(
            "desktop_update_required",
            &format!(
                "Update the desktop app to connect to this computer. Desktop protocol: {version}. Mobile requires {MIN_PROTOCOL} or later."
            ),
        );
        error.protocol_version = Some(version);
        return Err(error);
    }
    Ok(version)
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplyFailure {
    Incompatible,
    Invalid,
    Unexpected,
}

impl ReplyFailure {
    pub fn of(error: Unreadable, desktop_protocol: Option<u64>) -> Self {
        match error {
            _ if desktop_protocol.is_some_and(|v| v > TESTED_PROTOCOL) => Self::Incompatible,
            Unreadable::Invalid => Self::Invalid,
            Unreadable::Unexpected => Self::Unexpected,
        }
    }
    pub fn code(self) -> &'static str {
        match self {
            Self::Incompatible => "incompatible_reply",
            Self::Invalid => "invalid_message",
            Self::Unexpected => "unreadable",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::Incompatible => {
                "Couldn't read this computer. Its desktop app is newer than this phone's app, so update the app on your phone."
            }
            Self::Invalid | Self::Unexpected => {
                "Couldn't read this computer's reply. If this keeps happening, send feedback from Settings."
            }
        }
    }
}

pub fn check_version(hello: &Value, expected: u64) -> Result<()> {
    if read_version(hello)? != expected {
        return Err(Error::local(
            "protocol_changed",
            "The computer connection version changed. Reconnect to try again.",
        ));
    }
    Ok(())
}

pub fn window_state(method: &str, params: &Value, visible: bool) -> Option<Value> {
    if method != "appAdvisor.window" || !params.is_object() {
        return None;
    }
    if !matches!(
        params["action"].as_str(),
        Some("open" | "ensure" | "close" | "focus_main")
    ) {
        return None;
    }
    Some(json!({"open":visible,"focused":visible}))
}
