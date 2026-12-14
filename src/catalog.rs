use std::{
    env,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::source::Source;

const RECEIPT: &str = ".oh-my-rules.sha256";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    Refresh,
    Install,
    Update,
    Remove,
}

impl Action {
    pub fn label(self) -> &'static str {
        match self {
            Self::Refresh => "刷新",
            Self::Install => "安装",
            Self::Update => "更新",
            Self::Remove => "卸载",
        }
    }
}

/// The state of one skill in one target: the shared copy, or an agent's
/// link to it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    Available,
    /// The shared copy matches the source.
    Installed,
    /// A link to the shared copy.
    Linked,
    /// The shared copy is older than the source; in an agent's directory, a
    /// copy an earlier version installed, which becomes a link.
    Update,
    Modified,
    External,
}

impl Status {
    pub fn allows(self, action: Action) -> bool {
        matches!(
            (self, action),
            (Self::Available, Action::Install)
                | (Self::Update, Action::Update)
                | (Self::Installed | Self::Linked | Self::Update, Action::Remove)
        )
    }

    pub fn managed(self) -> bool {
        matches!(
            self,
            Self::Installed | Self::Linked | Self::Update | Self::Modified
        )
    }
}

#[derive(Debug, PartialEq)]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// The source cannot be installed; `description` holds the reason.
    pub invalid: bool,
    /// One state per target of the scan, the shared copy first.
    pub states: Vec<Status>,
    /// How many of `states` are the shared copy and its links; the rest are
    /// [`Kind::Former`] directories.
    installs: usize,
    digest: String,
}

impl Skill {
    pub fn matches(&self, term: &str) -> bool {
        term.is_empty()
            || self.name.to_lowercase().contains(term)
            || self.description.to_lowercase().contains(term)
    }

    /// The states of the shared copy and its links.
    pub fn installs(&self) -> &[Status] {
        &self.states[..self.installs]
    }

    /// The states of the [`Kind::Former`] directories.
    pub fn leftovers(&self) -> &[Status] {
        &self.states[self.installs..]
    }

    pub fn allows(&self, action: Action) -> bool {
        let Some((shared, links)) = self.states.split_first() else {
            return false;
        };
        // Links point at the shared copy: it must be ours, or about to be.
        let ready = matches!(shared, Status::Installed | Status::Update)
            || action == Action::Remove
            || (action == Action::Install && shared.allows(action));
        shared.allows(action) || ready && links.iter().any(|s| s.allows(action))
    }
}

/// Where a path starts: the home directory, the XDG config directory, or an
/// environment variable that overrides a directory in the home.
#[derive(Clone, Copy)]
enum Root {
    Home,
    Config,
    Env(&'static str, &'static str),
}

#[derive(Clone, Copy)]
struct Location(Root, &'static str);

const fn home(path: &'static str) -> Location {
    Location(Root::Home, path)
}

const fn config(path: &'static str) -> Location {
    Location(Root::Config, path)
}

const fn env_home(var: &'static str, fallback: &'static str, path: &'static str) -> Location {
    Location(Root::Env(var, fallback), path)
}

/// An agent that loads Agent Skills from a user-wide directory. Directories
/// and detection follow `vercel-labs/skills`; omp follows its own docs.
pub struct Agent {
    pub name: &'static str,
    /// The agent's own skills directory, where it gets a link; `None` when
    /// it reads `~/.agents/skills` itself.
    link: Option<Location>,
    /// For an agent that reads `~/.agents/skills`, the directory of its own
    /// that it reads as well, where an earlier version of this tool put
    /// copies: those are removed, as the agent would load the skill twice.
    former: Option<Location>,
    /// Paths whose presence means the agent is installed.
    markers: &'static [Location],
}

const fn shared(name: &'static str, markers: &'static [Location]) -> Agent {
    Agent {
        name,
        link: None,
        former: None,
        markers,
    }
}

/// An agent that reads `~/.agents/skills` and also `former`, its own
/// directory, where earlier versions of this tool installed.
const fn moved(name: &'static str, former: Location, markers: &'static [Location]) -> Agent {
    Agent {
        name,
        link: None,
        former: Some(former),
        markers,
    }
}

const fn linked(name: &'static str, dir: Location, markers: &'static [Location]) -> Agent {
    Agent {
        name,
        link: Some(dir),
        former: None,
        markers,
    }
}

pub const AGENTS: &[Agent] = &[
    linked(
        "Claude Code",
        env_home("CLAUDE_CONFIG_DIR", ".claude", "skills"),
        &[env_home("CLAUDE_CONFIG_DIR", ".claude", "")],
    ),
    shared("Codex", &[env_home("CODEX_HOME", ".codex", "")]),
    moved("omp", home(".omp/agent/skills"), &[home(".omp")]),
    shared("Pi", &[home(".pi/agent")]),
    moved("OpenCode", config("opencode/skills"), &[config("opencode")]),
    moved("Gemini CLI", home(".gemini/skills"), &[home(".gemini")]),
    linked(
        "Antigravity",
        home(".gemini/config/skills"),
        &[
            home(".gemini/antigravity"),
            home(".gemini/antigravity-ide"),
            home(".gemini/antigravity-cli"),
            home(".gemini/config/skills"),
            home(".gemini/config/config.json"),
        ],
    ),
    moved("Cursor", home(".cursor/skills"), &[home(".cursor")]),
    moved("GitHub Copilot", home(".copilot/skills"), &[home(".copilot")]),
    moved("Amp", config("agents/skills"), &[config("amp")]),
    linked(
        "Windsurf",
        home(".codeium/windsurf/skills"),
        &[home(".codeium/windsurf")],
    ),
    shared("Cline", &[home(".cline")]),
    linked("Roo Code", home(".roo/skills"), &[home(".roo")]),
    moved("Kilo Code", home(".kilo/skills"), &[home(".kilo"), home(".kilocode")]),
    moved("Droid", home(".factory/skills"), &[home(".factory")]),
    linked("Kiro CLI", home(".kiro/skills"), &[home(".kiro")]),
    linked("Qwen Code", home(".qwen/skills"), &[home(".qwen")]),
    shared("Kimi Code CLI", &[home(".kimi-code"), home(".kimi")]),
    linked("Trae", home(".trae/skills"), &[home(".trae")]),
    linked("Trae CN", home(".trae-cn/skills"), &[home(".trae-cn")]),
    linked("Qoder", home(".qoder/skills"), &[home(".qoder")]),
    linked("CodeBuddy", home(".codebuddy/skills"), &[home(".codebuddy")]),
    linked("Lingma", home(".lingma/skills"), &[home(".lingma")]),
    linked("iFlow CLI", home(".iflow/skills"), &[home(".iflow")]),
    linked("Augment", home(".augment/skills"), &[home(".augment")]),
    moved("Goose", config("goose/skills"), &[config("goose")]),
    linked(
        "Crush",
        home(".config/crush/skills"),
        &[home(".config/crush")],
    ),
    linked("OpenHands", home(".openhands/skills"), &[home(".openhands")]),
    linked("Continue", home(".continue/skills"), &[home(".continue")]),
    linked("Junie", home(".junie/skills"), &[home(".junie")]),
    shared("Warp", &[home(".warp")]),
    shared("Zed", &[config("zed")]),
    linked(
        "Mistral Vibe",
        env_home("VIBE_HOME", ".vibe", "skills"),
        &[env_home("VIBE_HOME", ".vibe", "")],
    ),
    linked("OpenClaw", home(".openclaw/skills"), &[home(".openclaw")]),
    linked(
        "Hermes Agent",
        env_home("HERMES_HOME", ".hermes", "skills"),
        &[env_home("HERMES_HOME", ".hermes", "")],
    ),
    linked(
        "Grok Build",
        env_home("GROK_HOME", ".grok", "skills"),
        &[env_home("GROK_HOME", ".grok", "")],
    ),
    linked(
        "Devin for Terminal",
        config("devin/skills"),
        &[config("devin")],
    ),
];

const _: () = assert!(AGENTS.len() <= u64::BITS as usize);

/// The agents chosen as install targets, by index into [`AGENTS`].
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Selection(u64);

impl Selection {
    pub fn has(self, agent: usize) -> bool {
        self.0 >> agent & 1 == 1
    }

    pub fn with(self, agent: usize, on: bool) -> Self {
        if on {
            Self(self.0 | 1 << agent)
        } else {
            Self(self.0 & !(1 << agent))
        }
    }

    pub fn len(self) -> usize {
        self.0.count_ones() as usize
    }

    /// The selected agents' names, one per line: stable when agents are
    /// added or reordered.
    pub fn names(self) -> String {
        let names: Vec<_> = (AGENTS.iter().enumerate())
            .filter(|(i, _)| self.has(*i))
            .map(|(_, a)| a.name)
            .collect();
        names.join("\n")
    }

    /// The agents named in `text`, as [`Selection::names`] writes it;
    /// names no agent has are left out.
    pub fn parse(text: &str) -> Self {
        text.lines()
            .filter_map(|name| AGENTS.iter().position(|a| a.name == name))
            .fold(Self::default(), |s, i| s.with(i, true))
    }
}

/// An agent's skills directory on this machine.
#[derive(Clone, PartialEq)]
pub struct Place {
    pub dir: PathBuf,
    /// The agent gets links in `dir`; otherwise `dir` is the shared one.
    pub linked: bool,
    /// See [`Agent::former`].
    former: Option<PathBuf>,
    pub detected: bool,
}

/// What a target directory holds for each skill.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    /// `~/.agents/skills`, the one real copy.
    Store,
    /// An agent's directory, with links to the real copy.
    Link,
    /// An agent's directory that should hold nothing of this tool's: an
    /// earlier version's copy there is removed on install, update or
    /// removal.
    Former,
}

/// A skills directory and the selected agents that load it. A list holds
/// the shared directory first, then the [`Kind::Link`] targets, then the
/// [`Kind::Former`] ones.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub dir: PathBuf,
    pub agents: Vec<usize>,
    pub kind: Kind,
}

impl Target {
    pub fn label(&self) -> String {
        let names: Vec<_> = self.agents.iter().map(|&i| AGENTS[i].name).collect();
        match (self.kind, names.is_empty()) {
            (Kind::Link, _) => names.join("、"),
            (Kind::Former, _) => format!("旧版副本 · {}", names.join("、")),
            (Kind::Store, true) => "共享副本".to_owned(),
            (Kind::Store, false) => format!("共享副本 · {}", names.join("、")),
        }
    }
}

#[derive(Clone, PartialEq)]
pub struct Catalog {
    source: Source,
    skills: PathBuf,
    home: PathBuf,
    /// `~/.agents/skills`: the one real copy of every installed skill.
    store: PathBuf,
    /// One per agent, in the order of [`AGENTS`].
    pub places: Vec<Place>,
}

impl Catalog {
    pub fn local() -> Result<Self> {
        let home = env::home_dir()
            .filter(|path| path.is_absolute())
            .context("无法确定用户主目录，请检查主目录设置")?;
        Ok(Self::new(Source::from_env()?, home, |name| env::var_os(name)))
    }

    fn new(source: Source, home: PathBuf, var: impl Fn(&str) -> Option<OsString>) -> Self {
        let var = |name: &str| {
            var(name)
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
        };
        let config = var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
        let resolve = |Location(root, path): Location| {
            let base = match root {
                Root::Home => home.clone(),
                Root::Config => config.clone(),
                Root::Env(name, fallback) => var(name).unwrap_or_else(|| home.join(fallback)),
            };
            if path.is_empty() { base } else { base.join(path) }
        };
        let store = home.join(".agents/skills");
        let places = AGENTS
            .iter()
            .map(|agent| Place {
                dir: agent.link.map_or_else(|| store.clone(), resolve),
                linked: agent.link.is_some(),
                former: agent.former.map(resolve),
                detected: agent.markers.iter().any(|m| resolve(*m).exists()),
            })
            .collect();
        Self {
            skills: source.skills(),
            source,
            home,
            store,
            places,
        }
    }

    /// Updates the skills from their source; says where they came from.
    pub fn sync(&self) -> Result<String> {
        self.source.sync()
    }

    /// The agents found on this machine.
    pub fn detected(&self) -> Selection {
        (self.places.iter().enumerate())
            .filter(|(_, place)| place.detected)
            .fold(Selection::default(), |s, (i, _)| s.with(i, true))
    }

    /// The shared directory, with the selected agents that read it, then
    /// the distinct directories of the selected agents that need links,
    /// then the selected agents' former directories.
    pub fn targets(&self, selection: Selection) -> Vec<Target> {
        let mut targets = vec![Target {
            dir: self.store.clone(),
            agents: Vec::new(),
            kind: Kind::Store,
        }];
        let mut formers: Vec<Target> = Vec::new();
        let add = |list: &mut Vec<Target>, dir: &Path, i, kind| {
            match list.iter_mut().find(|t| t.dir == dir) {
                Some(target) => target.agents.push(i),
                None => list.push(Target {
                    dir: dir.to_owned(),
                    agents: vec![i],
                    kind,
                }),
            }
        };
        for (i, place) in self.places.iter().enumerate() {
            if !selection.has(i) {
                continue;
            }
            add(&mut targets, &place.dir, i, Kind::Link);
            if let Some(dir) = &place.former {
                add(&mut formers, dir, i, Kind::Former);
            }
        }
        targets.append(&mut formers);
        targets
    }

    /// `path` with the home directory written as `~`.
    pub fn display(&self, path: &Path) -> String {
        match path.strip_prefix(&self.home) {
            Ok(rest) => Path::new("~").join(rest).display().to_string(),
            Err(_) => path.display().to_string(),
        }
    }

    pub fn scan(&self, targets: &[Target]) -> Result<Vec<Arc<Skill>>> {
        let mut skills = Vec::new();
        for entry in fs::read_dir(&self.skills).context("无法读取技能目录")? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("技能目录名不是 UTF-8"))?;
            if name.starts_with('.') || !entry.file_type()?.is_dir() {
                continue;
            }
            let skill = self.inspect(&name, targets).unwrap_or_else(|err| Skill {
                name,
                description: format!("{err:#}"),
                invalid: true,
                states: Vec::new(),
                installs: 0,
                digest: String::new(),
            });
            skills.push(Arc::new(skill));
        }
        skills.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        Ok(skills)
    }

    fn inspect(&self, name: &str, targets: &[Target]) -> Result<Skill> {
        #[derive(Deserialize)]
        struct Metadata {
            name: String,
            description: String,
        }

        let source = self.skills.join(name);
        let digest = fingerprint(&source, false)?;
        let doc = fs::read_to_string(source.join("SKILL.md")).context("无法读取 SKILL.md")?;
        let mut lines = doc.lines();
        ensure!(lines.next() == Some("---"), "SKILL.md 缺少 YAML 头部");
        let mut yaml = String::new();
        loop {
            let line = lines.next().context("SKILL.md 的 YAML 头部未闭合")?;
            if line.trim_end() == "---" {
                break;
            }
            yaml.push_str(line);
            yaml.push('\n');
        }
        let meta: Metadata = serde_yaml_ng::from_str(&yaml).context("SKILL.md 元数据无效")?;
        ensure!(
            meta.name == name && !meta.description.trim().is_empty(),
            "技能名应与目录一致，描述不能为空"
        );
        let store = self.store.join(name);
        let states = targets
            .iter()
            .map(|t| match t.kind {
                Kind::Store => self.status(&t.dir.join(name), &digest),
                Kind::Link => self.link_status(&t.dir.join(name), &store),
                Kind::Former => self.former_status(&t.dir.join(name)),
            })
            .collect::<Result<_>>()?;
        Ok(Skill {
            name: meta.name,
            description: meta.description,
            invalid: false,
            states,
            installs: targets.iter().filter(|t| t.kind != Kind::Former).count(),
            digest,
        })
    }

    /// Whether `path` and the directories above it, from the home (or,
    /// outside it, its parent) down, are real directories: a link or a
    /// file there belongs to someone else.
    fn walk(&self, path: &Path) -> Result<Option<Status>> {
        ensure!(self.home.is_dir(), "用户主目录不存在");
        let stop = if path.starts_with(&self.home) {
            self.home.as_path()
        } else {
            path.parent().and_then(Path::parent).unwrap_or(Path::new("/"))
        };
        let mut chain: Vec<&Path> = path.ancestors().take_while(|p| *p != stop).collect();
        chain.reverse();
        for path in chain {
            match path.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Some(Status::Available)),
                Err(e) => return Err(e.into()),
                Ok(m) if !m.is_dir() => return Ok(Some(Status::External)),
                _ => {}
            }
        }
        Ok(None)
    }

    /// The state of a copy against its receipt; `source` is the digest of
    /// the skill now, `None` for a copy that is to become a link.
    fn copy_status(dest: &Path, source: Option<&str>) -> Result<Status> {
        let receipt = dest.join(RECEIPT);
        if !receipt.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Ok(Status::External);
        }
        let installed = fs::read_to_string(receipt)?;
        Ok(if fingerprint(dest, true)? != installed {
            Status::Modified
        } else if source.is_some_and(|s| s == installed) {
            Status::Installed
        } else {
            Status::Update
        })
    }

    fn status(&self, dest: &Path, source: &str) -> Result<Status> {
        match self.walk(dest)? {
            Some(status) => Ok(status),
            None => Self::copy_status(dest, Some(source)),
        }
    }

    fn link_status(&self, dest: &Path, store: &Path) -> Result<Status> {
        if let Some(status) = self.walk(dest.parent().unwrap())? {
            return Ok(status);
        }
        let meta = match dest.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Status::Available),
            Err(e) => return Err(e.into()),
            Ok(meta) => meta,
        };
        if meta.is_symlink() {
            Ok(if points_to(dest, store) {
                Status::Linked
            } else {
                Status::External
            })
        } else if meta.is_dir() {
            Self::copy_status(dest, None)
        } else {
            Ok(Status::External)
        }
    }

    /// The state of a directory that should not hold the skill: `Update`
    /// for an earlier version's copy of it, which is to go.
    fn former_status(&self, dest: &Path) -> Result<Status> {
        if let Some(status) = self.walk(dest.parent().unwrap())? {
            return Ok(status);
        }
        match dest.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Status::Available),
            Err(e) => Err(e.into()),
            Ok(meta) if meta.is_dir() => Self::copy_status(dest, None),
            Ok(_) => Ok(Status::External),
        }
    }

    /// Runs `action` in each target whose state allows it, going on past a
    /// failed one: the shared copy first, its links after; for removal the
    /// links first, every agent's included, so none is left dangling. An
    /// earlier version's copy in a [`Kind::Former`] directory goes once the
    /// shared copy is in place, or on removal. Returns how many copies and
    /// links changed.
    pub fn apply(&self, skill: &Skill, targets: &[Target], action: Action) -> Result<usize> {
        ensure!(
            skill.states.len() == targets.len()
                && targets.first().is_some_and(|t| t.kind == Kind::Store),
            "安装目标已变化，请刷新后重试"
        );
        let store = self.store.join(&skill.name);
        let mut done = 0;
        let mut failed = Vec::new();
        let mut record = |label: String, result: Result<()>| match result {
            Ok(()) => done += 1,
            Err(error) => failed.push(format!("{label}：{error:#}")),
        };
        let copy = skill.states[0].allows(action);
        if copy && action != Action::Remove {
            record(targets[0].label(), self.apply_at(&store, skill, action));
        }
        let ready = action == Action::Remove
            || self
                .status(&store, &skill.digest)
                .is_ok_and(|s| matches!(s, Status::Installed | Status::Update));
        for (target, state) in targets[1..].iter().zip(&skill.states[1..]) {
            let dest = target.dir.join(&skill.name);
            let result = match target.kind {
                Kind::Former if *state != Status::Update => continue,
                Kind::Former if ready => self.drop_copy(&dest),
                _ if !state.allows(action) => continue,
                _ if ready => self.link_at(&dest, &store, action),
                _ => Err(anyhow::anyhow!("共享副本未安装或不受本工具管理")),
            };
            record(target.label(), result);
        }
        if action == Action::Remove {
            let mut others: Vec<&Path> = (self.places.iter())
                .filter(|p| p.linked && !targets.iter().any(|t| t.dir == p.dir))
                .map(|p| p.dir.as_path())
                .collect();
            others.dedup();
            for dir in others {
                let dest = dir.join(&skill.name);
                if self.link_status(&dest, &store).ok() == Some(Status::Linked) {
                    record(self.display(&dest), unlink(&dest).map_err(Into::into));
                }
            }
            if copy {
                record(targets[0].label(), self.apply_at(&store, skill, action));
            }
        }
        ensure!(failed.is_empty(), "{}", failed.join("；"));
        Ok(done)
    }

    fn apply_at(&self, dest: &Path, skill: &Skill, action: Action) -> Result<()> {
        let parent = dest.parent().unwrap();
        let allowed = || -> Result<()> {
            ensure!(
                self.status(dest, &skill.digest)?.allows(action),
                "安装位置已变化，请刷新后重试"
            );
            Ok(())
        };
        allowed()?;
        fs::create_dir_all(parent)?;
        let work = tempfile::Builder::new()
            .prefix(".oh-my-rules-")
            .tempdir_in(parent)?;
        let staged = work.path().join("new");
        if action != Action::Remove {
            let source = self.skills.join(&skill.name);
            fs::create_dir(&staged)?;
            for entry in tree(&source) {
                let entry = entry?;
                let target = staged.join(entry.path().strip_prefix(&source)?);
                if entry.file_type().is_dir() {
                    fs::create_dir(target)?;
                } else {
                    fs::copy(entry.path(), target)?;
                }
            }
            ensure!(
                fingerprint(&staged, false)? == skill.digest,
                "来源已变化，请刷新后重试"
            );
            fs::write(staged.join(RECEIPT), &skill.digest)?;
        }
        // Recheck after copying. Never discard the previous directory if rollback fails.
        allowed()?;
        let old = work.path().join("old");
        if action != Action::Install {
            fs::rename(dest, &old)?;
        }
        if action != Action::Remove
            && let Err(error) = fs::rename(staged, dest)
        {
            if action == Action::Update && fs::rename(&old, dest).is_err() {
                let backup = work.keep().join("old");
                bail!("更新失败，原副本保留在 {}：{error}", backup.display());
            }
            return Err(error.into());
        }
        work.close()?;
        Ok(())
    }

    /// Removes an earlier version's copy from a [`Kind::Former`] directory.
    fn drop_copy(&self, dest: &Path) -> Result<()> {
        ensure!(
            self.former_status(dest)? == Status::Update,
            "安装位置已变化，请刷新后重试"
        );
        let work = tempfile::Builder::new()
            .prefix(".oh-my-rules-")
            .tempdir_in(dest.parent().unwrap())?;
        fs::rename(dest, work.path().join("old"))?;
        work.close()?;
        Ok(())
    }

    /// Links `dest` to the shared copy `store`: a new link, an earlier
    /// version's copy replaced by one, or the link or that copy removed.
    fn link_at(&self, dest: &Path, store: &Path, action: Action) -> Result<()> {
        let state = self.link_status(dest, store)?;
        ensure!(state.allows(action), "安装位置已变化，请刷新后重试");
        let parent = dest.parent().unwrap();
        if state == Status::Linked {
            return Ok(unlink(dest)?);
        }
        if action == Action::Install {
            fs::create_dir_all(parent)?;
            return Ok(make_link(store, dest)?);
        }
        // A copy to replace with a link, or to remove.
        let work = tempfile::Builder::new()
            .prefix(".oh-my-rules-")
            .tempdir_in(parent)?;
        let old = work.path().join("old");
        fs::rename(dest, &old)?;
        if action == Action::Update
            && let Err(error) = make_link(store, dest)
        {
            if fs::rename(&old, dest).is_err() {
                let backup = work.keep().join("old");
                bail!("链接失败，原副本保留在 {}：{error}", backup.display());
            }
            return Err(error.into());
        }
        work.close()?;
        Ok(())
    }
}

#[cfg(unix)]
fn make_link(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// A junction: unlike a symbolic link, it needs no privilege on Windows.
#[cfg(windows)]
fn make_link(target: &Path, link: &Path) -> io::Result<()> {
    junction::create(target, link)
}

#[cfg(unix)]
fn unlink(link: &Path) -> io::Result<()> {
    fs::remove_file(link)
}

#[cfg(windows)]
fn unlink(link: &Path) -> io::Result<()> {
    fs::remove_dir(link)
}

#[cfg(unix)]
fn points_to(link: &Path, target: &Path) -> bool {
    fs::read_link(link).is_ok_and(|found| found == target)
}

#[cfg(windows)]
fn points_to(link: &Path, target: &Path) -> bool {
    // A junction keeps its target as `GetFullPathNameW` gave it (separators
    // as `\`), which `path::absolute` calls too; it may come back verbatim
    // (`\\?\C:\...`).
    let plain = |path: &Path| {
        let path = std::path::absolute(path).unwrap_or_else(|_| path.to_owned());
        let text = path.to_string_lossy();
        text.strip_prefix(r"\\?\").unwrap_or(&text).to_lowercase()
    };
    junction::get_target(link)
        .or_else(|_| fs::read_link(link))
        .is_ok_and(|found| plain(&found) == plain(target))
}

fn tree(root: &Path) -> impl Iterator<Item = Result<walkdir::DirEntry>> {
    WalkDir::new(root)
        .follow_root_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_map(|item| match item {
            Ok(entry) if entry.file_type().is_dir() && entry.depth() == 0 => None,
            Ok(entry) if entry.file_type().is_dir() || entry.file_type().is_file() => {
                Some(Ok(entry))
            }
            Ok(entry) => Some(Err(anyhow::anyhow!(
                "不支持链接或特殊文件：{}",
                entry.path().display()
            ))),
            Err(e) => Some(Err(e.into())),
        })
}

fn fingerprint(root: &Path, installed: bool) -> Result<String> {
    let mut hash = Sha256::new();
    for entry in tree(root) {
        let entry = entry?;
        let relative = entry.path().strip_prefix(root)?;
        if relative == Path::new(RECEIPT) {
            ensure!(installed, "来源包含保留文件 {RECEIPT}");
            continue;
        }
        let path = relative.as_os_str().as_encoded_bytes();
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path);
        hash.update([entry.file_type().is_file() as u8]);
        if entry.file_type().is_file() {
            let mut file = fs::File::open(entry.path())?;
            let metadata = file.metadata()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                hash.update((metadata.permissions().mode() & 0o777).to_le_bytes());
            }
            hash.update(metadata.len().to_le_bytes());
            io::copy(&mut file, &mut hash)?;
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<(tempfile::TempDir, Catalog)> {
        let dir = tempfile::tempdir()?;
        let catalog = Catalog::new(
            Source::Local(dir.path().join("repo/skills")),
            dir.path().join("home"),
            |_| None,
        );
        fs::create_dir(&catalog.home)?;
        let skill = catalog.skills.join("sample");
        fs::create_dir_all(skill.join("template/.agents"))?;
        fs::write(
            skill.join("SKILL.md"),
            "---\r\nname: sample\r\ndescription: >-\r\n  项目\r\n  记忆\r\n---\r\n",
        )?;
        fs::write(skill.join("template/.agents/seed"), "one")?;
        Ok((dir, catalog))
    }

    #[test]
    fn selection_round_trips_by_name() {
        let chosen = pick(&["Claude Code", "omp", "Zed"]);
        assert_eq!(chosen.names(), "Claude Code\nomp\nZed");
        assert_eq!(Selection::parse(&chosen.names()), chosen);
        assert_eq!(Selection::parse("Zed\nNo Such Agent\n"), pick(&["Zed"]));
        assert_eq!(Selection::parse(""), Selection::default());
    }

    fn pick(names: &[&str]) -> Selection {
        names.iter().fold(Selection::default(), |s, name| {
            s.with(AGENTS.iter().position(|a| a.name == *name).unwrap(), true)
        })
    }

    fn state(cat: &Catalog, targets: &[Target]) -> Result<Vec<Status>> {
        Ok(cat.scan(targets)?[0].states.clone())
    }

    #[test]
    fn syncs_nested_files_and_removes_only_the_copy() -> Result<()> {
        let (_dir, cat) = fixture()?;
        let codex = cat.targets(pick(&["Codex"]));
        let source = cat.skills.join("sample");
        let dest = cat.store.join("sample");
        let skill = &cat.scan(&codex)?[0];
        assert_eq!(skill.description, "项目 记忆");
        assert_eq!(skill.states, [Status::Available]);
        assert_eq!(cat.apply(skill, &codex, Action::Install)?, 1);
        assert_eq!(state(&cat, &codex)?, [Status::Installed]);
        assert_eq!(
            fs::read_to_string(dest.join("template/.agents/seed"))?,
            "one"
        );
        fs::remove_file(source.join("template/.agents/seed"))?;
        fs::write(source.join("other"), "two")?;
        let update = &cat.scan(&codex)?[0];
        assert_eq!(update.states, [Status::Update]);
        cat.apply(update, &codex, Action::Update)?;
        assert!(!dest.join("template/.agents/seed").exists());
        assert_eq!(fs::read_to_string(dest.join("other"))?, "two");
        cat.apply(&cat.scan(&codex)?[0], &codex, Action::Remove)?;
        assert!(!dest.exists());
        assert_eq!(fs::read_to_string(source.join("other"))?, "two");
        Ok(())
    }

    #[test]
    fn keeps_one_copy_and_links_the_other_agents_to_it() -> Result<()> {
        let (dir, cat) = fixture()?;
        let home = dir.path().join("home");
        let targets = cat.targets(pick(&["Claude Code", "Codex", "omp", "Pi", "Windsurf"]));
        let dirs: Vec<_> = targets.iter().map(|t| t.dir.clone()).collect();
        assert_eq!(
            dirs,
            [
                home.join(".agents/skills"),
                home.join(".claude/skills"),
                home.join(".codeium/windsurf/skills"),
                home.join(".omp/agent/skills"),
            ]
        );
        assert_eq!(targets[0].label(), "共享副本 · Codex、omp、Pi");
        assert_eq!(targets[3].label(), "旧版副本 · omp");

        let skill = &cat.scan(&targets)?[0];
        assert_eq!(skill.installs().len(), 3);
        assert_eq!(cat.apply(skill, &targets, Action::Install)?, 3);
        let store = dirs[0].join("sample");
        for dir in &dirs[1..3] {
            assert!(points_to(&dir.join("sample"), &store));
            assert!(dir.join("sample/SKILL.md").is_file());
        }
        assert_eq!(
            state(&cat, &targets)?,
            [Status::Installed, Status::Linked, Status::Linked, Status::Available]
        );

        // An update rewrites the one copy; the links follow it.
        fs::write(cat.skills.join("sample/template/.agents/seed"), "two")?;
        let skill = &cat.scan(&targets)?[0];
        assert_eq!(
            skill.states,
            [Status::Update, Status::Linked, Status::Linked, Status::Available]
        );
        assert_eq!(cat.apply(skill, &targets, Action::Update)?, 1);
        assert_eq!(
            fs::read_to_string(dirs[1].join("sample/template/.agents/seed"))?,
            "two"
        );

        // Removing for fewer agents still takes every link to the copy.
        let fewer = cat.targets(pick(&["Claude Code"]));
        let skill = &cat.scan(&fewer)?[0];
        assert_eq!(cat.apply(skill, &fewer, Action::Remove)?, 3);
        for dir in &dirs {
            assert!(dir.join("sample").symlink_metadata().is_err());
        }
        // States from another selection are refused, not misapplied.
        assert!(cat.apply(skill, &targets, Action::Remove).is_err());
        Ok(())
    }

    #[test]
    fn removes_earlier_copies_from_agents_that_read_the_shared_directory() -> Result<()> {
        let (_dir, cat) = fixture()?;
        let targets = cat.targets(pick(&["omp", "Cursor", "Gemini CLI"]));
        assert_eq!(
            targets.iter().map(|t| t.kind).collect::<Vec<_>>(),
            [Kind::Store, Kind::Former, Kind::Former, Kind::Former]
        );
        let omp = targets[1].dir.join("sample");
        let cursor = targets[2].dir.join("sample");
        let gemini = targets[3].dir.join("sample");
        // omp and Cursor have copies an earlier version installed, Cursor's
        // edited since; Gemini a directory of its own.
        let skill = &cat.scan(&targets)?[0];
        cat.apply_at(&omp, skill, Action::Install)?;
        cat.apply_at(&cursor, skill, Action::Install)?;
        fs::write(cursor.join("notes"), "keep")?;
        fs::create_dir_all(&gemini)?;
        let skill = &cat.scan(&targets)?[0];
        assert_eq!(skill.installs(), [Status::Available]);
        assert_eq!(
            skill.leftovers(),
            [Status::Update, Status::Modified, Status::External]
        );

        // Installing the shared copy takes the unchanged earlier copy away.
        assert_eq!(cat.apply(skill, &targets, Action::Install)?, 2);
        assert!(!omp.exists() && omp.parent().unwrap().is_dir());
        assert_eq!(fs::read_to_string(cursor.join("notes"))?, "keep");
        assert!(gemini.is_dir());
        let skill = &cat.scan(&targets)?[0];
        assert_eq!(
            skill.states,
            [Status::Installed, Status::Available, Status::Modified, Status::External]
        );
        assert!(!skill.allows(Action::Update));

        // A copy that turns up after the install goes with an update or a removal.
        cat.apply_at(&omp, skill, Action::Install)?;
        let skill = &cat.scan(&targets)?[0];
        assert!(skill.allows(Action::Update));
        assert_eq!(cat.apply(skill, &targets, Action::Update)?, 1);
        assert!(!omp.exists());
        cat.apply_at(&omp, skill, Action::Install)?;
        assert_eq!(cat.apply(&cat.scan(&targets)?[0], &targets, Action::Remove)?, 2);
        assert!(!omp.exists() && !cat.store.join("sample").exists());
        assert_eq!(fs::read_to_string(cursor.join("notes"))?, "keep");
        Ok(())
    }

    #[test]
    fn replaces_an_earlier_copy_with_a_link_and_spares_others() -> Result<()> {
        let (_dir, cat) = fixture()?;
        let targets = cat.targets(pick(&["Claude Code", "Roo Code"]));
        let claude = targets[1].dir.join("sample");
        let roo = targets[2].dir.join("sample");
        // Claude has a copy an earlier version installed; Roo one of its own.
        cat.apply_at(&claude, &cat.scan(&targets)?[0], Action::Install)?;
        fs::create_dir_all(&roo)?;
        let skill = &cat.scan(&targets)?[0];
        assert_eq!(
            skill.states,
            [Status::Available, Status::Update, Status::External]
        );
        // The link needs the shared copy first.
        assert!(!skill.allows(Action::Update));
        cat.apply(skill, &targets, Action::Install)?;
        let skill = &cat.scan(&targets)?[0];
        assert!(skill.allows(Action::Update));
        cat.apply(skill, &targets, Action::Update)?;
        assert!(points_to(&claude, &cat.store.join("sample")));
        assert!(roo.is_dir() && !points_to(&roo, &cat.store.join("sample")));
        assert_eq!(
            state(&cat, &targets)?,
            [Status::Installed, Status::Linked, Status::External]
        );
        Ok(())
    }

    #[test]
    fn resolves_directories_from_the_environment_and_detects_agents() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path().join("home");
        let xdg = dir.path().join("xdg");
        let claude = dir.path().join("claude");
        let source = Source::Local(dir.path().join("skills"));
        let cat = Catalog::new(source.clone(), home.clone(), |name| match name {
            "XDG_CONFIG_HOME" => Some(xdg.clone().into()),
            "CLAUDE_CONFIG_DIR" => Some(claude.clone().into()),
            "GROK_HOME" => Some("relative".into()),
            _ => None,
        });
        let dirs: Vec<_> = cat
            .targets(pick(&["Claude Code", "Devin for Terminal", "Grok Build"]))
            .into_iter()
            .map(|t| t.dir)
            .collect();
        assert_eq!(
            dirs,
            [
                home.join(".agents/skills"),
                claude.join("skills"),
                home.join(".grok/skills"),
                xdg.join("devin/skills"),
            ]
        );
        assert_eq!(cat.detected(), Selection::default());

        fs::create_dir_all(&claude)?;
        fs::create_dir_all(home.join(".pi/agent"))?;
        fs::create_dir_all(xdg.join("zed"))?;
        let cat = Catalog::new(source, home, |name| match name {
            "XDG_CONFIG_HOME" => Some(xdg.clone().into()),
            "CLAUDE_CONFIG_DIR" => Some(claude.clone().into()),
            _ => None,
        });
        assert_eq!(cat.detected(), pick(&["Claude Code", "Pi", "Zed"]));
        Ok(())
    }

    #[test]
    fn protects_unmanaged_and_locally_modified_directories() -> Result<()> {
        let (_dir, cat) = fixture()?;
        let codex = cat.targets(pick(&["Codex"]));
        let skill = &cat.scan(&codex)?[0];
        let dest = cat.store.join("sample");
        fs::create_dir_all(&dest)?;
        assert_eq!(state(&cat, &codex)?, [Status::External]);
        assert!(cat.apply_at(&dest, skill, Action::Install).is_err());
        fs::remove_dir(&dest)?;
        cat.apply(skill, &codex, Action::Install)?;
        fs::write(cat.skills.join("sample/new"), "change")?;
        let update = &cat.scan(&codex)?[0];
        fs::write(dest.join("notes"), "keep")?;
        assert_eq!(state(&cat, &codex)?, [Status::Modified]);
        for action in [Action::Update, Action::Remove] {
            assert!(cat.apply(update, &codex, action).is_err());
            assert_eq!(fs::read_to_string(dest.join("notes"))?, "keep");
        }
        // A modified shared copy takes no new links.
        let claude = cat.targets(pick(&["Claude Code"]));
        assert!(!cat.scan(&claude)?[0].allows(Action::Install));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_and_keeps_other_entries_visible() -> Result<()> {
        use std::os::unix::fs::symlink;
        let (dir, cat) = fixture()?;
        let codex = cat.targets(pick(&["Codex"]));
        fs::create_dir(cat.skills.join("bad"))?;
        symlink(dir.path(), cat.skills.join("bad/link"))?;
        let rows = cat.scan(&codex)?;
        assert!(rows[0].invalid);
        assert_eq!(rows[1].states, [Status::Available]);
        symlink(dir.path(), cat.home.join(".agents"))?;
        assert!(cat.apply_at(&cat.store.join("sample"), &rows[1], Action::Install).is_err());
        assert_eq!(cat.scan(&codex)?[1].states, [Status::External]);
        Ok(())
    }
}
