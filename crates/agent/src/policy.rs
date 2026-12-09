use anyhow::{anyhow, Context, Result};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

#[derive(Clone)]
pub struct PathPolicy {
    roots: Vec<PathBuf>,
    /// WECOMMANDER's own settings, keys and records: refused even inside an
    /// allowed folder, so an AI given the whole disk still cannot read the
    /// device credential or rewrite its own limits.
    protected: Vec<PathBuf>,
}

pub const PROTECTED_MESSAGE: &str =
    "path is protected: WECOMMANDER's own settings and keys are never available to the AI";

/// The agent's config file and the folders where WECOMMANDER keeps its
/// settings, keys, approvals, undo snapshots and app sign-ins on this computer.
pub fn private_paths(config_path: Option<&Path>) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = config_path.map(Path::to_path_buf).into_iter().collect();
    for base in [dirs::config_dir(), dirs::data_local_dir(), dirs::data_dir()]
        .into_iter()
        .flatten()
    {
        for name in [
            "webrising-commender",
            "WECOMMANDER",
            "WECOMMANDER Center",
            "app.wecommander",
            "app.wecommander.center",
        ] {
            paths.push(base.join(name));
        }
    }
    paths
}

/// The real path of `path`, or of its parent joined with its name when it
/// does not exist yet (so a folder created later still matches).
fn canonical_or_planned(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    if let Ok(real) = fs::canonicalize(path) {
        return Some(real);
    }
    let parent = fs::canonicalize(path.parent()?).ok()?;
    Some(parent.join(path.file_name()?))
}

impl PathPolicy {
    pub fn new(roots: &[PathBuf]) -> Result<Self> {
        let mut canonical = Vec::new();
        for root in roots {
            let path = fs::canonicalize(root)
                .with_context(|| format!("cannot canonicalize allowed root {}", root.display()))?;
            canonical.push(path);
        }
        if canonical.is_empty() {
            return Err(anyhow!("no allowed roots configured"));
        }
        Ok(Self {
            roots: canonical,
            protected: Vec::new(),
        })
    }

    /// Refuses `paths` (and everything under them) even inside an allowed folder.
    pub fn with_protected(mut self, paths: &[PathBuf]) -> Self {
        for path in paths.iter().filter_map(|p| canonical_or_planned(p)) {
            if !self.protected.contains(&path) {
                self.protected.push(path);
            }
        }
        self
    }

    pub fn is_protected(&self, path: &Path) -> bool {
        self.protected.iter().any(|p| path.starts_with(p))
    }

    /// Deleting or moving `path` would take a protected path with it.
    pub fn ensure_holds_nothing_protected(&self, path: &Path) -> Result<()> {
        if self.protected.iter().any(|p| p.starts_with(path)) {
            Err(anyhow!(PROTECTED_MESSAGE))
        } else {
            Ok(())
        }
    }

    pub fn resolve_existing(&self, raw: &str) -> Result<PathBuf> {
        let input = PathBuf::from(raw);
        reject_parent_components(&input)?;
        let canonical = fs::canonicalize(&input)
            .with_context(|| format!("path does not exist: {}", input.display()))?;
        self.ensure_allowed(&canonical)?;
        Ok(canonical)
    }

    pub fn resolve_for_create(&self, raw: &str) -> Result<PathBuf> {
        let input = PathBuf::from(raw);
        reject_parent_components(&input)?;

        // Path::exists follows symlinks and reports false for a dangling
        // symlink. Treating that path as absent would let a later write
        // follow the link to a target outside the allowed roots.
        match fs::symlink_metadata(&input) {
            Ok(_) => return self.resolve_existing(raw),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let mut ancestor = input.as_path();
        let mut suffix: Vec<std::ffi::OsString> = Vec::new();

        loop {
            match fs::symlink_metadata(ancestor) {
                Ok(_) => break,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let name = ancestor
                .file_name()
                .ok_or_else(|| anyhow!("cannot resolve parent for {}", input.display()))?;
            suffix.push(name.to_os_string());
            ancestor = ancestor
                .parent()
                .ok_or_else(|| anyhow!("cannot resolve parent for {}", input.display()))?;
        }

        let mut resolved = fs::canonicalize(ancestor)?;
        self.ensure_allowed(&resolved)?;

        for part in suffix.into_iter().rev() {
            resolved.push(part);
        }
        self.ensure_allowed_lexical(&resolved)?;
        Ok(resolved)
    }

    pub fn ensure_allowed(&self, path: &Path) -> Result<()> {
        if !self.roots.iter().any(|root| path.starts_with(root)) {
            Err(anyhow!("path is outside configured allowed roots"))
        } else if self.is_protected(path) {
            Err(anyhow!(PROTECTED_MESSAGE))
        } else {
            Ok(())
        }
    }

    fn ensure_allowed_lexical(&self, path: &Path) -> Result<()> {
        self.ensure_allowed(path)
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }
}

fn reject_parent_components(path: &Path) -> Result<()> {
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(anyhow!("parent traversal components are not allowed"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs};
    use uuid::Uuid;

    #[test]
    fn rejects_parent_traversal() {
        let base = env::temp_dir().join(format!("commender-policy-{}", Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let policy = PathPolicy::new(std::slice::from_ref(&base)).unwrap();
        assert!(policy.resolve_for_create("../escape").is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_dangling_symlink_create_outside_allowed_root() {
        use std::os::unix::fs::symlink;

        let base = env::temp_dir().join(format!("commander-dangling-{}", Uuid::new_v4()));
        let allowed = base.join("allowed");
        let outside = base.join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let link = allowed.join("new-file");
        let target = outside.join("missing-file");
        symlink(&target, &link).unwrap();

        let policy = PathPolicy::new(std::slice::from_ref(&allowed)).unwrap();
        assert!(policy.resolve_for_create(link.to_str().unwrap()).is_err());
        assert!(!target.exists());

        // An intermediate dangling link must not be mistaken for a missing
        // directory either.
        let intermediate = allowed.join("new-dir");
        symlink(outside.join("missing-dir"), &intermediate).unwrap();
        assert!(policy
            .resolve_for_create(intermediate.join("file").to_str().unwrap())
            .is_err());

        // Legitimate new files within the root still resolve normally.
        assert_eq!(
            policy
                .resolve_for_create(allowed.join("ordinary").to_str().unwrap())
                .unwrap(),
            allowed.join("ordinary")
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn protected_paths_are_refused_inside_an_allowed_folder() {
        let root = env::temp_dir().join(format!("wc-policy-protected-{}", Uuid::new_v4()));
        let private = root.join("settings");
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("agent.json"), b"{}").unwrap();
        fs::write(root.join("notes.txt"), b"x").unwrap();
        let policy = PathPolicy::new(std::slice::from_ref(&root))
            .unwrap()
            .with_protected(&[private.clone(), root.join("later")]);

        assert!(policy
            .resolve_existing(root.join("notes.txt").to_str().unwrap())
            .is_ok());
        for raw in [private.join("agent.json"), private.clone()] {
            let error = policy.resolve_existing(raw.to_str().unwrap()).unwrap_err();
            assert!(error.to_string().contains("protected"), "{error}");
        }
        let error = policy
            .resolve_for_create(private.join("new.json").to_str().unwrap())
            .unwrap_err();
        assert!(error.to_string().contains("protected"));
        // A folder that does not exist yet is protected once it is created.
        assert!(policy
            .resolve_for_create(root.join("later").join("x").to_str().unwrap())
            .is_err());
        // The folder holding a protected one cannot be deleted or moved away.
        let canonical_root = fs::canonicalize(&root).unwrap();
        assert!(policy
            .ensure_holds_nothing_protected(&canonical_root)
            .is_err());
        assert!(policy
            .ensure_holds_nothing_protected(&canonical_root.join("notes.txt"))
            .is_ok());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn private_paths_cover_the_config_file_and_wecommander_folders() {
        let paths = private_paths(Some(Path::new("/srv/agent.json")));
        assert_eq!(paths[0], PathBuf::from("/srv/agent.json"));
        if let Some(config) = dirs::config_dir() {
            assert!(paths.contains(&config.join("webrising-commender")));
        }
    }
}
