use crate::copy::computers::{FailureText, failure_text};
pub use cc_protocol::FailureKind;
use cc_protocol::RpcFailure;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreFailure {
    pub kind: FailureKind,
    pub code: String,
    pub message: Option<String>,
    pub status: Option<u16>,
    pub protocol_version: Option<u64>,
    pub retry_after: Option<u64>,
    pub step: Option<String>,
}

impl CoreFailure {
    pub(crate) fn local(code: &str) -> Self {
        RpcFailure::new(code).into()
    }
}

impl From<RpcFailure> for CoreFailure {
    fn from(e: RpcFailure) -> Self {
        let message = if crate::failures::replaced(&e) {
            Some(failure_text(FailureText::RelayReplaced).into())
        } else {
            e.message
        };
        Self {
            kind: e.kind,
            code: e.code,
            message,
            status: e.status,
            protocol_version: e.protocol_version,
            retry_after: e.retry_after,
            step: e.step.map(String::from),
        }
    }
}

impl std::fmt::Display for CoreFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?} {}", self.kind, self.code)
    }
}
impl std::error::Error for CoreFailure {}
