use crate::{
    chat::{Thrown, link_string, object},
    dart::{Dv, DvMap},
};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    ProjectGone,
    CoworkProject,
    WorktreeGone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Thrown(Thrown),
    Refused(Refusal),
}

impl From<Thrown> for Fault {
    fn from(t: Thrown) -> Self {
        Self::Thrown(t)
    }
}

pub fn project_items(reply: &Dv) -> Result<Vec<&DvMap>, Thrown> {
    let items = match object(reply)?.get("items") {
        Dv::Null => return Ok(Vec::new()),
        Dv::List(items) => items,
        Dv::Bytes(_) => return Ok(Vec::new()),
        _ => return Err(Thrown::Cast),
    };
    Ok(items
        .iter()
        .filter_map(|item| match item {
            Dv::Map(map) => Some(map),
            _ => None,
        })
        .collect())
}

fn nonempty(value: &Dv) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

pub fn row_id(row: &DvMap) -> Option<&str> {
    nonempty(row.get("uuid")).or_else(|| nonempty(row.get("id")))
}

pub fn row_name(row: &DvMap) -> Option<&str> {
    nonempty(row.get("displayName")).or_else(|| nonempty(row.get("id")))
}

fn rows<'a>(map: &'a DvMap, key: &str) -> Result<&'a [Dv], Thrown> {
    match map.get(key) {
        Dv::Null | Dv::Bytes(_) => Ok(&[]),
        Dv::List(items) => Ok(items),
        _ => Err(Thrown::Cast),
    }
}

pub fn live_project<'a>(reply: &'a Dv, id: &str) -> Result<&'a DvMap, Fault> {
    project_items(reply)?
        .into_iter()
        .find(|row| {
            row.get("id").is_str(id)
                && !row.get("hidden").is_true()
                && row.get("archivedAt").is_null()
        })
        .ok_or(Fault::Refused(Refusal::ProjectGone))
}

#[derive(Debug, Clone, PartialEq)]
pub struct CreateRequest {
    pub multi: bool,
    pub repo_path: Option<String>,
    pub existing: Vec<String>,
}

pub fn create_request(project: &DvMap) -> Result<CreateRequest, Fault> {
    let multi = project.get("type").is_str("multi-repo");
    if project.get("type").is_str("cowork") {
        return Err(Fault::Refused(Refusal::CoworkProject));
    }
    let existing = rows(project, "worktrees")?
        .iter()
        .filter_map(|row| match row {
            Dv::Map(row) => row_name(row).map(str::to_owned),
            _ => None,
        })
        .collect();
    let repo_path = if multi {
        None
    } else {
        Some(link_string(project, "repoPath")?.to_owned())
    };
    Ok(CreateRequest {
        multi,
        repo_path,
        existing,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Created {
    pub id: String,
    pub branch_name: Option<String>,
    pub ready: bool,
}

pub fn created(reply: &Dv) -> Result<Created, Thrown> {
    let result = object(reply)?;
    let id = link_string(result, "id")?.to_owned();
    let branch_name = result
        .get("branchName")
        .cast_str()
        .map_err(|_| Thrown::Cast)?
        .map(str::to_owned);
    Ok(Created {
        id,
        branch_name,
        ready: !result.get("setupPhase").is_str("git-pending"),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Readiness {
    pub ready: bool,
    pub recovery: bool,
}

pub fn readiness(project: &DvMap, worktree_id: &str) -> Result<Readiness, Thrown> {
    let row = rows(project, "worktrees")?
        .iter()
        .find_map(|row| match row {
            Dv::Map(row) if row_id(row) == Some(worktree_id) => Some(row),
            _ => None,
        });
    let Some(row) = row else {
        return Ok(Readiness::default());
    };
    let creation = row.get("creation");
    let state = |s: &str| creation.is_map() && creation.get("state").is_str(s);
    Ok(Readiness {
        ready: row.get("setupPhase").is_str("git-ready") || state("complete"),
        recovery: state("recovery-required"),
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct GitEvent {
    pub project: Dv,
    pub key: String,
    pub failed: bool,
    pub row: DvMap,
}

impl GitEvent {
    pub fn branch_name(&self) -> Result<Option<String>, Thrown> {
        self.row
            .get("branchName")
            .cast_str()
            .map(|s| s.map(str::to_owned))
            .map_err(|_| Thrown::Cast)
    }
}

pub fn git_event(channel: &str, args: &Dv) -> Option<GitEvent> {
    let failed = match channel {
        "worktree:git-ready" => false,
        "worktree:git-failed" => true,
        _ => return None,
    };
    let first = match args {
        Dv::List(items) => items.first()?,
        _ => return None,
    };
    let Dv::Map(row) = first else {
        return None;
    };
    let project = row.get("projectId").clone();
    let key = format!(
        "{}/{}",
        project.dart_string(),
        row.get("worktreeId").dart_string()
    );
    Some(GitEvent {
        project,
        key,
        failed,
        row: row.clone(),
    })
}

#[derive(Debug, Default)]
pub struct GitEvents {
    events: HashMap<String, GitEvent>,
}

const GIT_EVENTS: usize = 32;

impl GitEvents {
    pub fn keep(&mut self, event: GitEvent) {
        if self.events.len() < GIT_EVENTS || self.events.contains_key(&event.key) {
            self.events.insert(event.key.clone(), event);
        }
    }
    pub fn get(&self, key: &str) -> Option<&GitEvent> {
        self.events.get(key)
    }
    pub fn remove(&mut self, key: &str) {
        self.events.remove(key);
    }
    pub fn clear(&mut self) {
        self.events.clear();
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ArchiveRequest {
    pub multi: bool,
    pub repo_path: Option<String>,
    pub remaining: Vec<String>,
    pub created_at: Option<String>,
}

pub fn archive_request(
    reply: &Dv,
    project_id: &str,
    worktree_id: &str,
) -> Result<ArchiveRequest, Fault> {
    let project = project_items(reply)?
        .into_iter()
        .find(|row| row.get("id").is_str(project_id));
    let project = match project {
        Some(p) if p.get("type").is_str("single-repo") || p.get("type").is_str("multi-repo") => p,
        _ => return Err(Fault::Refused(Refusal::ProjectGone)),
    };
    let listed: Vec<&DvMap> = rows(project, "worktrees")?
        .iter()
        .filter_map(|row| match row {
            Dv::Map(row) => Some(row),
            _ => None,
        })
        .collect();
    let target = listed
        .iter()
        .find(|row| row_id(row) == Some(worktree_id))
        .ok_or(Fault::Refused(Refusal::WorktreeGone))?;
    let remaining = listed
        .iter()
        .filter_map(|row| row_id(row))
        .filter(|id| *id != worktree_id)
        .map(str::to_owned)
        .collect();
    let multi = project.get("type").is_str("multi-repo");
    let repo_path = if multi {
        None
    } else {
        Some(link_string(project, "repoPath")?.to_owned())
    };
    Ok(ArchiveRequest {
        multi,
        repo_path,
        remaining,
        created_at: target.get("createdAt").as_str().map(str::to_owned),
    })
}

pub fn archive_refused(response: &Dv) -> bool {
    response.is_map() && matches!(response.get("success"), Dv::Bool(false))
}
