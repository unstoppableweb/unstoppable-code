mod diff;
mod grouping;
mod line_suffix;
mod rooted;
mod tabs;

pub use diff::{
    DiffLine, DiffLineKind, Displayed, MAX_CHARACTERS_PER_LINE, MAX_LINES, TooLarge,
    classify_bounded, display_lines, display_text_diff, strip_file_headers,
};
pub use grouping::{
    DirectoryGroup, Summary, compare_directories_like_desktop, group_by_directory, summarize,
};
pub use line_suffix::strip_line_suffix;
pub use rooted::{RootedPath, locate_under_root, path_separator, trim_root};
pub use tabs::{FileTab, file_folder, file_tabs};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedFile {
    pub path: String,
    pub status: String,
    pub committed: bool,
    pub repo_id: Option<String>,
    pub repo_name: Option<String>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
}

pub(crate) fn compare_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
