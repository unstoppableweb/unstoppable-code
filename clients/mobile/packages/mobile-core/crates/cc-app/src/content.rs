use crate::{
    bridge::Inner,
    chats::Peer,
    error::Error,
    files::whole,
    ports::Responder,
    visuals::{Problem, refusal},
};
use cc_domain::{chat::object, dart::DvMap, feed::OutputRef};
use cc_protocol::dto::desktop_value;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::{Semaphore, oneshot};

const OUTPUT_PAGE_BYTES: u64 = 65_536;
const OUTPUT_REPLY_LIMIT: Duration = Duration::from_secs(15);
const IMAGE_REPLY_LIMIT: Duration = Duration::from_secs(60);
const MAX_IMAGE_READS: usize = 2;
const MAX_OUTPUT_READS: usize = 2;
const IMAGE_ATTEMPTS: usize = 5;
const IMAGE_RETRY_DELAY: Duration = Duration::from_millis(600);

pub(crate) struct Chat {
    pub(crate) project: String,
    pub(crate) worktree: String,
    pub(crate) chat: String,
}

pub(crate) struct OutputPage {
    pub(crate) text: String,
    pub(crate) next_offset: Option<u64>,
}

pub(crate) struct Reader {
    images: Semaphore,
    outputs: Semaphore,
}

impl Default for Reader {
    fn default() -> Self {
        Self {
            images: Semaphore::new(MAX_IMAGE_READS),
            outputs: Semaphore::new(MAX_OUTPUT_READS),
        }
    }
}

impl Reader {
    pub(crate) async fn output(
        &self,
        inner: &Inner,
        computer: &Peer,
        chat: &Chat,
        tool_use: &str,
        output: &OutputRef,
        offset: u64,
    ) -> Result<OutputPage, Problem> {
        let request = json!({
            "projectId": chat.project,
            "worktreeId": chat.worktree,
            "chatId": chat.chat,
            "messageId": output.message_id,
            "toolUseId": tool_use,
            "requestId": crate::chats::uuid(),
            "reference": {
                "version": 1,
                "artifactId": output.artifact_id(),
                "byteLength": output.byte_length,
                "sha256": output.sha256,
                "encoding": output.encoding,
                "mediaType": "text/plain",
            },
            "offset": offset,
            "limit": OUTPUT_PAGE_BYTES,
        });
        let channel = "chat:read-tool-output";
        let page = self
            .read(
                &self.outputs,
                inner,
                computer,
                channel,
                request,
                OUTPUT_REPLY_LIMIT,
            )
            .await?
            .ok_or(Problem::Unavailable)?;
        let text = page.get("text").as_str().ok_or(Problem::Damaged)?;
        let next_offset = if page.get("nextOffset").is_null() {
            None
        } else {
            let next = whole(page.get("nextOffset")).ok_or(Problem::Damaged)?;
            Some(next).filter(|next| *next < output.byte_length)
        };
        let length = whole(page.get("byteLength"));
        let replaced = next_offset.is_none() && length == u64::try_from(text.len()).ok();
        if (length != Some(output.byte_length) && !replaced)
            || next_offset.is_some_and(|next| next <= offset)
        {
            return Err(Problem::Damaged);
        }
        Ok(OutputPage {
            text: text.to_owned(),
            next_offset,
        })
    }

    pub(crate) async fn image(
        &self,
        inner: &Inner,
        computer: &Peer,
        chat: &Chat,
        message: &str,
        ordinal: u32,
    ) -> Result<String, Problem> {
        for attempt in 0..IMAGE_ATTEMPTS {
            if attempt > 0 {
                tokio::time::sleep(IMAGE_RETRY_DELAY).await;
            }
            let request = json!({
                "projectId": chat.project,
                "worktreeId": chat.worktree,
                "chatId": chat.chat,
                "messageId": message,
                "blockOrdinal": ordinal,
            });
            let channel = "chat:read-image-block";
            let image = self
                .read(
                    &self.images,
                    inner,
                    computer,
                    channel,
                    request,
                    IMAGE_REPLY_LIMIT,
                )
                .await?
                .ok_or(Problem::Unavailable)?;
            if image.get("busy").is_true() {
                continue;
            }
            return image
                .get("dataUrl")
                .as_str()
                .map(str::to_owned)
                .ok_or(Problem::Damaged);
        }
        Err(Problem::Damaged)
    }

    async fn read(
        &self,
        slots: &Semaphore,
        inner: &Inner,
        computer: &Peer,
        channel: &str,
        request: Value,
        limit: Duration,
    ) -> Result<Option<DvMap>, Problem> {
        let _slot = slots.acquire().await.map_err(|_| Problem::Unavailable)?;
        let (answer, reply) = oneshot::channel::<Result<Value, Error>>();
        inner
            .invoke(
                computer,
                channel,
                vec![request],
                limit,
                Responder::new(move |result| {
                    let _ = answer.send(result);
                }),
            )
            .map_err(|error| refusal(&error))?;
        let reply = reply
            .await
            .map_err(|_| Problem::Offline)?
            .map_err(|error| refusal(&error))?;
        if reply.is_null() {
            return Ok(None);
        }
        object(&desktop_value(&reply))
            .map(|page| Some(page.clone()))
            .map_err(|_| Problem::Damaged)
    }
}
