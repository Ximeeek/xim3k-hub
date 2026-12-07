//! Generation-scoped cancellation for owned installation work. No client process
//! is selected by name; subprocess ownership remains with io::ProcessJob.
use serde::Serialize;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    fs::File,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

pub const CANCELLED: &str =
    "Installation cancelled. Your previous version and settings are unchanged.";
const RUNNING: u8 = 0;
const CANCEL_REQUESTED: u8 = 1;
const COMMITTING: u8 = 2;
const FINISHED: u8 = 3;

#[derive(Default, Clone)]
pub struct InstallJobs(Arc<Mutex<BTreeMap<String, Arc<Job>>>>);

pub struct Job {
    pub operation_id: String,
    state: AtomicU8,
    stage: Mutex<String>,
    root: PathBuf,
}

#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub operation_id: String,
    pub stage: String,
    pub cancellable: bool,
    pub cancel_requested: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelResult {
    pub accepted: bool,
    pub message: String,
}

thread_local! { static CURRENT: RefCell<Option<Arc<Job>>> = const { RefCell::new(None) }; }

pub struct JobGuard {
    jobs: InstallJobs,
    id: String,
    pub job: Arc<Job>,
    previous: Option<Arc<Job>>,
}
impl InstallJobs {
    pub fn begin(&self, id: &str, root: &Path) -> Result<JobGuard, String> {
        let mut jobs = self
            .0
            .lock()
            .map_err(|_| "Installation tracking is unavailable.")?;
        if jobs.contains_key(id) {
            return Err("This MCP already has an installation in progress.".into());
        }
        let job = Arc::new(Job {
            operation_id: uuid::Uuid::new_v4().to_string(),
            state: AtomicU8::new(RUNNING),
            stage: Mutex::new("starting".into()),
            root: root.into(),
        });
        jobs.insert(id.into(), job.clone());
        let previous = CURRENT.with(|slot| slot.replace(Some(job.clone())));
        Ok(JobGuard {
            jobs: self.clone(),
            id: id.into(),
            job,
            previous,
        })
    }
    pub fn view(&self, id: &str) -> Option<JobView> {
        let job = self.0.lock().ok()?.get(id)?.clone();
        let stage = job.stage.lock().ok()?.clone();
        let state = job.state.load(Ordering::SeqCst);
        Some(JobView {
            id: id.into(),
            operation_id: job.operation_id.clone(),
            stage,
            cancellable: state == RUNNING,
            cancel_requested: state == CANCEL_REQUESTED,
        })
    }
    pub fn progress(&self, id: &str, stage: &str) -> Option<JobView> {
        if let Some(job) = self.0.lock().ok()?.get(id).cloned() {
            if let Ok(mut current) = job.stage.lock() {
                *current = stage.into();
            }
        }
        self.view(id)
    }
    pub fn cancel(&self, id: &str, operation_id: &str) -> Result<CancelResult, String> {
        let jobs = self
            .0
            .lock()
            .map_err(|_| "Installation tracking is unavailable.")?;
        let Some(job) = jobs.get(id).filter(|job| job.operation_id == operation_id) else {
            return Ok(CancelResult { accepted: false, message: "This installation has already finished or was replaced. No other operation was cancelled.".into() });
        };
        let accepted = match job.state.compare_exchange(
            RUNNING,
            CANCEL_REQUESTED,
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            Ok(_) | Err(CANCEL_REQUESTED) => true,
            Err(_) => false,
        };
        Ok(CancelResult {
            accepted,
            message: if accepted {
                "Cancelling this installation…"
            } else {
                "This installation is finishing activation and can no longer be cancelled."
            }
            .into(),
        })
    }
}
impl Job {
    /// Close the cancellation gate before terminal reporting and bookkeeping.
    pub fn finish(&self) -> bool {
        self.state.swap(FINISHED, Ordering::SeqCst) == CANCEL_REQUESTED
    }
    pub fn check(&self) -> Result<(), String> {
        if self.state.load(Ordering::SeqCst) == CANCEL_REQUESTED {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }
    pub fn begin_commit(&self) -> Result<(), String> {
        match self
            .state
            .compare_exchange(RUNNING, COMMITTING, Ordering::SeqCst, Ordering::SeqCst)
        {
            Ok(_) | Err(COMMITTING) => Ok(()),
            Err(CANCEL_REQUESTED) => Err(CANCELLED.into()),
            Err(_) => Err("This installation has already finished.".into()),
        }
    }
}
impl Drop for JobGuard {
    fn drop(&mut self) {
        self.job.state.store(FINISHED, Ordering::SeqCst);
        if let Ok(mut jobs) = self.jobs.0.lock() {
            if jobs
                .get(&self.id)
                .is_some_and(|job| job.operation_id == self.job.operation_id)
            {
                jobs.remove(&self.id);
            }
        }
        CURRENT.with(|slot| {
            slot.replace(self.previous.take());
        });
    }
}
pub fn current() -> Option<Arc<Job>> {
    CURRENT.with(|slot| slot.borrow().clone())
}
pub fn check() -> Result<(), String> {
    current().map_or(Ok(()), |job| job.check())
}
pub fn begin_commit() -> Result<(), String> {
    current().map_or(Ok(()), |job| job.begin_commit())
}

/// Source transfers remain independent. Only disk/CPU-heavy staging work enters
/// one of two shared lanes, including across separate hub processes.
pub fn heavy_lane(root: &Path, waiting: impl Fn()) -> Result<File, String> {
    let directory = root.join("locks/install-lanes");
    std::fs::create_dir_all(&directory)
        .map_err(|_| "Installation worker locks could not be prepared.")?;
    let mut lanes = (0..2)
        .map(|index| {
            std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(directory.join(format!("{index}.lock")))
                .map_err(|_| "Installation worker locks could not be opened.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let started = Instant::now();
    let mut announced = false;
    loop {
        check()?;
        for index in 0..lanes.len() {
            match fs2::FileExt::try_lock_exclusive(&lanes[index]) {
                Ok(()) => return Ok(lanes.swap_remove(index)),
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {}
                Err(_) => {
                    return Err(
                        "Installation worker locks are unavailable. No installation was activated."
                            .into(),
                    )
                }
            }
        }
        if !announced {
            waiting();
            announced = true;
        }
        if started.elapsed() > Duration::from_secs(1800) {
            return Err(
                "Installation workers stayed busy. Retry when the current work finishes.".into(),
            );
        }
        thread::sleep(Duration::from_millis(40));
    }
}

/// Shared content-addressed caches keep frozen lockfile verification intact.
pub fn configure_cache(command: &mut std::process::Command) -> Result<(), String> {
    if let Some(job) = current() {
        let cache = job.root.join("cache/npm");
        std::fs::create_dir_all(&cache)
            .map_err(|_| "The shared package cache could not be prepared.")?;
        command
            .env("npm_config_cache", cache)
            .env("npm_config_prefer_offline", "true")
            .env("npm_config_maxsockets", "8")
            .env("npm_config_update_notifier", "false");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_cancel_and_commit_have_exactly_one_winner() {
        let root = tempfile::tempdir().unwrap();
        let jobs = InstallJobs::default();
        for _ in 0..64 {
            let guard = jobs.begin("reddit", root.path()).unwrap();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let ready = barrier.clone();
            let registry = jobs.clone();
            let token = guard.job.operation_id.clone();
            let cancel = thread::spawn(move || {
                ready.wait();
                registry.cancel("reddit", &token).unwrap().accepted
            });
            barrier.wait();
            let committed = guard.job.begin_commit().is_ok();
            assert_ne!(committed, cancel.join().unwrap());
            assert_eq!(guard.job.finish(), !committed);
            assert!(
                !jobs
                    .cancel("reddit", &guard.job.operation_id)
                    .unwrap()
                    .accepted
            );
        }
    }
    #[test]
    fn five_download_jobs_can_exist_while_two_heavy_lanes_are_occupied() {
        let root = tempfile::tempdir().unwrap();
        let jobs = InstallJobs::default();
        let a = heavy_lane(root.path(), || {}).unwrap();
        let b = heavy_lane(root.path(), || {}).unwrap();
        let guards: Vec<_> = [
            "reddit",
            "elhacker",
            "underc0de",
            "unknowncheats",
            "bugbounty-forum",
        ]
        .into_iter()
        .map(|id| jobs.begin(id, root.path()).unwrap())
        .collect();
        assert_eq!(jobs.0.lock().unwrap().len(), 5);
        assert!(guards.iter().all(|guard| guard.job.check().is_ok()));
        // Drop in reverse because the synchronous worker context nests here;
        // production jobs each occupy their own blocking worker thread.
        for guard in guards.into_iter().rev() {
            drop(guard);
        }
        drop((a, b));
    }
    #[test]
    fn late_cancel_cannot_reach_a_new_generation_or_activation() {
        let root = tempfile::tempdir().unwrap();
        let jobs = InstallJobs::default();
        let first = jobs.begin("reddit", root.path()).unwrap();
        let old = first.job.operation_id.clone();
        assert!(jobs.cancel("reddit", &old).unwrap().accepted);
        assert_eq!(check().unwrap_err(), CANCELLED);
        drop(first);
        let next = jobs.begin("reddit", root.path()).unwrap();
        assert!(!jobs.cancel("reddit", &old).unwrap().accepted);
        check().unwrap();
        next.job.begin_commit().unwrap();
        assert!(
            !jobs
                .cancel("reddit", &next.job.operation_id)
                .unwrap()
                .accepted
        );
    }
    #[test]
    fn cancellation_and_commit_have_one_winner() {
        let root = tempfile::tempdir().unwrap();
        let jobs = InstallJobs::default();
        let job = jobs.begin("reddit", root.path()).unwrap();
        assert!(
            jobs.cancel("reddit", &job.job.operation_id)
                .unwrap()
                .accepted
        );
        assert_eq!(job.job.begin_commit().unwrap_err(), CANCELLED);
    }
    #[test]
    fn parallel_download_jobs_do_not_use_heavy_lanes_and_waiting_is_cancellable() {
        let root = tempfile::tempdir().unwrap();
        let jobs = InstallJobs::default();
        let first = jobs.begin("reddit", root.path()).unwrap();
        let a = heavy_lane(root.path(), || {}).unwrap();
        let b = heavy_lane(root.path(), || {}).unwrap();
        let worker_jobs = jobs.clone();
        let directory = root.path().to_owned();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let job = worker_jobs.begin("elhacker", &directory).unwrap();
            tx.send(job.job.operation_id.clone()).unwrap();
            heavy_lane(&directory, || {}).map(|_| ())
        });
        let id = rx.recv().unwrap();
        assert!(jobs.cancel("elhacker", &id).unwrap().accepted);
        assert_eq!(worker.join().unwrap().unwrap_err(), CANCELLED);
        assert!(jobs.view("reddit").unwrap().cancellable);
        drop((a, b, first));
    }
}
