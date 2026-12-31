use super::{ChangedFile, compare_utf16};
use std::cmp::Ordering;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryGroup {
    pub repo_id: Option<String>,
    pub repo_name: Option<String>,
    pub directory: String,
    pub files: Vec<(usize, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Summary {
    pub file_count: usize,
    pub insertions: i64,
    pub deletions: i64,
}

fn compare_names(a: &str, b: &str) -> Ordering {
    compare_utf16(&a.to_lowercase(), &b.to_lowercase()).then_with(|| compare_utf16(a, b))
}

pub fn compare_directories_like_desktop(a: &str, b: &str) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    let split = |p: &str| -> Vec<String> {
        if p.is_empty() {
            Vec::new()
        } else {
            p.split('/').map(str::to_owned).collect()
        }
    };
    let (left, right) = (split(a), split(b));
    for (l, r) in left.iter().zip(right.iter()) {
        let cmp = compare_names(l, r);
        if cmp != Ordering::Equal {
            return cmp;
        }
    }
    right.len().cmp(&left.len())
}

pub fn group_by_directory(files: &[&ChangedFile]) -> Vec<DirectoryGroup> {
    let mut groups: Vec<((String, String), DirectoryGroup)> = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let (directory, name) = match file.path.rfind('/') {
            Some(slash) => (&file.path[..slash], &file.path[slash + 1..]),
            None => ("", file.path.as_str()),
        };
        let key = (
            file.repo_id.clone().unwrap_or_default(),
            directory.to_owned(),
        );
        let entry = match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, group)) => group,
            None => {
                groups.push((
                    key,
                    DirectoryGroup {
                        repo_id: None,
                        repo_name: None,
                        directory: directory.to_owned(),
                        files: Vec::new(),
                    },
                ));
                &mut groups.last_mut().expect("just pushed").1
            }
        };
        entry.repo_id.clone_from(&file.repo_id);
        entry.repo_name.clone_from(&file.repo_name);
        entry.files.push((index, name.to_owned()));
    }
    groups.sort_by(|(a, _), (b, _)| {
        compare_names(&a.0, &b.0).then_with(|| compare_directories_like_desktop(&a.1, &b.1))
    });
    groups
        .into_iter()
        .map(|(_, mut group)| {
            group.files.sort_by(|a, b| compare_names(&a.1, &b.1));
            group
        })
        .collect()
}

pub fn summarize(files: &[&ChangedFile]) -> Summary {
    Summary {
        file_count: files.len(),
        insertions: files.iter().map(|f| f.insertions.unwrap_or(0)).sum(),
        deletions: files.iter().map(|f| f.deletions.unwrap_or(0)).sum(),
    }
}
