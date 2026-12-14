use std::io::Write;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

/// Result returned after a successful atomic conflict-checked file write.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WriteFileSuccess {
    pub mtime_ms: u64,
    pub sha256: String,
}

/// Structured error returned by `write_file_if_unmodified`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WriteFileError {
    WriteConflict {
        disk_content: String,
        disk_mtime_ms: u64,
        disk_sha256: String,
    },
    IoError {
        message: String,
    },
}

/// Compute lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn io_err(context: &str, err: impl std::fmt::Display) -> WriteFileError {
    WriteFileError::IoError {
        message: format!("{context}: {err}"),
    }
}

/// Synchronously verify disk revision (mtime/SHA-256) and write `content`
/// atomically via a same-directory temporary file and rename.
pub fn write_file_if_unmodified_sync(
    target: &Path,
    content: &str,
    expected_mtime_ms: Option<u64>,
    expected_sha256: Option<&str>,
    force: bool,
) -> Result<WriteFileSuccess, WriteFileError> {
    let existing_meta = std::fs::metadata(target).ok();

    if !force && existing_meta.is_some() {
        let disk_mtime_ms = crate::modified_ms(target);

        if let Some(exp_hash) = expected_sha256 {
            let disk_bytes =
                std::fs::read(target).map_err(|e| io_err("Failed to read target file", e))?;
            let disk_sha256 = sha256_hex(&disk_bytes);
            if !disk_sha256.eq_ignore_ascii_case(exp_hash) {
                return Err(WriteFileError::WriteConflict {
                    disk_content: String::from_utf8_lossy(&disk_bytes).into_owned(),
                    disk_mtime_ms,
                    disk_sha256,
                });
            }
        } else if let Some(exp_mtime) = expected_mtime_ms {
            if disk_mtime_ms != exp_mtime {
                let disk_bytes =
                    std::fs::read(target).map_err(|e| io_err("Failed to read target file", e))?;
                let disk_sha256 = sha256_hex(&disk_bytes);
                return Err(WriteFileError::WriteConflict {
                    disk_content: String::from_utf8_lossy(&disk_bytes).into_owned(),
                    disk_mtime_ms,
                    disk_sha256,
                });
            }
        }
    }

    let parent_dir = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    if !parent_dir.exists() {
        std::fs::create_dir_all(parent_dir)
            .map_err(|e| io_err("Failed to create parent directory", e))?;
    }

    let mut temp = NamedTempFile::new_in(parent_dir)
        .map_err(|e| io_err("Failed to create temporary file", e))?;

    let bytes = content.as_bytes();
    temp.write_all(bytes)
        .map_err(|e| io_err("Failed to write temporary file", e))?;
    temp.flush()
        .map_err(|e| io_err("Failed to flush temporary file", e))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| io_err("Failed to sync temporary file", e))?;

    if let Some(meta) = existing_meta {
        let _ = temp.as_file().set_permissions(meta.permissions());
    }

    temp.persist(target)
        .map_err(|e| io_err("Failed to atomically replace target file", e.error))?;

    let mtime_ms = crate::modified_ms(target);
    let sha256 = sha256_hex(bytes);

    Ok(WriteFileSuccess { mtime_ms, sha256 })
}

#[tauri::command]
pub async fn write_file_if_unmodified(
    path: String,
    content: String,
    expected_mtime_ms: Option<u64>,
    expected_sha256: Option<String>,
    force: bool,
) -> Result<WriteFileSuccess, WriteFileError> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&path);
        write_file_if_unmodified_sync(
            &target,
            &content,
            expected_mtime_ms,
            expected_sha256.as_deref(),
            force,
        )
    })
    .await
    .map_err(|e| io_err("Atomic write task failed", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_when_expected_hash_matches() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("main.tex");
        std::fs::write(&file, "initial content").unwrap();
        let initial_hash = sha256_hex(b"initial content");
        let initial_mtime = crate::modified_ms(&file);

        let res = write_file_if_unmodified_sync(
            &file,
            "updated content",
            Some(initial_mtime),
            Some(&initial_hash),
            false,
        )
        .unwrap();

        assert_eq!(std::fs::read_to_string(&file).unwrap(), "updated content");
        assert_eq!(res.sha256, sha256_hex(b"updated content"));
        assert!(res.mtime_ms > 0);
    }

    #[test]
    fn rejects_stale_hash_and_leaves_disk_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("main.tex");
        std::fs::write(&file, "external edit on disk").unwrap();
        let stale_hash = sha256_hex(b"older base content");

        let err = write_file_if_unmodified_sync(
            &file,
            "my unsaved edits",
            None,
            Some(&stale_hash),
            false,
        )
        .unwrap_err();

        match err {
            WriteFileError::WriteConflict {
                disk_content,
                disk_mtime_ms,
                disk_sha256,
            } => {
                assert_eq!(disk_content, "external edit on disk");
                assert_eq!(disk_sha256, sha256_hex(b"external edit on disk"));
                assert!(disk_mtime_ms > 0);
            }
            other => panic!("expected WriteConflict, got {other:?}"),
        }

        // Disk file must remain untouched.
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "external edit on disk"
        );
    }

    #[test]
    fn rejects_stale_mtime_when_hash_not_provided() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("refs.bib");
        std::fs::write(&file, "@article{a, year={2025}}").unwrap();
        let actual_mtime = crate::modified_ms(&file);
        let stale_mtime = actual_mtime.saturating_sub(5_000);

        let err = write_file_if_unmodified_sync(
            &file,
            "@article{a, year={2024}}",
            Some(stale_mtime),
            None,
            false,
        )
        .unwrap_err();

        assert!(matches!(err, WriteFileError::WriteConflict { .. }));
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "@article{a, year={2025}}"
        );
    }

    #[test]
    fn force_true_overwrites_even_with_stale_hash() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("main.tex");
        std::fs::write(&file, "external edit").unwrap();
        let stale_hash = sha256_hex(b"stale");

        let res = write_file_if_unmodified_sync(
            &file,
            "forced content",
            Some(1),
            Some(&stale_hash),
            true,
        )
        .unwrap();

        assert_eq!(std::fs::read_to_string(&file).unwrap(), "forced content");
        assert_eq!(res.sha256, sha256_hex(b"forced content"));
    }

    #[test]
    fn creates_new_file_atomically_when_target_does_not_exist() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sub").join("new.tex");

        let res = write_file_if_unmodified_sync(&file, "hello", None, None, false).unwrap();

        assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello");
        assert_eq!(res.sha256, sha256_hex(b"hello"));
    }
}
