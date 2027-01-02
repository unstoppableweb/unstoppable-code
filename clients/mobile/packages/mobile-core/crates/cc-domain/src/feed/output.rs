use super::visual::{is_sha256, whole};
use crate::dart::{Dv, DvMap};

const PLAIN_TEXT: &str = "text/plain";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputRef {
    pub message_id: String,
    pub byte_length: u64,
    pub sha256: String,
    pub encoding: String,
}

impl OutputRef {
    pub(super) fn of_tool_result(message_id: &str, block: &DvMap) -> Option<Self> {
        let Dv::Map(reference) = block.get("fullOutputRef") else {
            return None;
        };
        let sha256 = reference.get("sha256").as_str().filter(|s| is_sha256(s))?;
        let encoding = reference
            .get("encoding")
            .as_str()
            .filter(|e| matches!(*e, "utf-8" | "utf-16le"))?;
        let found = Self {
            message_id: message_id.to_owned(),
            byte_length: whole(reference.get("byteLength"))?,
            sha256: sha256.to_owned(),
            encoding: encoding.to_owned(),
        };
        let known = whole(reference.get("version")) == Some(1)
            && reference.get("mediaType").is_str(PLAIN_TEXT)
            && reference.get("artifactId").is_str(&found.artifact_id());
        known.then_some(found)
    }

    pub fn artifact_id(&self) -> String {
        format!("sha256-v1-{}", self.sha256)
    }
}
