use super::core::CoreFailure;
use flutter_rust_bridge::frb;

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
pub enum LinkOutcome {
    Located { location: FileLocationView },
    NotFound,
    Problem { problem: FileProblem },
}

impl From<cc_core::LinkOutcome> for LinkOutcome {
    fn from(v: cc_core::LinkOutcome) -> Self {
        match v {
            cc_core::LinkOutcome::Located { location } => Self::Located {
                location: location.into(),
            },
            cc_core::LinkOutcome::NotFound => Self::NotFound,
            cc_core::LinkOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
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

impl From<cc_core::FileRootView> for FileRootView {
    fn from(v: cc_core::FileRootView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            id: v.id,
            name: v.name,
            path: v.path,
            separator: v.separator,
        }
    }
}

impl From<FileRootView> for cc_core::FileRootView {
    fn from(v: FileRootView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            id: v.id,
            name: v.name,
            path: v.path,
            separator: v.separator,
        }
    }
}

impl From<cc_core::RootsOutcome> for RootsOutcome {
    fn from(v: cc_core::RootsOutcome) -> Self {
        match v {
            cc_core::RootsOutcome::Roots { roots } => Self::Roots {
                roots: roots.into_iter().map(Into::into).collect(),
            },
            cc_core::RootsOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::DirectoryEntryView> for DirectoryEntryView {
    fn from(v: cc_core::DirectoryEntryView) -> Self {
        Self {
            name: v.name,
            relative_path: v.relative_path,
            is_directory: v.is_directory,
            is_ignored: v.is_ignored,
        }
    }
}

impl From<cc_core::DirectoryOutcome> for DirectoryOutcome {
    fn from(v: cc_core::DirectoryOutcome) -> Self {
        match v {
            cc_core::DirectoryOutcome::Entries { entries } => Self::Entries {
                entries: entries.into_iter().map(Into::into).collect(),
            },
            cc_core::DirectoryOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::FileTabView> for FileTabView {
    fn from(v: cc_core::FileTabView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            id: v.id,
            path: v.path,
            title: v.title,
            folder: v.folder,
        }
    }
}

impl From<FileTabView> for cc_core::FileTabView {
    fn from(v: FileTabView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            id: v.id,
            path: v.path,
            title: v.title,
            folder: v.folder,
        }
    }
}

impl From<cc_core::FileLocationView> for FileLocationView {
    fn from(v: cc_core::FileLocationView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            root: v.root,
            relative_path: v.relative_path,
            separator: v.separator,
        }
    }
}

impl From<FileLocationView> for cc_core::FileLocationView {
    fn from(v: FileLocationView) -> Self {
        Self {
            project_id: v.project_id,
            worktree_id: v.worktree_id,
            root: v.root,
            relative_path: v.relative_path,
            separator: v.separator,
        }
    }
}

impl From<cc_core::LocateOutcome> for LocateOutcome {
    fn from(v: cc_core::LocateOutcome) -> Self {
        match v {
            cc_core::LocateOutcome::Located { location } => Self::Located {
                location: location.into(),
            },
            cc_core::LocateOutcome::Outside => Self::Outside,
            cc_core::LocateOutcome::Failed => Self::Failed,
        }
    }
}

impl From<LocateOutcome> for cc_core::LocateOutcome {
    fn from(v: LocateOutcome) -> Self {
        match v {
            LocateOutcome::Located { location } => Self::Located {
                location: location.into(),
            },
            LocateOutcome::Outside => Self::Outside,
            LocateOutcome::Failed => Self::Failed,
        }
    }
}

impl From<cc_core::FileProblem> for FileProblem {
    fn from(v: cc_core::FileProblem) -> Self {
        match v {
            cc_core::FileProblem::NotFound => Self::NotFound,
            cc_core::FileProblem::Unsupported => Self::Unsupported,
            cc_core::FileProblem::Unavailable => Self::Unavailable,
            cc_core::FileProblem::OutdatedHost => Self::OutdatedHost,
            cc_core::FileProblem::Hidden => Self::Hidden,
        }
    }
}

impl From<FileProblem> for cc_core::FileProblem {
    fn from(v: FileProblem) -> Self {
        match v {
            FileProblem::NotFound => Self::NotFound,
            FileProblem::Unsupported => Self::Unsupported,
            FileProblem::Unavailable => Self::Unavailable,
            FileProblem::OutdatedHost => Self::OutdatedHost,
            FileProblem::Hidden => Self::Hidden,
        }
    }
}

impl From<cc_core::FileTextOutcome> for FileTextOutcome {
    fn from(v: cc_core::FileTextOutcome) -> Self {
        match v {
            cc_core::FileTextOutcome::Text {
                contents,
                truncated,
            } => Self::Text {
                contents,
                truncated,
            },
            cc_core::FileTextOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<FileTextOutcome> for cc_core::FileTextOutcome {
    fn from(v: FileTextOutcome) -> Self {
        match v {
            FileTextOutcome::Text {
                contents,
                truncated,
            } => Self::Text {
                contents,
                truncated,
            },
            FileTextOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::FileBytesOutcome> for FileBytesOutcome {
    fn from(v: cc_core::FileBytesOutcome) -> Self {
        match v {
            cc_core::FileBytesOutcome::Bytes { bytes } => Self::Bytes { bytes },
            cc_core::FileBytesOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<FileBytesOutcome> for cc_core::FileBytesOutcome {
    fn from(v: FileBytesOutcome) -> Self {
        match v {
            FileBytesOutcome::Bytes { bytes } => Self::Bytes { bytes },
            FileBytesOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

impl From<cc_core::FileChunkOutcome> for FileChunkOutcome {
    fn from(v: cc_core::FileChunkOutcome) -> Self {
        match v {
            cc_core::FileChunkOutcome::Chunk {
                bytes,
                size_bytes,
                version,
            } => Self::Chunk {
                bytes,
                size_bytes,
                version,
            },
            cc_core::FileChunkOutcome::TooLarge { max_bytes } => Self::TooLarge { max_bytes },
            cc_core::FileChunkOutcome::Changed => Self::Changed,
            cc_core::FileChunkOutcome::Problem { problem } => Self::Problem {
                problem: problem.into(),
            },
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct FilesService {
    inner: cc_core::FilesService,
}

impl FilesService {
    pub(crate) fn new(inner: cc_core::FilesService) -> Self {
        Self { inner }
    }
    pub async fn locate(&self, tab: FileTabView) -> Result<LocateOutcome, CoreFailure> {
        self.inner
            .locate(tab.into())
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    pub async fn roots(
        &self,
        project_id: String,
        worktree_id: String,
    ) -> Result<RootsOutcome, CoreFailure> {
        self.inner
            .roots(project_id, worktree_id)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    pub async fn directory(
        &self,
        root: FileRootView,
        relative_dir: String,
    ) -> Result<DirectoryOutcome, CoreFailure> {
        self.inner
            .directory(root.into(), relative_dir)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    pub async fn resolve_link(
        &self,
        project_id: String,
        worktree_id: String,
        href: String,
    ) -> Result<LinkOutcome, CoreFailure> {
        self.inner
            .resolve_link(project_id, worktree_id, href)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn clear(&self) {
        self.inner.clear();
    }
    #[frb(sync)]
    pub fn reader(&self, location: FileLocationView) -> FileReader {
        FileReader {
            inner: self.inner.reader(location.into()),
        }
    }
}

#[frb(opaque)]
#[derive(Clone)]
pub struct FileReader {
    inner: cc_core::FileReader,
}

impl FileReader {
    pub async fn read_text(&self, path: String) -> Result<FileTextOutcome, CoreFailure> {
        self.inner
            .read_text(path)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    pub async fn read_bytes(&self, path: String) -> Result<FileBytesOutcome, CoreFailure> {
        self.inner
            .read_bytes(path)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    pub async fn read_chunk(
        &self,
        path: String,
        offset: u64,
        length: u64,
        version: Option<String>,
    ) -> Result<FileChunkOutcome, CoreFailure> {
        self.inner
            .read_chunk(path, offset, length, version)
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
    #[frb(sync)]
    pub fn close(&self) {
        self.inner.close();
    }
}
