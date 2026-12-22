//! The sandboxes this service knows, one JSON file each under its state
//! directory, written atomically. The gateway keeps its own record; this one
//! survives agent and service restarts and is what the inventory reports.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::spec::{Limits, Network, State};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: Uuid,
    pub name: String,
    pub image: String,
    /// The image id pulled at create time; a reset returns to it.
    pub baseline_image_id: String,
    /// The storage root the owner chose; the sandbox lives in
    /// `<root>/WECOMMANDER-Sandboxes/<id>`.
    pub storage_root: PathBuf,
    pub limits: Limits,
    pub network: Network,
    pub state: State,
    #[serde(default)]
    pub state_detail: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

pub const SANDBOX_DIR: &str = "WECOMMANDER-Sandboxes";

impl Record {
    pub fn dir(&self) -> PathBuf {
        self.storage_root
            .join(SANDBOX_DIR)
            .join(self.id.simple().to_string())
    }
    pub fn workspace(&self) -> PathBuf {
        self.dir().join("workspace")
    }
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn open(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir).with_context(|| format!("cannot create {}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        Ok(Store {
            dir: dir.to_path_buf(),
        })
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.dir.join(format!("{}.json", id.simple()))
    }

    pub fn save(&self, record: &Record) -> Result<()> {
        let tmp = self.dir.join(format!(".{}.tmp", record.id.simple()));
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(record)?)?;
        file.sync_all()?;
        fs::rename(&tmp, self.path(record.id))?;
        Ok(())
    }

    pub fn get(&self, id: Uuid) -> Result<Record> {
        let bytes = fs::read(self.path(id)).map_err(|_| anyhow!("sandbox_not_found"))?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub fn remove(&self, id: Uuid) -> Result<()> {
        match fs::remove_file(self.path(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn list(&self) -> Result<Vec<Record>> {
        let mut out = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            match fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice::<Record>(&b).ok())
            {
                Some(r) => out.push(r),
                None => tracing_warn(&format!("skipping unreadable record {}", path.display())),
            }
        }
        out.sort_by_key(|r| r.created_at);
        Ok(out)
    }
}

fn tracing_warn(msg: &str) {
    eprintln!("wecommander-sandboxd: {msg}");
}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(root: &Path) -> Record {
        Record {
            id: Uuid::new_v4(),
            name: "Yerel Test Ortamım".into(),
            image: "node-lts".into(),
            baseline_image_id: "sha256:1".into(),
            storage_root: root.to_path_buf(),
            limits: Limits::default(),
            network: Network::None,
            state: State::Ready,
            state_detail: None,
            created_at: now(),
            updated_at: now(),
        }
    }

    #[test]
    fn records_round_trip_and_list() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(&tmp.path().join("state")).unwrap();
        let r = record(tmp.path());
        store.save(&r).unwrap();
        assert_eq!(store.get(r.id).unwrap(), r);
        assert_eq!(store.list().unwrap().len(), 1);
        store.remove(r.id).unwrap();
        assert!(store.get(r.id).is_err());
        store.remove(r.id).unwrap();
    }

    #[test]
    fn sandbox_folders_come_from_the_id() {
        let r = record(Path::new("/srv"));
        assert_eq!(
            r.workspace(),
            PathBuf::from(format!(
                "/srv/WECOMMANDER-Sandboxes/{}/workspace",
                r.id.simple()
            ))
        );
    }
}
