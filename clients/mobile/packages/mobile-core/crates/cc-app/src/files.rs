//! The files the computer has open in a worktree (P6): locating a file
//! tab under one of its worktree's roots (roots read once per worktree and
//! connection), listing a root's folders to browse them, and reading files
//! for the viewer. Ported from
//! `device_link/files/{tabs,reader}.dart` and
//! `computer_connect/file_viewer_source.dart`; comments cite the Dart
//! rule they keep. The computer resolves every path and refuses reads
//! outside the worktree's roots, so nothing here grants access.
use crate::chats::Peer;
use crate::{bridge::Inner, error::Error};
use cc_domain::{
    chat::object,
    dart::Dv,
    files::{RootedPath, locate_under_root, strip_line_suffix},
};
use cc_protocol::{FailureKind, dto::desktop_value};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::Semaphore;

/// Reads per open viewer, leaving room for chat traffic on the session.
pub(crate) const MAX_CONCURRENT_READS: usize = 2;

/// Why a file tab could not be located.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocateFailure {
    /// No root holds the file, or the roots reply was unreadable
    /// (`DeviceFileReadException`).
    Outside,
    /// The roots could not be read (another `DeviceLinkException`).
    Failed,
}

/// `FileViewerProblem`s a read can end in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Problem {
    NotFound,
    Unsupported,
    Unavailable,
    OutdatedHost,
    /// The file holds secrets an agent was given, so the computer withholds it.
    Hidden,
}

/// One `file:read-content` result.
pub(crate) enum Content {
    Text { text: String, truncated: bool },
    Image(Vec<u8>),
}

type Roots = Shared<BoxFuture<'static, Result<Vec<String>, LocateFailure>>>;

/// One computer's file roots (`DeviceFileLocator`).
#[derive(Default)]
pub(crate) struct Locator {
    roots: Mutex<HashMap<String, Roots>>,
}

async fn call(
    inner: &Inner,
    computer: &Peer,
    channel: &str,
    args: serde_json::Value,
) -> Result<Dv, Error> {
    let rx = inner.request(computer, channel, vec![args])?;
    rx.await
        .unwrap_or_else(|_| Err(cc_protocol::rpc::ended("session_ended")))
        .map(|v| desktop_value(&v))
}

/// `DeviceFileReader.roots()`.
async fn read_roots(
    inner: Arc<Inner>,
    computer: Peer,
    project: String,
    worktree: String,
) -> Result<Vec<String>, LocateFailure> {
    let reply = call(
        &inner,
        &computer,
        "file-tree:roots",
        json!({"projectId": project, "worktreeId": worktree}),
    )
    .await
    .map_err(|_| LocateFailure::Failed)?;
    let response = object(&reply).map_err(|_| LocateFailure::Outside)?;
    let Dv::List(roots) = response.get("roots") else {
        return Err(LocateFailure::Outside);
    };
    Ok(roots
        .iter()
        .filter_map(|root| match root {
            Dv::Map(root) => root.get("absolutePath").as_str().map(str::to_owned),
            _ => None,
        })
        .collect())
}

impl Locator {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Roots>> {
        self.roots.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `locate(tab)`: which root holds `path`. Roots change when
    /// repositories are added, so a miss reads them again next time.
    pub(crate) async fn locate(
        &self,
        inner: Arc<Inner>,
        computer: Peer,
        project: String,
        worktree: String,
        path: String,
    ) -> Result<RootedPath, LocateFailure> {
        let key = format!("{project}/{worktree}");
        let pending = self
            .lock()
            .entry(key.clone())
            .or_insert_with(|| {
                read_roots(inner, computer, project, worktree)
                    .boxed()
                    .shared()
            })
            .clone();
        let located = match pending.clone().await {
            Ok(roots) => locate_under_root(&roots, &path).ok_or(LocateFailure::Outside),
            Err(failure) => Err(failure),
        };
        if located.is_err() {
            self.forget(&key, &pending);
        }
        located
    }

    /// Drops `pending` so the next locate reads the roots again, unless a
    /// newer read (after a `clear`) already replaced it.
    fn forget(&self, key: &str, pending: &Roots) {
        let mut map = self.lock();
        if map.get(key).is_some_and(|f| f.ptr_eq(pending)) {
            map.remove(key);
        }
    }

    /// Forgets cached roots, for example after a reconnect.
    pub(crate) fn clear(&self) {
        self.lock().clear();
    }
}

/// A failed file call as the viewer's problem.
fn refusal(error: &Error) -> Problem {
    // A host that does not pass the channel through answers this code.
    if error.kind == FailureKind::Refused && error.code == "remote_channel_unavailable" {
        Problem::OutdatedHost
    } else {
        Problem::Unavailable
    }
}

/// One of a worktree's roots: a repository, its attachments or the
/// workspace folder.
pub(crate) struct Root {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) absolute_path: String,
}

/// `file-tree:roots`, with each root's ID and name, to browse them.
pub(crate) async fn roots(
    inner: &Inner,
    computer: &Peer,
    project: &str,
    worktree: &str,
) -> Result<Vec<Root>, Problem> {
    let reply = call(
        inner,
        computer,
        "file-tree:roots",
        json!({"projectId": project, "worktreeId": worktree}),
    )
    .await
    .map_err(|error| refusal(&error))?;
    let response = object(&reply).map_err(|_| Problem::Unavailable)?;
    let Dv::List(roots) = response.get("roots") else {
        return Err(Problem::Unavailable);
    };
    Ok(roots
        .iter()
        .filter_map(|root| {
            let Dv::Map(root) = root else { return None };
            Some(Root {
                id: root.get("repoId").as_str()?.to_owned(),
                name: root.get("repoName").as_str()?.to_owned(),
                absolute_path: root.get("absolutePath").as_str()?.to_owned(),
            })
        })
        .collect())
}

/// One entry of a listed folder.
pub(crate) struct Entry {
    pub(crate) name: String,
    /// `/`-separated, under the root.
    pub(crate) relative_path: String,
    pub(crate) directory: bool,
    pub(crate) ignored: bool,
}

/// `file-tree:directory`: the entries of `relative_dir` (empty for the
/// root itself) in the order the computer sorts them. The computer checks
/// the root belongs to the worktree and the folder stays inside it.
pub(crate) async fn directory(
    inner: &Inner,
    computer: &Peer,
    project: &str,
    worktree: &str,
    root: &str,
    relative_dir: &str,
) -> Result<Vec<Entry>, Problem> {
    let reply = call(
        inner,
        computer,
        "file-tree:directory",
        json!({
            "projectId": project,
            "worktreeId": worktree,
            "repoId": root,
            "relativeDir": relative_dir,
        }),
    )
    .await
    .map_err(|error| refusal(&error))?;
    let response = object(&reply).map_err(|_| Problem::Unavailable)?;
    let Dv::List(entries) = response.get("entries") else {
        return Err(Problem::Unavailable);
    };
    Ok(entries
        .iter()
        .filter_map(|entry| {
            let Dv::Map(entry) = entry else { return None };
            Some(Entry {
                name: entry.get("name").as_str()?.to_owned(),
                relative_path: entry.get("relativePath").as_str()?.to_owned(),
                directory: entry.get("kind").as_str() == Some("directory"),
                ignored: entry.get("isIgnored").is_true(),
            })
        })
        .collect())
}

/// `file-reference:resolve` in transcript mode (CAN-5038): the computer
/// path of the one file an agent's link names across the worktree's roots,
/// or `None` when it names no file there. A line suffix (`src/a.ts:12`) is
/// dropped first, as every platform does.
pub(crate) async fn resolve_link(
    inner: &Inner,
    computer: &Peer,
    project: &str,
    worktree: &str,
    href: &str,
) -> Result<Option<String>, Problem> {
    let reply = call(
        inner,
        computer,
        "file-reference:resolve",
        json!({
            "projectId": project,
            "worktreeId": worktree,
            "baseFilePath": "",
            "href": strip_line_suffix(href),
            "mode": "transcript",
        }),
    )
    .await
    .map_err(|error| refusal(&error))?;
    let Dv::Map(response) = reply else {
        return Ok(None);
    };
    let Dv::Map(canonical) = response.get("canonical") else {
        return Ok(None);
    };
    if canonical.get("kind").as_str() != Some("file") {
        return Ok(None);
    }
    Ok(response.get("absolutePath").as_str().map(str::to_owned))
}

/// `data:<type>;base64,<data>`.
fn data_url_bytes(value: &str) -> Option<Vec<u8>> {
    let comma = value.find(',')?;
    if !value.starts_with("data:") || !value[..comma].ends_with(";base64") {
        return None;
    }
    cc_protocol::dto::base64_bytes(&value[comma + 1..])
}

/// One viewer's reads under its file's root (`DeviceFileReader` with
/// `DeviceFileViewerSource`'s failure mapping).
pub(crate) struct Reader {
    location: RootedPath,
    project: String,
    worktree: String,
    slots: Semaphore,
}

impl Reader {
    pub(crate) fn new(location: RootedPath, project: String, worktree: String) -> Self {
        Self {
            location,
            project,
            worktree,
            slots: Semaphore::new(MAX_CONCURRENT_READS),
        }
    }

    /// The viewer closed: queued reads fail without being sent, later
    /// reads at once; reads already sent finish on their own.
    pub(crate) fn close(&self) {
        self.slots.close();
    }

    /// Reads `relative`, a `/`-separated path under the root.
    pub(crate) async fn read(
        &self,
        inner: &Inner,
        computer: &Peer,
        relative: &str,
    ) -> Result<Content, Problem> {
        let Ok(slot) = self.slots.acquire().await else {
            // "The file viewer closed." (`DesktopIpcNotSent`).
            return Err(Problem::Unavailable);
        };
        let reply = call(
            inner,
            computer,
            "file:read-content",
            json!({
                "absolutePath": self.location.absolute(relative),
                "workspaceTarget": {"projectId": self.project, "worktreeId": self.worktree},
            }),
        )
        .await;
        drop(slot);
        let reply = reply.map_err(|error| refusal(&error))?;
        let response = object(&reply).map_err(|_| Problem::Unavailable)?;
        let Dv::Str(content) = response.get("content") else {
            return Err(Problem::Unavailable);
        };
        match response.get("kind").as_str() {
            Some("missing") => Err(Problem::NotFound),
            Some("unsupported") => Err(Problem::Unsupported),
            Some("image") => data_url_bytes(content)
                .map(Content::Image)
                .ok_or(Problem::Unavailable),
            Some("text" | "markdown" | "html") => Ok(Content::Text {
                text: content.clone(),
                truncated: response.get("truncated").is_true(),
            }),
            _ => Err(Problem::Unavailable),
        }
    }

    /// Reads up to `length` bytes of `relative` from `offset`, for a
    /// download (`file:read-range`). `version` pins the file a download
    /// started on, so a change mid-way answers [`Chunk::Changed`].
    pub(crate) async fn read_range(
        &self,
        inner: &Inner,
        computer: &Peer,
        relative: &str,
        offset: u64,
        length: u64,
        version: Option<String>,
    ) -> Result<Chunk, Problem> {
        let Ok(slot) = self.slots.acquire().await else {
            return Err(Problem::Unavailable);
        };
        let mut args = json!({
            "absolutePath": self.location.absolute(relative),
            "workspaceTarget": {"projectId": self.project, "worktreeId": self.worktree},
            "offset": offset,
            "length": length,
        });
        if let Some(version) = version {
            args["version"] = json!(version);
        }
        let reply = call(inner, computer, "file:read-range", args).await;
        drop(slot);
        let reply = reply.map_err(|error| refusal(&error))?;
        let response = object(&reply).map_err(|_| Problem::Unavailable)?;
        match response.get("kind").as_str() {
            Some("missing") => Err(Problem::NotFound),
            Some("hidden") => Err(Problem::Hidden),
            Some("changed") => Ok(Chunk::Changed),
            Some("too-large") => Ok(Chunk::TooLarge {
                max_bytes: whole(response.get("maxBytes")).unwrap_or(0),
            }),
            Some("bytes") => {
                let (Some(content), Some(size_bytes), Some(version)) = (
                    response.get("content").as_str(),
                    whole(response.get("sizeBytes")),
                    response.get("version").as_str(),
                ) else {
                    return Err(Problem::Unavailable);
                };
                let bytes = cc_protocol::dto::base64_bytes(content).ok_or(Problem::Unavailable)?;
                // More than asked for, or past the end, is a broken reply.
                if bytes.len() as u64 > length || offset + bytes.len() as u64 > size_bytes {
                    return Err(Problem::Unavailable);
                }
                Ok(Chunk::Bytes {
                    bytes,
                    size_bytes,
                    version: version.to_owned(),
                })
            }
            _ => Err(Problem::Unavailable),
        }
    }
}

/// A non-negative whole JSON number, as a byte count.
fn whole(value: &Dv) -> Option<u64> {
    value
        .finite()
        .filter(|n| *n >= 0.0 && n.fract() == 0.0 && *n <= u64::MAX as f64)
        .map(|n| n as u64)
}

/// One `file:read-range` result.
pub(crate) enum Chunk {
    Bytes {
        bytes: Vec<u8>,
        size_bytes: u64,
        version: String,
    },
    /// The file is bigger than the computer sends.
    TooLarge { max_bytes: u64 },
    /// The file changed since the download's first chunk.
    Changed,
}
