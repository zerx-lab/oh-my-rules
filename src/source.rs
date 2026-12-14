//! Where the skills come from: the latest commit of the GitHub repository,
//! kept in the user's cache, or a local directory while developing.

use std::{
    env, fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};

pub const REPO: &str = "zerx-lab/oh-my-rules";
const BRANCH: &str = "main";

#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    Local(PathBuf),
    GitHub { cache: PathBuf },
}

impl Source {
    /// `OH_MY_RULES_SKILLS` names a local skills directory, or `github`.
    /// Unset, a release build reads GitHub and a debug build this checkout.
    pub fn from_env() -> Result<Self> {
        match env::var_os("OH_MY_RULES_SKILLS") {
            Some(value) if value == "github" => Self::github(),
            Some(value) if !value.is_empty() => Ok(Self::Local(value.into())),
            _ if cfg!(debug_assertions) => Ok(Self::Local(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("skills"),
            )),
            _ => Self::github(),
        }
    }

    fn github() -> Result<Self> {
        let cache = dirs::cache_dir()
            .context("无法确定缓存目录")?
            .join("oh-my-rules");
        Ok(Self::GitHub { cache })
    }

    /// The directory holding one directory per skill.
    pub fn skills(&self) -> PathBuf {
        match self {
            Self::Local(dir) => dir.clone(),
            Self::GitHub { cache } => cache.join("skills"),
        }
    }

    /// Brings the skills up to date and says where they came from. Offline,
    /// the last download stands in.
    pub fn sync(&self) -> Result<String> {
        let Self::GitHub { cache } = self else {
            return Ok(format!("本地 {}", self.skills().display()));
        };
        let stamp = cache.join("commit");
        let cached = fs::read_to_string(&stamp)
            .ok()
            .filter(|_| cache.join("skills").is_dir());
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            .user_agent(concat!("oh-my-rules/", env!("CARGO_PKG_VERSION")))
            .build()
            .into();
        let latest = latest(&agent).and_then(|sha| {
            if cached.as_deref() != Some(sha.as_str()) {
                download(&agent, &sha, cache)?;
                fs::write(&stamp, &sha)?;
            }
            Ok(sha)
        });
        match (latest, cached) {
            (Ok(sha), _) => Ok(format!("GitHub {REPO}@{}", &sha[..7])),
            (Err(error), Some(sha)) => Ok(format!(
                "离线缓存 {REPO}@{}（{error:#}）",
                &sha[..7.min(sha.len())]
            )),
            (Err(error), None) => Err(error.context("无法从 GitHub 获取技能")),
        }
    }
}

fn latest(agent: &ureq::Agent) -> Result<String> {
    let sha = agent
        .get(format!(
            "https://api.github.com/repos/{REPO}/commits/{BRANCH}"
        ))
        .header("Accept", "application/vnd.github.sha")
        .call()?
        .body_mut()
        .read_to_string()?;
    let sha = sha.trim();
    ensure!(
        sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        "GitHub 返回的提交号无效"
    );
    Ok(sha.to_owned())
}

/// Replaces `cache/skills` with the commit's `skills/`, keeping the old
/// one until the new one is in place.
fn download(agent: &ureq::Agent, sha: &str, cache: &Path) -> Result<()> {
    let response = agent
        .get(format!("https://codeload.github.com/{REPO}/tar.gz/{sha}"))
        .call()?;
    fs::create_dir_all(cache)?;
    let work = tempfile::Builder::new()
        .prefix(".download-")
        .tempdir_in(cache)?;
    let staged = work.path().join("skills");
    extract(response.into_body().into_reader(), &staged)?;
    let skills = cache.join("skills");
    let old = work.path().join("old");
    let had = skills.exists();
    if had {
        fs::rename(&skills, &old)?;
    }
    if let Err(error) = fs::rename(&staged, &skills) {
        if had {
            fs::rename(&old, &skills)?;
        }
        return Err(error.into());
    }
    work.close()?;
    Ok(())
}

/// Unpacks the `skills/` directory of a GitHub tarball (one top directory,
/// `<repo>-<sha>/`) into `dest`.
fn extract(reader: impl Read, dest: &Path) -> Result<()> {
    fs::create_dir_all(dest)?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(reader));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let mut parts = path.components();
        parts.next();
        if parts.next() != Some(Component::Normal("skills".as_ref())) {
            continue;
        }
        let relative = parts.as_path();
        if relative.as_os_str().is_empty() {
            continue;
        }
        ensure!(
            relative
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
            "压缩包含非法路径：{}",
            path.display()
        );
        let target = dest.join(relative);
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            fs::create_dir_all(&target)?;
        } else if kind.is_file() {
            fs::create_dir_all(target.parent().unwrap())?;
            entry.unpack(&target)?;
        } else {
            bail!("不支持链接或特殊文件：{}", path.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tarball(files: &[(&str, &str, u32)]) -> Result<Vec<u8>> {
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut builder = tar::Builder::new(gz);
        for (path, body, mode) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(*mode);
            header.set_cksum();
            builder.append_data(&mut header, path, body.as_bytes())?;
        }
        Ok(builder.into_inner()?.finish()?)
    }

    #[test]
    fn extracts_only_the_skills_directory() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let dest = dir.path().join("skills");
        let archive = tarball(&[
            ("oh-my-rules-abc/README.md", "readme", 0o644),
            ("oh-my-rules-abc/skills/a/SKILL.md", "skill", 0o644),
            ("oh-my-rules-abc/skills/a/scripts/run.sh", "echo", 0o755),
            ("oh-my-rules-abc/src/skills/b/SKILL.md", "other", 0o644),
        ])?;
        extract(archive.as_slice(), &dest)?;
        assert_eq!(fs::read_to_string(dest.join("a/SKILL.md"))?, "skill");
        assert!(!dest.join("README.md").exists());
        assert!(!dest.join("b").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dest.join("a/scripts/run.sh"))?.permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
        }
        Ok(())
    }

    /// Reaches GitHub: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn fetches_the_latest_skills_from_github() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = Source::GitHub {
            cache: dir.path().to_owned(),
        };
        assert!(source.sync()?.starts_with("GitHub "));
        assert!(source.skills().join("init-memory/SKILL.md").is_file());
        // A second sync finds the same commit and keeps the download.
        assert!(source.sync()?.starts_with("GitHub "));
        Ok(())
    }
}
