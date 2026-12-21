//! The files the computer has open in a worktree (architecture §3.5, P6):
//! [`FilesService::locate`] finds a file tab's worktree root (roots are
//! read once per worktree and connection), and a [`FileReader`] reads it
//! and the files it links to for the viewer, at most two at a time.
//! [`FilesService::roots`] and [`FilesService::directory`] browse a
//! worktree's roots one folder at a time, and [`FilesService::resolve_link`]
//! opens a file an agent linked in the transcript.
use super::{CoreFailure, CoreInner};
use crate::files::{self, Chunk, Content, LocateFailure, Locator, Problem, Reader};
use cc_domain::files::{RootedPath, path_separator, trim_root};
use std::sync::Arc;

/// A file tab the computer opened in a worktree, usually from an agent's
/// ShowFiles call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileTabView {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    /// The computer's absolute path.
    pub path: String,
    pub title: String,
    /// The folder holding the file, to tell same-named files apart.
    pub folder: Option<String>,
}

/// A file under one of its worktree's roots.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileLocationView {
    pub project_id: String,
    pub worktree_id: String,
    pub root: String,
    /// `/`-separated, under `root`; the viewer's path.
    pub relative_path: String,
    /// `\` for Windows paths, `/` otherwise.
    pub separator: String,
}

/// Where a file tab is, or why it cannot open here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocateOutcome {
    Located {
        location: FileLocationView,
    },
    /// No root of the worktree holds the file.
    Outside,
    /// The worktree's roots could not be read.
    Failed,
}

/// Where a transcript link's file is, or why it cannot open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkOutcome {
    Located {
        location: FileLocationView,
    },
    /// The link names no file in the worktree: it is outside it, deleted,
    /// a folder, or not a file path at all.
    NotFound,
    Problem {
        problem: FileProblem,
    },
}

/// Why a file cannot be shown (`FileViewerProblem`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileProblem {
    NotFound,
    Unsupported,
    Unavailable,
    OutdatedHost,
    /// The file holds secrets an agent was given, so the computer withholds it.
    Hidden,
}

/// A read as text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileTextOutcome {
    Text { contents: String, truncated: bool },
    Problem { problem: FileProblem },
}

/// A read as bytes (images and the assets a page links to).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileBytesOutcome {
    Bytes { bytes: Vec<u8> },
    Problem { problem: FileProblem },
}

/// One piece of a download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileChunkOutcome {
    /// Bytes from the asked-for offset; `size_bytes` is the whole file's
    /// size and `version` pins it for the next chunk.
    Chunk {
        bytes: Vec<u8>,
        size_bytes: u64,
        version: String,
    },
    /// The file is bigger than the computer sends.
    TooLarge {
        max_bytes: u64,
    },
    /// The file changed since the download started.
    Changed,
    Problem {
        problem: FileProblem,
    },
}

/// One of a worktree's roots, to browse: a repository, its attachments or
/// the workspace folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRootView {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub name: String,
    /// The computer's absolute path, for [`FileLocationView::root`].
    pub path: String,
    /// `\` for Windows paths, `/` otherwise.
    pub separator: String,
}

/// A worktree's roots, or why they could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootsOutcome {
    Roots { roots: Vec<FileRootView> },
    Problem { problem: FileProblem },
}

/// One entry of a listed folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryEntryView {
    pub name: String,
    /// `/`-separated, under the root; a file's viewer path.
    pub relative_path: String,
    pub is_directory: bool,
    /// Git ignores it; the browser dims it.
    pub is_ignored: bool,
}

/// A folder's entries, in the computer's order, or why it could not be
/// listed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirectoryOutcome {
    Entries { entries: Vec<DirectoryEntryView> },
    Problem { problem: FileProblem },
}

fn problem(p: Problem) -> FileProblem {
    match p {
        Problem::NotFound => FileProblem::NotFound,
        Problem::Unsupported => FileProblem::Unsupported,
        Problem::Unavailable => FileProblem::Unavailable,
        Problem::OutdatedHost => FileProblem::OutdatedHost,
        Problem::Hidden => FileProblem::Hidden,
    }
}

/// One computer's files. Built by [`super::AccountService::files`].
#[derive(Clone)]
pub struct FilesService {
    inner: Arc<CoreInner>,
    computer: crate::chats::Peer,
    locator: Arc<Locator>,
}

impl FilesService {
    pub(crate) fn new(inner: Arc<CoreInner>, computer: crate::chats::Peer) -> Self {
        Self {
            inner,
            computer,
            locator: Arc::default(),
        }
    }
    /// Finds which of its worktree's roots holds `tab`. Fails only when
    /// the core shut down or the account it was built in was left.
    pub async fn locate(&self, tab: FileTabView) -> Result<LocateOutcome, CoreFailure> {
        let (locator, app, computer) = (
            self.locator.clone(),
            self.inner.app.clone(),
            self.computer.clone(),
        );
        let scope = computer.scope.clone();
        let (project, worktree) = (tab.project_id.clone(), tab.worktree_id.clone());
        self.inner
            .run(scope.within(async move {
                Ok(
                    match locator
                        .locate(app, computer, project.clone(), worktree.clone(), tab.path)
                        .await
                    {
                        Ok(located) => LocateOutcome::Located {
                            location: FileLocationView {
                                project_id: project,
                                worktree_id: worktree,
                                root: located.root,
                                relative_path: located.relative_path,
                                separator: located.separator.to_string(),
                            },
                        },
                        Err(LocateFailure::Outside) => LocateOutcome::Outside,
                        Err(LocateFailure::Failed) => LocateOutcome::Failed,
                    },
                )
            }))
            .await
    }
    /// The roots of a worktree, read again each call. Fails only when the
    /// core shut down or the account it was built in was left.
    pub async fn roots(
        &self,
        project_id: String,
        worktree_id: String,
    ) -> Result<RootsOutcome, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                Ok(
                    match files::roots(&app, &computer, &project_id, &worktree_id).await {
                        Ok(roots) => RootsOutcome::Roots {
                            roots: roots
                                .into_iter()
                                .map(|root| FileRootView {
                                    project_id: project_id.clone(),
                                    worktree_id: worktree_id.clone(),
                                    separator: path_separator(&root.absolute_path).to_string(),
                                    id: root.id,
                                    name: root.name,
                                    path: trim_root(&root.absolute_path).to_owned(),
                                })
                                .collect(),
                        },
                        Err(p) => RootsOutcome::Problem {
                            problem: problem(p),
                        },
                    },
                )
            }))
            .await
    }
    /// The entries of `relative_dir` under `root` (empty for the root).
    pub async fn directory(
        &self,
        root: FileRootView,
        relative_dir: String,
    ) -> Result<DirectoryOutcome, CoreFailure> {
        let (app, computer) = (self.inner.app.clone(), self.computer.clone());
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                Ok(
                    match files::directory(
                        &app,
                        &computer,
                        &root.project_id,
                        &root.worktree_id,
                        &root.id,
                        &relative_dir,
                    )
                    .await
                    {
                        Ok(entries) => DirectoryOutcome::Entries {
                            entries: entries
                                .into_iter()
                                .map(|entry| DirectoryEntryView {
                                    name: entry.name,
                                    relative_path: entry.relative_path,
                                    is_directory: entry.directory,
                                    is_ignored: entry.ignored,
                                })
                                .collect(),
                        },
                        Err(p) => DirectoryOutcome::Problem {
                            problem: problem(p),
                        },
                    },
                )
            }))
            .await
    }
    /// Finds the file `href`, an agent's transcript link, names in a
    /// worktree. Fails only when the core shut down or the account it was
    /// built in was left.
    pub async fn resolve_link(
        &self,
        project_id: String,
        worktree_id: String,
        href: String,
    ) -> Result<LinkOutcome, CoreFailure> {
        let (locator, app, computer) = (
            self.locator.clone(),
            self.inner.app.clone(),
            self.computer.clone(),
        );
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move {
                let path =
                    match files::resolve_link(&app, &computer, &project_id, &worktree_id, &href)
                        .await
                    {
                        Ok(Some(path)) => path,
                        Ok(None) => return Ok(LinkOutcome::NotFound),
                        Err(p) => {
                            return Ok(LinkOutcome::Problem {
                                problem: problem(p),
                            });
                        }
                    };
                Ok(
                    match locator
                        .locate(app, computer, project_id.clone(), worktree_id.clone(), path)
                        .await
                    {
                        Ok(located) => LinkOutcome::Located {
                            location: FileLocationView {
                                project_id,
                                worktree_id,
                                root: located.root,
                                relative_path: located.relative_path,
                                separator: located.separator.to_string(),
                            },
                        },
                        Err(LocateFailure::Outside) => LinkOutcome::NotFound,
                        Err(LocateFailure::Failed) => LinkOutcome::Problem {
                            problem: FileProblem::Unavailable,
                        },
                    },
                )
            }))
            .await
    }
    /// Forgets the roots read so far (a reconnect).
    pub fn clear(&self) {
        self.locator.clear();
    }
    /// A reader of `location`'s root for one viewer.
    pub fn reader(&self, location: FileLocationView) -> FileReader {
        let rooted = RootedPath {
            root: location.root,
            relative_path: location.relative_path,
            separator: location.separator.chars().next().unwrap_or('/'),
        };
        FileReader {
            inner: self.inner.clone(),
            computer: self.computer.clone(),
            reader: Arc::new(Reader::new(
                rooted,
                location.project_id,
                location.worktree_id,
            )),
        }
    }
}

/// Reads under one file's root for a viewer.
#[derive(Clone)]
pub struct FileReader {
    inner: Arc<CoreInner>,
    computer: crate::chats::Peer,
    reader: Arc<Reader>,
}

impl FileReader {
    async fn read(&self, path: String) -> Result<Result<Content, Problem>, CoreFailure> {
        let (reader, app, computer) = (
            self.reader.clone(),
            self.inner.app.clone(),
            self.computer.clone(),
        );
        let scope = computer.scope.clone();
        self.inner
            .run(scope.within(async move { Ok(reader.read(&app, &computer, &path).await) }))
            .await
    }
    /// `path` (under the root) as text; an image is unsupported.
    pub async fn read_text(&self, path: String) -> Result<FileTextOutcome, CoreFailure> {
        Ok(match self.read(path).await? {
            Ok(Content::Text { text, truncated }) => FileTextOutcome::Text {
                contents: text,
                truncated,
            },
            Ok(Content::Image(_)) => FileTextOutcome::Problem {
                problem: FileProblem::Unsupported,
            },
            Err(p) => FileTextOutcome::Problem {
                problem: problem(p),
            },
        })
    }
    /// `path`'s bytes: an image's, or a whole text's UTF-8 (a cut-off
    /// script or stylesheet would fail in confusing ways).
    pub async fn read_bytes(&self, path: String) -> Result<FileBytesOutcome, CoreFailure> {
        Ok(match self.read(path).await? {
            Ok(Content::Image(bytes)) => FileBytesOutcome::Bytes { bytes },
            Ok(Content::Text {
                truncated: true, ..
            }) => FileBytesOutcome::Problem {
                problem: FileProblem::Unsupported,
            },
            Ok(Content::Text { text, .. }) => FileBytesOutcome::Bytes {
                bytes: text.into_bytes(),
            },
            Err(p) => FileBytesOutcome::Problem {
                problem: problem(p),
            },
        })
    }
    /// Up to `length` bytes of `path` from `offset`, for a download.
    /// `version` is the first chunk's, so a change mid-way is noticed.
    pub async fn read_chunk(
        &self,
        path: String,
        offset: u64,
        length: u64,
        version: Option<String>,
    ) -> Result<FileChunkOutcome, CoreFailure> {
        let (reader, app, computer) = (
            self.reader.clone(),
            self.inner.app.clone(),
            self.computer.clone(),
        );
        let scope = computer.scope.clone();
        let read = self
            .inner
            .run(scope.within(async move {
                Ok(reader
                    .read_range(&app, &computer, &path, offset, length, version)
                    .await)
            }))
            .await?;
        Ok(match read {
            Ok(Chunk::Bytes {
                bytes,
                size_bytes,
                version,
            }) => FileChunkOutcome::Chunk {
                bytes,
                size_bytes,
                version,
            },
            Ok(Chunk::TooLarge { max_bytes }) => FileChunkOutcome::TooLarge { max_bytes },
            Ok(Chunk::Changed) => FileChunkOutcome::Changed,
            Err(p) => FileChunkOutcome::Problem {
                problem: problem(p),
            },
        })
    }
    /// The viewer closed.
    pub fn close(&self) {
        self.reader.close();
    }
}
