use crate::{bridge::Inner, chats::Peer, error::Error, files::whole, ports::Responder};
use cc_domain::{chat::object, feed::VisualRef};
use cc_protocol::{
    FailureKind,
    dto::{base64_bytes, desktop_value},
};
use futures_util::stream::{self, StreamExt, TryStreamExt};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::{Semaphore, oneshot};

const RANGE_BYTES: u64 = 1024 * 1024;
const MAX_CONCURRENT_READS: usize = 2;
const REPLY_LIMIT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Problem {
    OutdatedHost,
    Offline,
    Unavailable,
    Damaged,
}

pub(crate) struct Owner {
    pub(crate) project: String,
    pub(crate) worktree: String,
    pub(crate) chat: String,
    pub(crate) message: String,
    pub(crate) tool_use: String,
}

pub(crate) struct Reader {
    slots: Arc<Semaphore>,
}

impl Default for Reader {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(MAX_CONCURRENT_READS)),
        }
    }
}

pub(crate) fn refusal(error: &Error) -> Problem {
    match error.kind {
        FailureKind::Refused if error.code == "remote_channel_unavailable" => Problem::OutdatedHost,
        FailureKind::Refused => Problem::Unavailable,
        _ => Problem::Offline,
    }
}

fn ranges(total: u64) -> Vec<(u64, u64)> {
    if total == 0 {
        return vec![(0, 0)];
    }
    (0..total.div_ceil(RANGE_BYTES))
        .map(|page| page * RANGE_BYTES)
        .map(|offset| (offset, RANGE_BYTES.min(total - offset)))
        .collect()
}

impl Reader {
    pub(crate) async fn read(
        &self,
        inner: &Inner,
        computer: &Peer,
        owner: &Owner,
        visual: &VisualRef,
    ) -> Result<String, Problem> {
        let pages: Vec<Vec<u8>> = stream::iter(ranges(visual.byte_length))
            .map(|(offset, length)| self.range(inner, computer, owner, visual, offset, length))
            .buffered(MAX_CONCURRENT_READS)
            .try_collect()
            .await?;
        let bytes = pages.concat();
        let digest = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if bytes.len() as u64 != visual.byte_length || digest != visual.sha256 {
            return Err(Problem::Damaged);
        }
        String::from_utf8(bytes).map_err(|_| Problem::Damaged)
    }

    async fn range(
        &self,
        inner: &Inner,
        computer: &Peer,
        owner: &Owner,
        visual: &VisualRef,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, Problem> {
        let slot = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| Problem::Unavailable)?;
        let mut reference = json!({
            "version": 1,
            "visualId": visual.visual_id,
            "artifactId": visual.artifact_id(),
            "byteLength": visual.byte_length,
            "sha256": visual.sha256,
            "mediaType": "text/html",
            "title": visual.title,
            "maxHeight": visual.max_height,
        });
        if let Some(heights) = &visual.heights {
            reference["heights"] = json!(heights);
        }
        let (answer, reply) = oneshot::channel();
        inner
            .invoke(
                computer,
                "chat:read-visual",
                vec![json!({
                    "projectId": owner.project,
                    "worktreeId": owner.worktree,
                    "chatId": owner.chat,
                    "messageId": owner.message,
                    "toolUseId": owner.tool_use,
                    "reference": reference,
                    "offset": offset,
                    "limit": length.max(1),
                })],
                REPLY_LIMIT,
                Responder::new(move |result| {
                    drop(slot);
                    let _ = answer.send(result);
                }),
            )
            .map_err(|error| refusal(&error))?;
        let reply = reply
            .await
            .map_err(|_| Problem::Offline)?
            .map_err(|error| refusal(&error))?;
        let reply = desktop_value(&reply);
        let page = object(&reply).map_err(|_| Problem::Damaged)?;
        let bytes = page
            .get("data")
            .as_str()
            .and_then(base64_bytes)
            .ok_or(Problem::Damaged)?;
        let matches = whole(page.get("offset")) == Some(offset)
            && whole(page.get("length")) == Some(length)
            && whole(page.get("byteLength")) == Some(visual.byte_length)
            && page.get("sha256").is_str(&visual.sha256)
            && bytes.len() as u64 == length;
        if matches {
            Ok(bytes)
        } else {
            Err(Problem::Damaged)
        }
    }
}
