#!/usr/bin/env node
// init-memory 迁移:把项目已有的记忆迁进 .agents/memory,不并存两套、不重复导入、不静默覆盖。
// 流程:scan(只读盘点)→ stage(生成草稿)→ agent 逐条审阅草稿 → apply(校验通过才落库,失败回滚)→ archive(可选,归档外部来源)。
// 同格式旧工具(如 ZKit 的 zerx-memory):switch-tool 切换工具,条目原地保留。
// 纯 Node ESM,无依赖。用法见 USAGE。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findConflicts, init, SKILL_DIR, TOOL } from "./init.mjs";
import {
  INJECTION_PATTERNS,
  localToday,
  MEMORY_DIR,
  parseEntry,
  SECRET_PATTERNS,
  validateStore,
} from "../template/.agents/skills/project-memory/scripts/memory.mjs";

export const IMPORT_DIR = `${MEMORY_DIR}/.import`; // 点开头:memory.mjs 跳过;自带 .gitignore,不入库
export const DRAFTS_DIR = `${IMPORT_DIR}/drafts`;
const MANIFEST = `${IMPORT_DIR}/manifest.json`;
const LEDGER = `${IMPORT_DIR}/ledger.json`;
const OLD_TOOLS = `${IMPORT_DIR}/old-tools`;
// 仓内常见的非标准记忆位置(Cline/Roo memory bank、手写笔记等)。
const REPO_SOURCES = ["MEMORY.md", "memory-bank", ".memory", ".claude/memory"];
const ENTRY_KEYS = new Set(["area", "type", "status", "summary", "created", "verified", "expires", "anchors"]);
const ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const KEY_LINE = "# import-key:";
// Claude Code auto memory 的 type → 本协议 type;project 需人工在 context/decision 间选。
const CLAUDE_TYPES = { user: "preference", feedback: "preference", project: "context", reference: "reference" };
const DUP_THRESHOLD = 0.5;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "vendor", ".import", "target", ".venv"]);

const abs = (root, rel) => path.join(root, ...rel.split("/"));
const readText = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const chars = (s) => [...s].length;

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

function writeFile(root, rel, content) {
  mkdirSync(path.dirname(abs(root, rel)), { recursive: true });
  writeFileSync(abs(root, rel), content);
}

function ensureImportDir(root) {
  writeFile(root, `${IMPORT_DIR}/.gitignore`, "*\n");
}

const mdFiles = (dir) =>
  existsSync(dir) && statSync(dir).isDirectory()
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".md") && statSync(path.join(dir, f)).isFile())
        .sort()
    : [];

// ---------- 来源发现 ----------

// 主仓根:linked worktree 归到主 checkout(Claude Code 按仓库共享一份 auto memory)。
export function gitMainRoot(root) {
  let dir = realpathSync(root);
  for (;;) {
    const git = path.join(dir, ".git");
    if (existsSync(git)) {
      if (statSync(git).isDirectory()) return dir;
      const m = /^gitdir:\s*(.+)$/m.exec(readText(git));
      const wt = m && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(m[1].trim());
      return wt ? wt[1] : dir;
    }
    const up = path.dirname(dir);
    if (up === dir) return realpathSync(root);
    dir = up;
  }
}

export function defaultClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
}

// Claude Code auto memory 目录:autoMemoryDirectory(local > project > user)优先,否则 <config>/projects/<编码路径>/memory。
export function claudeMemoryDir(root, claudeDir = defaultClaudeDir()) {
  const settings = [abs(root, ".claude/settings.local.json"), abs(root, ".claude/settings.json"), path.join(claudeDir, "settings.json")];
  for (const f of settings) {
    const v = readJson(f)?.autoMemoryDirectory;
    if (typeof v === "string" && v) return v.startsWith("~/") ? path.join(homedir(), v.slice(2)) : v;
  }
  return path.join(claudeDir, "projects", gitMainRoot(root).replace(/[^A-Za-z0-9-]/g, "-"), "memory");
}

// ≥2 个二级标题时按节拆分;否则整篇一条。
function splitSections(text, title) {
  const lines = text.split("\n");
  const heads = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^##\s+\S/.test(line)) heads.push(i);
  });
  if (heads.length < 2) return [{ title, text: text.trim() }];
  const out = [];
  const pre = lines
    .slice(0, heads[0])
    .filter((l) => !/^#\s/.test(l))
    .join("\n")
    .trim();
  if (pre) out.push({ title, text: pre });
  heads.forEach((h, k) => {
    const body = lines.slice(h + 1, heads[k + 1] ?? lines.length).join("\n").trim();
    if (body) out.push({ title: lines[h].replace(/^##\s+/, "").trim(), text: body });
  });
  return out;
}

const keyOf = (text) => sha(text.replace(/\s+/g, " ").trim());

function claudeItems(dir) {
  const topics = mdFiles(dir).filter((f) => f !== "MEMORY.md");
  const items = [];
  for (const f of topics) {
    const { meta, body } = parseEntry(readText(path.join(dir, f)));
    const stem = f.slice(0, -3);
    const text = body.trim();
    if (!text) continue;
    const created = typeof meta.modified === "string" ? meta.modified.slice(0, 10) : undefined;
    items.push({
      kind: "claude",
      label: `claude:${f}`,
      file: path.join(dir, f),
      title: stem,
      summary: typeof meta.description === "string" ? meta.description : typeof meta.name === "string" ? meta.name : "",
      type: CLAUDE_TYPES[meta.type] ?? "",
      sourceType: typeof meta.type === "string" ? meta.type : "",
      sourceDate: created,
      text,
    });
  }
  // MEMORY.md 里不指向主题文件的内容(旧版 auto memory 直接写在索引里)。
  const index = path.join(dir, "MEMORY.md");
  if (existsSync(index)) {
    const rest = readText(index)
      .split("\n")
      .filter((l) => l.trim() && !/^#{1,6}\s/.test(l) && !topics.some((f) => l.includes(f) || l.includes(f.slice(0, -3))))
      .join("\n");
    for (const s of rest.trim() ? splitSections(rest, "claude-memory-index") : []) {
      items.push({ kind: "claude", label: "claude:MEMORY.md", file: index, title: s.title, summary: "", type: "", text: s.text });
    }
  }
  return items;
}

function fileItems(p, kind, label) {
  return splitSections(readText(p), path.basename(p, ".md"))
    .filter((s) => s.text)
    .map((s) => ({ kind, label: s.title === path.basename(p, ".md") ? label : `${label}#${s.title}`, file: p, title: s.title, summary: "", type: "", text: s.text }));
}

// .agents/memory 里不符合本协议的手写文件:原地迁移,落库后删除原文件。
function foreignInPlace(root) {
  const dir = abs(root, MEMORY_DIR);
  const items = [];
  for (const f of mdFiles(dir)) {
    if (f === "MEMORY.md" || f === "AREAS.md" || /^MEMORY\..+\.md$/.test(f)) continue;
    const text = readText(path.join(dir, f));
    const { meta, body, errors } = parseEntry(text);
    const conforming =
      errors.length === 0 &&
      ["area", "type", "status", "summary"].every((k) => typeof meta[k] === "string") &&
      Object.keys(meta).every((k) => ENTRY_KEYS.has(k));
    if (conforming) continue;
    const rel = `${MEMORY_DIR}/${f}`;
    const content = (errors.length > 0 ? text : body).trim();
    if (!content) continue;
    items.push({
      kind: "inplace",
      label: rel,
      file: path.join(dir, f),
      title: f.slice(0, -3),
      summary: typeof meta.summary === "string" ? meta.summary : typeof meta.description === "string" ? meta.description : "",
      type: typeof meta.type === "string" && ["decision", "gotcha", "preference", "reference", "context"].includes(meta.type) ? meta.type : "",
      inPlace: rel,
      text: content,
    });
  }
  return items;
}

// 盘点全部来源;sources 每项 { kind, label, path, items }。
export function collect(root, { sources = [], claudeDir = defaultClaudeDir() } = {}) {
  const out = [];
  const cdir = claudeMemoryDir(root, claudeDir);
  const citems = existsSync(cdir) ? claudeItems(cdir) : [];
  if (citems.length > 0) out.push({ kind: "claude", label: "Claude Code auto memory", path: cdir, items: citems });
  for (const rel of REPO_SOURCES) {
    const p = abs(root, rel);
    if (!existsSync(p)) continue;
    const items = statSync(p).isDirectory()
      ? mdFiles(p).flatMap((f) => fileItems(path.join(p, f), "repo", `${rel}/${f}`))
      : fileItems(p, "repo", rel);
    if (items.length > 0) out.push({ kind: "repo", label: rel, path: p, items });
  }
  const inplace = foreignInPlace(root);
  if (inplace.length > 0) out.push({ kind: "inplace", label: `${MEMORY_DIR}(不合规条目)`, path: abs(root, MEMORY_DIR), items: inplace });
  for (const s of sources) {
    const p = path.resolve(s);
    if (!existsSync(p)) throw new Error(`来源不存在:${s}`);
    const items = statSync(p).isDirectory()
      ? mdFiles(p).flatMap((f) => fileItems(path.join(p, f), "file", `${path.basename(p)}/${f}`))
      : fileItems(p, "file", path.basename(p));
    out.push({ kind: "file", label: s, path: p, items });
  }
  for (const src of out) for (const it of src.items) it.key = keyOf(it.text);
  return out;
}

function loadLedger(root) {
  const l = readJson(abs(root, LEDGER));
  return l && typeof l.items === "object" ? l : { version: 1, items: {} };
}

// ---------- scan ----------

export function scan(root, opts = {}) {
  const ledger = loadLedger(root);
  const sources = collect(root, opts).map((s) => ({
    kind: s.kind,
    label: s.label,
    path: s.path,
    total: s.items.length,
    pending: s.items.filter((it) => !ledger.items[it.key]).length,
  }));
  return {
    installed: existsSync(abs(root, TOOL)),
    legacyTools: findConflicts(root).map((rel) => rel.split("/")[2]),
    staged: existsSync(abs(root, MANIFEST)),
    sources,
  };
}

// ---------- stage ----------

function tokens(s) {
  const t = new Set();
  const low = s.toLowerCase();
  for (const w of low.match(/[a-z0-9_]{2,}/g) ?? []) t.add(w);
  for (const run of low.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) t.add(run);
    for (let i = 0; i < run.length - 1; i++) t.add(run.slice(i, i + 2));
  }
  return t;
}

export function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

function slug(s) {
  const v = s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/, "");
  return v.length >= 3 ? v : "";
}

function uniqueId(base, taken) {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

function redact(text) {
  let count = 0;
  let out = text;
  for (const [name, re] of SECRET_PATTERNS) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    out = out.replace(g, () => {
      count++;
      return `<redacted:${name}>`;
    });
  }
  return { text: out, count };
}

function oneLine(s) {
  const v = s
    .split("\n")
    .map((l) => l.replace(/^\s*(#{1,6}|[-*+]|\d+\.)\s+/, "").trim())
    .find(Boolean);
  if (!v) return "";
  return chars(v) > 100 ? `${[...v].slice(0, 99).join("")}…` : v;
}

const yamlValue = (v) => (/^[["'{]/.test(v) || /\s#/.test(v) ? `"${v.replace(/"/g, "'")}"` : v);

function existingEntries(root) {
  const dir = abs(root, MEMORY_DIR);
  return mdFiles(dir)
    .filter((f) => f !== "MEMORY.md" && f !== "AREAS.md" && !/^MEMORY\..+\.md$/.test(f))
    .map((f) => {
      const { meta, body } = parseEntry(readText(path.join(dir, f)));
      return { id: f.slice(0, -3), tokens: tokens(`${typeof meta.summary === "string" ? meta.summary : ""}\n${body}`) };
    });
}

export function stage(root, { reset = false, today = localToday(), ...opts } = {}) {
  if (!existsSync(abs(root, TOOL))) throw new Error("项目未安装 project-memory:先运行 init.mjs");
  const legacy = findConflicts(root);
  if (legacy.length > 0) throw new Error(`项目还有旧记忆工具 ${legacy.join(", ")}:先 switch-tool`);
  if (existsSync(abs(root, MANIFEST))) {
    if (!reset) throw new Error(`已有待审草稿(${DRAFTS_DIR}):先 apply,或 stage --reset 丢弃后重来`);
    rmSync(abs(root, DRAFTS_DIR), { recursive: true, force: true });
    unlinkSync(abs(root, MANIFEST));
  }
  const ledger = loadLedger(root);
  const existing = existingEntries(root);
  const taken = new Set(existing.map((e) => e.id));
  const drafts = [];
  const manifest = { version: 1, created: today, items: [] };
  const seen = new Map(); // key → manifest item(同一内容多处出现只出一份草稿)

  for (const src of collect(root, opts)) {
    for (const it of src.items) {
      if (ledger.items[it.key]) continue;
      if (seen.has(it.key)) {
        seen.get(it.key).labels.push(it.label);
        continue;
      }
      // 原地条目沿用原文件名:落库时替换原文件。
      const own = it.inPlace ? it.title : "";
      const stem = own && ID_RE.test(own) && !drafts.some((d) => d.id === own) ? own : "";
      if (stem) taken.delete(stem);
      const id = uniqueId(stem || slug(it.title) || `${it.kind}-${it.key.slice(0, 8)}`, taken);
      const body = redact(it.text);
      const summary = redact(oneLine(it.summary) || oneLine(it.title) || oneLine(it.text));
      const toks = tokens(`${summary.text}\n${body.text}`);
      const hints = [];
      let best = { id: "", score: 0 };
      for (const e of [...existing, ...drafts]) {
        if (e.id === own) continue;
        const score = similarity(toks, e.tokens);
        if (score > best.score) best = { id: e.id, score };
      }
      if (best.score >= DUP_THRESHOLD) {
        hints.push(`疑似与 ${best.id} 重复(相似度 ${best.score.toFixed(2)}):合并进已有条目或删除本草稿`);
      }
      if (body.count + summary.count > 0) hints.push(`已脱敏 ${body.count + summary.count} 处:确认不需要原值(需要时写存放位置)`);
      if (INJECTION_PATTERNS.some((re) => re.test(body.text))) hints.push("含疑似指令注入语句:改写为事实陈述或删除");
      if (chars(body.text) > 1500) hints.push("正文超 1500 字:只留结论,或拆成多个草稿(每个都保留 import-key 行)");
      if (it.sourceType === "project") hints.push("Claude project 类:进行中约束用 context 并填 expires;取舍理由改 decision 并删 expires 行");
      if (!it.type) hints.push("type 未定:decision|gotcha|preference|reference|context");

      const front = [
        "---",
        `${KEY_LINE} ${it.key}`,
        `# 来源:${it.label}${it.sourceDate ? `(${it.sourceDate})` : ""}`,
        "# 审阅:填 area(须先在 AREAS.md 登记);核对 type/summary;无价值就删除本文件;对源码或用户核实后可改 status: active",
        ...hints.map((h) => `# 提示:${h}`),
        "area:",
        `type:${it.type ? ` ${it.type}` : ""}`,
        "status: candidate",
        `summary: ${yamlValue(summary.text)}`,
        `created: ${today}`,
        `verified: ${today}`,
        ...(it.type === "context" ? ["expires:"] : []),
        "---",
      ];
      writeFile(root, `${DRAFTS_DIR}/${id}.md`, `${front.join("\n")}\n${body.text}\n`);
      drafts.push({ id, tokens: toks });
      const item = { id, key: it.key, kind: it.kind, labels: [it.label], title: it.title, ...(it.inPlace ? { inPlace: it.inPlace } : {}) };
      seen.set(it.key, item);
      manifest.items.push(item);
    }
  }
  if (manifest.items.length > 0) {
    ensureImportDir(root);
    writeFile(root, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}

// ---------- apply ----------

// 去掉草稿 frontmatter 里的注释行(来源、提示、import-key),返回 { content, keys }。
export function finalizeDraft(text) {
  const keys = [];
  const m = /^---\n([\s\S]*?)\n---(\n|$)/.exec(text);
  if (!m) return { content: text, keys };
  const kept = m[1].split("\n").filter((line) => {
    const t = line.trim();
    if (t.startsWith(KEY_LINE)) keys.push(t.slice(KEY_LINE.length).trim());
    return !t.startsWith("#");
  });
  return { content: `---\n${kept.join("\n")}\n---${m[2]}${text.slice(m[0].length)}`, keys };
}

const errKey = (e) => `${e.file}\u0000${e.msg}`;

export async function apply(root, { today = localToday() } = {}) {
  const manifest = readJson(abs(root, MANIFEST));
  if (!manifest) throw new Error("没有待审草稿:先 stage");
  const { validateStore, writeIndex } = await import(pathToFileURL(abs(root, TOOL)).href);
  const draftDir = abs(root, DRAFTS_DIR);
  const files = mdFiles(draftDir);
  const inPlace = new Set(manifest.items.filter((i) => i.inPlace).map((i) => i.inPlace));
  const planned = [];
  const errors = [];
  for (const f of files) {
    const { content, keys } = finalizeDraft(readText(path.join(draftDir, f)));
    const rel = `${MEMORY_DIR}/${f}`;
    if (existsSync(abs(root, rel)) && !inPlace.has(rel)) {
      errors.push({ file: `${DRAFTS_DIR}/${f}`, msg: `与已有条目 ${rel} 同名:改草稿文件名,或把内容合并进已有条目后删除草稿` });
    }
    planned.push({ rel, content, keys, draft: `${DRAFTS_DIR}/${f}` });
  }
  if (errors.length > 0) return { ok: false, errors, imported: [], rejected: [] };

  const before = new Set(validateStore(root, today).errors.map(errKey));
  const backups = new Map();
  for (const p of planned) {
    if (existsSync(abs(root, p.rel))) backups.set(p.rel, readText(abs(root, p.rel)));
    writeFile(root, p.rel, p.content);
  }
  const fresh = validateStore(root, today).errors.filter((e) => !before.has(errKey(e)));
  if (fresh.length > 0) {
    for (const p of planned) {
      if (backups.has(p.rel)) writeFileSync(abs(root, p.rel), backups.get(p.rel));
      else unlinkSync(abs(root, p.rel));
    }
    // 报草稿路径,方便定位要改的文件。
    const toDraft = new Map(planned.map((p) => [p.rel, p.draft]));
    return { ok: false, errors: fresh.map((e) => ({ file: toDraft.get(e.file) ?? e.file, msg: e.msg })), imported: [], rejected: [] };
  }

  const written = new Set(planned.map((p) => p.rel));
  const accepted = new Map();
  for (const p of planned) for (const k of p.keys) accepted.set(k, [...(accepted.get(k) ?? []), p.rel.split("/").pop().slice(0, -3)]);
  const ledger = loadLedger(root);
  const imported = [];
  const rejected = [];
  for (const item of manifest.items) {
    const ids = accepted.get(item.key);
    ledger.items[item.key] = ids
      ? { decision: "imported", ids, kind: item.kind, title: item.title, at: today }
      : { decision: "rejected", kind: item.kind, title: item.title, at: today };
    (ids ? imported : rejected).push(item);
    // 已决的原地旧文件:未被同名新条目替换的一律删除(内容已迁入或被判定无价值)。
    if (item.inPlace && !written.has(item.inPlace) && existsSync(abs(root, item.inPlace))) unlinkSync(abs(root, item.inPlace));
  }
  ensureImportDir(root);
  writeFile(root, LEDGER, `${JSON.stringify(ledger, null, 2)}\n`);
  rmSync(draftDir, { recursive: true, force: true });
  unlinkSync(abs(root, MANIFEST));
  const idx = writeIndex(root, today);
  return { ok: true, errors: [], indexErrors: idx.errors, imported, rejected, entries: planned.map((p) => p.rel) };
}

// ---------- archive ----------

// 外部来源(Claude auto memory 目录)全部已决才改名归档;仓内来源只列出,由 agent 在同一 diff 里删除。
export function archive(root, { today = localToday(), ...opts } = {}) {
  const ledger = loadLedger(root);
  const archived = [];
  const pending = [];
  const repoDone = [];
  for (const src of collect(root, opts)) {
    if (src.kind === "inplace") continue;
    const open = src.items.filter((it) => !ledger.items[it.key]).length;
    if (open > 0) {
      pending.push({ label: src.label, open });
      continue;
    }
    if (src.kind === "claude") {
      let dest = `${src.path}.migrated-${today}`;
      for (let n = 2; existsSync(dest); n++) dest = `${src.path}.migrated-${today}-${n}`;
      renameSync(src.path, dest);
      archived.push({ from: src.path, to: dest });
    } else if (src.kind === "repo") {
      repoDone.push(src.label);
    }
  }
  return { archived, pending, repoDone };
}

// ---------- switch-tool ----------

function textFiles(root) {
  const git = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  if (git.status === 0) return git.stdout.split("\0").filter(Boolean);
  const out = [];
  const walk = (dir, base) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(d.name)) continue;
      const rel = base ? `${base}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(dir, d.name), rel);
      else if (d.isFile()) out.push(rel);
    }
  };
  walk(root, "");
  return out;
}

// 同格式旧工具 → project-memory:备份并移走旧 skill 目录,装新工具,改写对旧工具路径的引用,旧读协议节换成标记块。
export async function switchTool(root, { from, today = localToday() } = {}) {
  const legacy = findConflicts(root).map((rel) => rel.split("/")[2]);
  if (legacy.length === 0) throw new Error("没有可切换的旧记忆工具");
  const name = from ?? (legacy.length === 1 ? legacy[0] : undefined);
  if (!name) throw new Error(`有多个旧记忆工具(${legacy.join(", ")}):用 --from 指定`);
  if (!legacy.includes(name)) throw new Error(`.agents/skills/${name} 不是记忆工具;可选:${legacy.join(", ")}`);
  const oldDir = `.agents/skills/${name}`;

  // 先确认旧条目合本协议,否则不动任何文件。
  const { validateStore: oldValidate } = await import(pathToFileURL(abs(root, `${oldDir}/scripts/memory.mjs`)).href);
  if (typeof oldValidate !== "function") {
    throw new Error(`${oldDir} 不是同格式工具:手动移走它后用 stage/apply 逐条迁移`);
  }
  const oldErrs = new Set(oldValidate(root, today).errors.map(errKey));
  const incompatible = validateStore(root, today).errors.filter((e) => !oldErrs.has(errKey(e)));
  if (incompatible.length > 0) {
    return { ok: false, errors: incompatible, changed: [], mentions: [] };
  }

  ensureImportDir(root);
  let backup = `${OLD_TOOLS}/${name}`;
  for (let n = 2; existsSync(abs(root, backup)); n++) backup = `${OLD_TOOLS}/${name}-${n}`;
  cpSync(abs(root, oldDir), abs(root, backup), { recursive: true });
  rmSync(abs(root, oldDir), { recursive: true });
  let result;
  try {
    result = await init(root, { replaceLegacy: true });
  } catch (e) {
    cpSync(abs(root, backup), abs(root, oldDir), { recursive: true });
    throw e;
  }

  // 只改写指向新工具中确实存在的路径(如 scripts/memory.mjs、SKILL.md);
  // 旧工具独有的路径(如 assets/)保持原样并列入 mentions,交人工处理,避免改出悬空引用。
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pathRe = new RegExp(`${esc(oldDir)}((?:/[A-Za-z0-9._*-]+)*/?)`, "g");
  const rewrite = (text) =>
    text
      .replace(pathRe, (m, sub) => {
        const target = `${SKILL_DIR}${sub}`;
        const probe = target.replace(/\/[^/]*\*.*$/, "").replace(/\/$/, "");
        return existsSync(abs(root, probe)) ? target : m;
      })
      .split(`skill://${name}`)
      .join("skill://project-memory");
  const changed = [];
  const mentions = [];
  for (const rel of textFiles(root)) {
    if (rel.startsWith(`${SKILL_DIR}/`) || rel.startsWith(`${IMPORT_DIR}/`)) continue;
    const p = abs(root, rel);
    if (!existsSync(p) || statSync(p).size > 1_000_000) continue;
    const raw = readFileSync(p);
    if (raw.includes(0)) continue;
    const text = raw.toString("utf8");
    const next = rewrite(text);
    if (next !== text) {
      writeFileSync(p, next);
      changed.push(rel);
    }
    next.split("\n").forEach((line, i) => {
      if (line.includes(name)) mentions.push(`${rel}:${i + 1}`);
    });
  }
  const { writeIndex } = await import(pathToFileURL(abs(root, TOOL)).href);
  const idx = writeIndex(root, today);
  return { ok: true, errors: idx.errors, backup, changed, mentions, init: result };
}

// ---------- CLI ----------

const USAGE = `用法:node migrate.mjs <命令> [项目目录=cwd] [选项]
  scan         只读盘点:来源、条目数、待迁移数、旧工具
  stage        生成草稿到 ${DRAFTS_DIR}(--source <文件|目录> 可多次;--reset 丢弃未 apply 的草稿)
  apply        校验草稿并落库;删除的草稿记为已拒绝;失败整体回滚
  archive      全部已决的 Claude auto memory 目录改名为 *.migrated-<日期>;列出可删除的仓内来源
  switch-tool  同格式旧工具 → project-memory(--from <旧 skill 名>)
通用:--json 输出 JSON`;

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { sources: [], json: false, reset: false };
  const dirs = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--source") opts.sources.push(rest[++i] ?? "");
    else if (a === "--from") opts.from = rest[++i];
    else if (a === "--json") opts.json = true;
    else if (a === "--reset") opts.reset = true;
    else if (a.startsWith("-")) throw new Error(`未知参数:${a}`);
    else dirs.push(a);
  }
  if (dirs.length > 1) throw new Error("只能指定一个项目目录");
  if (opts.sources.some((s) => !s)) throw new Error("--source 缺少路径");
  return { cmd, opts, root: path.resolve(dirs[0] ?? process.cwd()) };
}

function printResult(cmd, r, root) {
  const lines = [];
  if (cmd === "scan") {
    lines.push(`migrate scan → ${root}`, `  project-memory:${r.installed ? "已安装" : "未安装(先 init.mjs)"}`);
    if (r.legacyTools.length > 0) lines.push(`  旧记忆工具:${r.legacyTools.join(", ")} → 先 switch-tool`);
    if (r.staged) lines.push(`  有待审草稿:${DRAFTS_DIR} → 审阅后 apply`);
    if (r.sources.length === 0) lines.push("  未发现可迁移的记忆来源");
    for (const s of r.sources) lines.push(`  ${s.label}:${s.total} 条,待迁移 ${s.pending}  (${s.path})`);
  } else if (cmd === "stage") {
    lines.push(r.items.length === 0 ? "没有待迁移的新条目" : `已生成 ${r.items.length} 份草稿 → ${DRAFTS_DIR}/`);
    for (const i of r.items) lines.push(`  ${i.id}  ← ${i.labels.join(", ")}`);
  } else if (cmd === "apply") {
    if (!r.ok) {
      lines.push("未落库(已回滚):先修复以下问题");
      for (const e of r.errors) lines.push(`  error ${e.file}: ${e.msg}`);
    } else {
      lines.push(`已导入 ${r.imported.length} 条来源 → ${r.entries.length} 个条目;拒绝 ${r.rejected.length} 条`);
      for (const e of r.entries) lines.push(`  + ${e}`);
      for (const e of r.indexErrors) lines.push(`  索引未重建 ${e.file}: ${e.msg}`);
    }
  } else if (cmd === "archive") {
    for (const a of r.archived) lines.push(`  archived ${a.from} → ${a.to}`);
    for (const p of r.pending) lines.push(`  待决 ${p.label}:${p.open} 条未迁移,未归档`);
    for (const d of r.repoDone) lines.push(`  仓内来源已全部迁移,可删除:${d}`);
    if (lines.length === 0) lines.push("没有可归档的来源");
  } else if (cmd === "switch-tool") {
    if (!r.ok) {
      lines.push("未切换:以下旧条目不合 project-memory 协议,先修复");
      for (const e of r.errors) lines.push(`  error ${e.file}: ${e.msg}`);
    } else {
      lines.push(`旧工具已备份到 ${r.backup} 并移除`);
      for (const a of r.init.actions) lines.push(`  ${a.action.padEnd(9)} ${a.file}`);
      for (const n of r.init.notes) lines.push(`注意:${n}`);
      for (const c of r.changed) lines.push(`  rewrite   ${c}`);
      if (r.mentions.length > 0) lines.push(`仍提到旧名的位置(人工判断是否改):${r.mentions.slice(0, 30).join(", ")}${r.mentions.length > 30 ? " …" : ""}`);
      for (const e of r.errors) lines.push(`  索引未重建 ${e.file}: ${e.msg}`);
    }
  }
  console.log(lines.join("\n"));
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    return 2;
  }
  const { cmd, opts, root } = args;
  const run = {
    scan: () => scan(root, opts),
    stage: () => stage(root, opts),
    apply: () => apply(root),
    archive: () => archive(root, opts),
    "switch-tool": () => switchTool(root, { from: opts.from }),
  }[cmd];
  if (!run) {
    console.error(USAGE);
    return cmd === "-h" || cmd === "--help" ? 0 : 2;
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`不是目录:${root}`);
    return 2;
  }
  let r;
  try {
    r = await run();
  } catch (e) {
    console.error(`migrate ${cmd}: ${e.message}`);
    return 1;
  }
  if (opts.json) console.log(JSON.stringify(r, null, 2));
  else printResult(cmd, r, root);
  return r.ok === false ? 1 : 0;
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main(process.argv.slice(2));
