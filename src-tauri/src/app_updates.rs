//! Short-lived maintenance gate. Ordinary IPC cannot race an update restart.
use std::fs::File;
use std::sync::{RwLock, RwLockReadGuard};

type Leases = Option<Vec<File>>;
static GATE: RwLock<Leases> = RwLock::new(None);

pub fn operation() -> Result<RwLockReadGuard<'static, Leases>, String> {
    let guard = GATE.read().map_err(|_| "Application update lock failed.")?;
    if guard.is_some() {
        return Err("The application is preparing to update. Try again after restarting.".into());
    }
    Ok(guard)
}

pub fn prepare(acquire: impl FnOnce() -> Result<Vec<File>, String>) -> Result<(), String> {
    let mut guard = GATE
        .try_write()
        .map_err(|_| "Finish the current hub operation first.")?;
    if guard.is_some() {
        return Err("An application update is already pending.".into());
    }
    *guard = Some(acquire()?);
    Ok(())
}

pub fn cancel() -> Result<(), String> {
    *GATE
        .write()
        .map_err(|_| "Application update lock failed.")? = None;
    Ok(())
}

pub fn require_prepared() -> Result<(), String> {
    if GATE
        .read()
        .map_err(|_| "Application update lock failed.")?
        .is_none()
    {
        return Err("Prepare the application update before opening its installer.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_gate_refuses_live_operations_recovers_and_blocks_new_work() {
        let active = operation().unwrap();
        assert!(prepare(|| Ok(Vec::new())).is_err());
        drop(active);
        assert!(prepare(|| Err("A session is active".into())).is_err());
        assert!(operation().is_ok());
        assert!(require_prepared().is_err());
        prepare(|| Ok(Vec::new())).unwrap();
        assert!(require_prepared().is_ok());
        assert!(operation().is_err());
        assert!(prepare(|| Ok(Vec::new())).is_err());
        cancel().unwrap();
        assert!(require_prepared().is_err());
        assert!(operation().is_ok());
    }
}
