#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Local,
    Refused,
    NotSent,
    Timeout,
    Ended,
    Http,
}

#[derive(Debug, Clone)]
pub struct RpcFailure {
    pub kind: FailureKind,
    pub code: String,
    pub message: Option<String>,
    pub status: Option<u16>,
    pub protocol_version: Option<u64>,
    pub retry_after: Option<u64>,
    pub step: Option<&'static str>,
}
impl RpcFailure {
    pub fn new(code: &str) -> Self {
        Self {
            kind: FailureKind::Local,
            code: code.into(),
            message: None,
            status: None,
            protocol_version: None,
            retry_after: None,
            step: None,
        }
    }
    pub fn http(status: u16, code: &str) -> Self {
        Self {
            kind: FailureKind::Http,
            status: Some(status),
            ..Self::new(code)
        }
    }
    pub fn of(kind: FailureKind, code: &str, message: &str) -> Self {
        Self {
            kind,
            message: Some(message.into()),
            ..Self::new(code)
        }
    }
    pub fn local(code: &str, message: &str) -> Self {
        Self::of(FailureKind::Local, code, message)
    }
    pub fn with_message(mut self, message: &str) -> Self {
        self.message = Some(message.into());
        self
    }
}
pub type Result<T> = std::result::Result<T, RpcFailure>;
pub fn field<'a>(v: &'a serde_json::Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| RpcFailure::new("invalid_input"))
}
