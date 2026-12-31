mod name;
pub use name::repository_name;

use crate::dart::Dv;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClonePhase {
    Cloning,
    AwaitingProject,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloneFailure {
    CloneFailed,
    Unsupported,
    NotSent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddRefusal {
    WaitForClone,
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneRow {
    pub job_id: String,
    pub name: String,
    pub phase: ClonePhase,
    pub failure: Option<CloneFailure>,
}

impl CloneRow {
    pub fn dismissible(&self) -> bool {
        self.phase != ClonePhase::Cloning
    }
}

#[derive(Debug, Clone)]
struct Attempt {
    job_id: String,
    name: String,
    generation: u64,
    phase: ClonePhase,
    workspace_id: Option<String>,
    failure: Option<CloneFailure>,
    answer_lost: bool,
    background_requested: bool,
    pushes: u64,
    hidden: bool,
    acknowledged: bool,
}

impl Attempt {
    fn unresolved(&self) -> bool {
        matches!(self.phase, ClonePhase::Cloning | ClonePhase::Unknown)
    }
    fn blocks_add(&self) -> bool {
        self.phase == ClonePhase::Unknown && !self.acknowledged
    }
    fn row(&self) -> CloneRow {
        CloneRow {
            job_id: self.job_id.clone(),
            name: self.name.clone(),
            phase: self.phase,
            failure: self.failure,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Effects {
    pub changed: bool,
    pub created: bool,
    pub background: Vec<String>,
    pub read_back: bool,
}

impl Effects {
    fn merge(&mut self, other: Effects) {
        self.changed |= other.changed;
        self.created |= other.created;
        self.read_back |= other.read_back;
        self.background.extend(other.background);
    }
}

#[derive(Debug, Default)]
pub struct CloneBook {
    attempts: Vec<Attempt>,
}

pub type PushCounts = Vec<(String, u64)>;

impl CloneBook {
    pub fn rows(&self) -> Vec<CloneRow> {
        self.attempts
            .iter()
            .filter(|a| !a.hidden)
            .map(Attempt::row)
            .collect()
    }
    pub fn unconfirmed(&self) -> Option<CloneRow> {
        self.attempts
            .iter()
            .find(|a| a.blocks_add())
            .map(Attempt::row)
    }
    pub fn add_refusal(&self, discovering: bool) -> Option<AddRefusal> {
        if discovering || self.attempts.iter().any(|a| a.phase == ClonePhase::Cloning) {
            return Some(AddRefusal::WaitForClone);
        }
        self.attempts
            .iter()
            .any(Attempt::blocks_add)
            .then_some(AddRefusal::Unconfirmed)
    }
    pub fn start(&mut self, job_id: String, name: String, generation: u64) {
        self.attempts.push(Attempt {
            job_id,
            name,
            generation,
            phase: ClonePhase::Cloning,
            workspace_id: None,
            failure: None,
            answer_lost: false,
            background_requested: false,
            pushes: 0,
            hidden: false,
            acknowledged: false,
        });
    }

    fn current(&mut self, job_id: &str) -> Option<&mut Attempt> {
        self.attempts
            .iter_mut()
            .find(|a| a.job_id == job_id)
            .filter(|a| a.unresolved())
    }

    pub fn created(&mut self, job_id: &str, workspace_id: String) -> Effects {
        let Some(a) = self.current(job_id) else {
            return Effects::default();
        };
        a.workspace_id = Some(workspace_id);
        a.phase = ClonePhase::AwaitingProject;
        a.hidden = false;
        Effects {
            changed: true,
            created: true,
            ..Effects::default()
        }
    }
    pub fn failed(&mut self, job_id: &str, failure: CloneFailure) -> Effects {
        let Some(a) = self.current(job_id) else {
            return Effects::default();
        };
        a.phase = ClonePhase::Failed;
        a.failure = Some(failure);
        a.hidden = false;
        Effects {
            changed: true,
            ..Effects::default()
        }
    }
    pub fn lost(&mut self, job_id: &str) -> Effects {
        let Some(a) = self.current(job_id) else {
            return Effects::default();
        };
        a.answer_lost = true;
        Effects {
            read_back: true,
            ..Effects::default()
        }
    }
    pub fn answered(&mut self, job_id: &str, reply: &Dv) -> Effects {
        match reply.get("id") {
            Dv::Str(id) if reply.is_map() && !id.is_empty() => self.created(job_id, id.clone()),
            _ => self.lost(job_id),
        }
    }

    fn needs_read_back(a: &Attempt, generation: u64) -> bool {
        a.phase == ClonePhase::Unknown
            || (a.phase == ClonePhase::Cloning && (a.answer_lost || a.generation != generation))
    }
    pub fn wants_read_back(&self, generation: u64) -> bool {
        self.attempts
            .iter()
            .any(|a| Self::needs_read_back(a, generation))
    }
    pub fn push_counts(&self) -> PushCounts {
        self.attempts
            .iter()
            .map(|a| (a.job_id.clone(), a.pushes))
            .collect()
    }
    pub fn read_back(&mut self, jobs: &Dv, generation: u64, seen: &PushCounts) -> Effects {
        let mut effects = Effects::default();
        let Some(jobs) = jobs.elements() else {
            return effects;
        };
        let targets: Vec<String> = self
            .attempts
            .iter()
            .filter(|a| Self::needs_read_back(a, generation))
            .map(|a| a.job_id.clone())
            .collect();
        for job_id in targets {
            let job = jobs
                .iter()
                .find(|job| job.is_map() && job.get("id").is_str(&job_id));
            if let Some(job) = job {
                effects.merge(self.apply(&job_id, job));
                continue;
            }
            let before = seen
                .iter()
                .find(|(id, _)| *id == job_id)
                .map(|(_, pushes)| *pushes);
            if let Some(a) = self.current(&job_id)
                && a.phase == ClonePhase::Cloning
                && before == Some(a.pushes)
            {
                a.phase = ClonePhase::Unknown;
                effects.changed = true;
            }
        }
        effects
    }
    pub fn pushed(&mut self, jobs: &Dv) -> Effects {
        let mut effects = Effects::default();
        let Some(jobs) = jobs.elements() else {
            return effects;
        };
        for job in jobs.into_iter().filter(|j| j.is_map()) {
            let ids: Vec<String> = self
                .attempts
                .iter()
                .filter(|a| job.get("id").is_str(&a.job_id))
                .map(|a| a.job_id.clone())
                .collect();
            for id in ids {
                if let Some(a) = self.attempts.iter_mut().find(|a| a.job_id == id) {
                    a.pushes += 1;
                }
                effects.merge(self.apply(&id, job));
            }
        }
        effects
    }
    fn apply(&mut self, job_id: &str, job: &Dv) -> Effects {
        let mut effects = Effects::default();
        let Some(a) = self.current(job_id) else {
            return effects;
        };
        let status = job.get("status");
        if status.is_str("running") {
            if a.phase == ClonePhase::Unknown {
                a.phase = ClonePhase::Cloning;
                a.hidden = false;
                a.acknowledged = false;
                effects.changed = true;
            }
            if !job.get("background").is_true() && !a.background_requested {
                a.background_requested = true;
                effects.background.push(a.job_id.clone());
            }
        } else if status.is_str("succeeded") {
            if let Dv::Str(id) = job.get("workspaceId")
                && !id.is_empty()
            {
                let id = id.clone();
                effects.merge(self.created(job_id, id));
            }
        } else if status.is_str("failed") {
            effects.merge(self.failed(job_id, CloneFailure::CloneFailed));
        }
        effects
    }
    pub fn background_failed(&mut self, job_id: &str) {
        if let Some(a) = self.attempts.iter_mut().find(|a| a.job_id == job_id) {
            a.background_requested = false;
        }
    }
    pub fn acknowledge(&mut self, job_id: &str) -> bool {
        match self
            .attempts
            .iter_mut()
            .find(|a| a.job_id == job_id && a.phase == ClonePhase::Unknown)
        {
            Some(a) => {
                a.acknowledged = true;
                true
            }
            None => false,
        }
    }
    pub fn is_unknown(&self, job_id: &str) -> bool {
        self.attempts
            .iter()
            .any(|a| a.job_id == job_id && a.phase == ClonePhase::Unknown)
    }
    pub fn dismiss(&mut self, job_id: &str) -> bool {
        let mut changed = false;
        let mut i = 0;
        while i < self.attempts.len() {
            let a = &mut self.attempts[i];
            if a.job_id != job_id || a.phase == ClonePhase::Cloning || a.hidden {
                i += 1;
                continue;
            }
            changed = true;
            if a.phase == ClonePhase::Unknown {
                a.hidden = true;
                i += 1;
            } else {
                self.attempts.remove(i);
            }
        }
        changed
    }
    pub fn retire(&mut self, project_ids: &[String]) -> bool {
        let count = self.attempts.len();
        self.attempts.retain(|a| {
            a.workspace_id
                .as_ref()
                .is_none_or(|id| !project_ids.contains(id))
        });
        self.attempts.len() != count
    }
    pub fn clear(&mut self) {
        self.attempts.clear();
    }
}
