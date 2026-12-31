use super::{CoreFailure, CoreInner};
use crate::files::{self, Chunk, Content, LocateFailure, Locator, Problem, Reader};
use cc_domain::files::{RootedPath, path_separator, trim_root};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileTabView {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub path: String,
    pub title: String,
    pub folder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileLocationView {
    pub project_id: String,
    pub worktree_id: String,
    pub root: String,
    pub relative_path: String,
    pub separator: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocateOutcome {
    Located { location: FileLocationView },
    Outside,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkOutcome {
    Located { location: FileLocationView },
    NotFound,
    Problem { problem: FileProblem },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileProblem {
    NotFound,
    Unsupported,
    Unavailable,
    OutdatedHost,
    Hidden,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileTextOutcome {
    Text { contents: String, truncated: bool },
    Problem { problem: FileProblem },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileBytesOutcome {
    Bytes { bytes: Vec<u8> },
    Problem { problem: FileProblem },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileChunkOutcome {
    Chunk {
        bytes: Vec<u8>,
        size_bytes: u64,
        version: String,
    },
    TooLarge {
        max_bytes: u64,
    },
    Changed,
    Problem {
        problem: FileProblem,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRootView {
    pub project_id: String,
    pub worktree_id: String,
    pub id: String,
    pub name: String,
    pub path: String,
    pub separator: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootsOutcome {
    Roots { roots: Vec<FileRootView> },
    Problem { problem: FileProblem },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryEntryView {
    pub name: String,
    pub relative_path: String,
    pub is_directory: bool,
    pub is_ignored: bool,
}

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
    pub fn clear(&self) {
        self.locator.clear();
    }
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
    pub fn close(&self) {
        self.reader.close();
    }
}
