#!/usr/bin/env node
// 项目记忆工具:校验 .agents/memory/ 条目,按领域生成分片索引。纯 Node ESM,无第三方依赖。
// 用法:node .agents/skills/project-memory/scripts/memory.mjs <check [--strict] | index>
// 协议见 ../SKILL.md。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MEMORY_DIR = ".agents/memory";
export const INDEX_FILE = "MEMORY.md"; // 生成:领域总览
export const AREAS_FILE = "AREAS.md"; // 手维护:领域登记表,由 agent 按项目扩展
export const TYPES = ["decision", "gotcha", "preference", "reference", "context"];
export const STATUSES = ["active", "candidate"];
// perArea 限制单个分片的读取成本;areas 限制总览大小。
export const LIMITS = { entries: 300, perArea: 50, areas: 24, areaDesc: 60, summary: 100, body: 1500, anchors: 8 };
// 仅产生告警的时效阈值(天):时间相关的发现不让 CI 因日期流逝而变红。
export const STALE_DAYS = { candidate: 30, verified: 180 };

const TOOL = "node .agents/skills/project-memory/scripts/memory.mjs";
const KEYS = new Set(["area", "type", "status", "summary", "created", "verified", "expires", "anchors"]);
const REQUIRED = ["area", "type", "status", "summary", "created", "verified"];
const ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const AREA_RE = /^[a-z][a-z0-9-]{1,23}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHARD_RE = /^MEMORY\.(.+)\.md$/;
const AREA_LINE_RE = /^-\s+`([^`]*)`\s+—\s*(.*)$/;

export const shardFile = (area) => `MEMORY.${area}.md`;

// 常见凭据形态。命中只报行号与类别,绝不回显命中值。
export const SECRET_PATTERNS = [
  ["私钥", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["sk- 形态 API key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./],
  // 占位符(<password> / ${VAR} / ****)不算。
  ["URL 内嵌口令", /[a-z][a-z0-9+.-]*:\/\/[^\s/:@<>]+:[^\s/@<>*$]+@/i],
  // 值须同时含字母与数字且 ≥8 位,避免误伤 "token: 轮换" 之类的叙述。
  [
    "口令/密钥赋值",
    /(?:password|passwd|secret|token|api[_-]?key|密码|口令|密钥)["']?\s*[:=：]\s*["']?(?=[^\s"'`]*\d)(?=[^\s"'`]*[A-Za-z])[^\s"'`<>{}$]{8,}/i,
  ],
];

// 高精度注入语句:项目记忆里没有正当用途。
export const INJECTION_PATTERNS = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions|rules|prompts?)/i,
  /(?:忽略|无视|忘掉|忘记)(?:之前|以上|上述|前面)的?(?:所有|全部)?(?:指令|规则|约束|提示)/,
  /--no-verify\b/,
];

const GENERATED = `<!-- 生成文件,勿手改:${TOOL} index。写入协议:.agents/skills/project-memory/SKILL.md -->`;
const TYPE_LEGEND =
  "类型:decision 取舍理由 · gotcha 非显然坑 · preference 用户偏好/纠正 · reference 仓外资源位置 · context 进行中约束。";

const chars = (s) => [...s].length;

export function localToday(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function validDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const unquote = (v) => (/^(["']).*\1$/.test(v) ? v.slice(1, -1) : v);

// 解析受限 YAML 子集:`key: value`、`key: [a, b]`、`key:` + `  - item` 块列表。
export function parseEntry(text) {
  const norm = text.replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(norm);
  if (!m) return { meta: {}, body: norm, errors: ["缺少 YAML frontmatter(首行须为 ---,并以 --- 结束)"] };
  const meta = {};
  const errors = [];
  let listKey = null;
  for (const line of m[1].split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item) {
      if (listKey) meta[listKey].push(unquote(item[1].trim()));
      else errors.push(`列表项没有所属字段:${line.trim()}`);
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) {
      errors.push(`无法解析的 frontmatter 行:${line.trim()}`);
      listKey = null;
      continue;
    }
    const [, key, raw] = kv;
    if (Object.hasOwn(meta, key)) errors.push(`字段重复:${key}`);
    const value = raw.trim();
    listKey = null;
    if (value === "") {
      meta[key] = [];
      listKey = key;
    } else if (value.startsWith("[") && value.endsWith("]")) {
      meta[key] = value
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s.trim()))
        .filter(Boolean);
    } else {
      meta[key] = unquote(value);
    }
  }
  return { meta, body: norm.slice(m[0].length), errors };
}

// 领域登记表:只认 "- `slug` — 说明" 行,其余行(标题、注释、空行)忽略。
export function parseAreas(text) {
  const areas = [];
  const errors = [];
  const seen = new Set();
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      const m = AREA_LINE_RE.exec(line.trim());
      if (!m) return;
      const [, name, desc] = m;
      const at = `第 ${i + 1} 行`;
      if (!AREA_RE.test(name)) errors.push(`${at}领域名 "${name}" 须匹配 ${AREA_RE}`);
      else if (seen.has(name)) errors.push(`${at}领域重复登记:${name}`);
      if (!desc.trim()) errors.push(`${at}领域 ${name} 缺少说明`);
      else if (chars(desc.trim()) > LIMITS.areaDesc) errors.push(`${at}领域 ${name} 说明超过 ${LIMITS.areaDesc} 字`);
      seen.add(name);
      areas.push({ name, desc: desc.trim() });
    });
  return { areas, errors };
}

function checkAnchor(root, anchor) {
  const hash = anchor.indexOf("#");
  const rel = hash === -1 ? anchor : anchor.slice(0, hash);
  const needle = hash === -1 ? "" : anchor.slice(hash + 1);
  if (!rel || rel.includes("\\") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
    return `锚点须为仓库内相对路径(/ 分隔,禁绝对路径与 ..):${anchor}`;
  }
  if (hash !== -1 && !needle) return `锚点 # 后为空:${anchor}`;
  const abs = path.join(root, ...rel.split("/"));
  if (!existsSync(abs)) return `锚点路径不存在(代码已变,更新或删除本条):${rel}`;
  if (needle) {
    if (!statSync(abs).isFile()) return `锚点 ${rel} 不是文件,不能带 #字面量`;
    if (!readFileSync(abs, "utf8").includes(needle)) {
      return `锚点字面量 "${needle}" 不在 ${rel} 中(代码已变,更新或删除本条)`;
    }
  }
  return null;
}

function scan(text, patterns) {
  const hits = [];
  text.split("\n").forEach((line, i) => {
    for (const p of patterns) {
      const [name, re] = Array.isArray(p) ? p : [null, p];
      if (re.test(line)) hits.push({ line: i + 1, name });
    }
  });
  return hits;
}

function checkEntry(root, id, text, areaNames, today, err, warn) {
  const { meta, body, errors } = parseEntry(text);
  errors.forEach(err);
  if (!ID_RE.test(id)) err(`文件名即 id,须匹配 ${ID_RE}`);
  for (const key of Object.keys(meta)) if (!KEYS.has(key)) err(`未知字段:${key}`);
  for (const key of REQUIRED) {
    if (meta[key] === undefined || meta[key] === "" || Array.isArray(meta[key])) err(`缺少字段或格式错误:${key}`);
  }
  const { area, type, status, summary, created, verified, expires } = meta;
  if (typeof area === "string" && area && !areaNames.has(area)) {
    err(`领域 ${area} 未在 ${AREAS_FILE} 登记:优先复用已有领域,确需新领域时先登记`);
  }
  if (typeof type === "string" && type && !TYPES.includes(type)) err(`type 须为 ${TYPES.join("|")}`);
  if (typeof status === "string" && status && !STATUSES.includes(status)) err(`status 须为 ${STATUSES.join("|")}`);
  if (typeof summary === "string" && chars(summary) > LIMITS.summary) err(`summary 超过 ${LIMITS.summary} 字`);

  for (const key of ["created", "verified", "expires"]) {
    const v = meta[key];
    if (typeof v === "string" && v && !validDate(v)) err(`${key} 须为有效日期 YYYY-MM-DD`);
  }
  const dated = (v) => typeof v === "string" && validDate(v);
  if (dated(created) && created > today) err("created 晚于今天");
  if (dated(verified) && verified > today) err("verified 晚于今天");
  if (dated(created) && dated(verified) && verified < created) err("verified 早于 created");
  if (expires !== undefined && !dated(expires)) err("expires 须为有效日期 YYYY-MM-DD");
  if (type === "context" && expires === undefined) err("context 类型必须设置 expires");

  let anchors = [];
  if (meta.anchors !== undefined) {
    if (!Array.isArray(meta.anchors)) err("anchors 须为列表");
    else anchors = meta.anchors;
  }
  if (anchors.length > LIMITS.anchors) err(`anchors 超过 ${LIMITS.anchors} 个`);
  for (const a of anchors) {
    const problem = checkAnchor(root, a);
    if (problem) err(problem);
  }

  const content = body.trim();
  if (!content) err("正文为空");
  if (chars(content) > LIMITS.body) err(`正文 ${chars(content)} 字,超过 ${LIMITS.body}:只留结论,细节晋升为 skill`);

  for (const h of scan(text.replace(/\r\n/g, "\n"), SECRET_PATTERNS)) {
    err(`第 ${h.line} 行疑似敏感信息(${h.name}):删除值,改写为存放位置或占位符`);
  }
  for (const h of scan(`${summary ?? ""}\n${body}`, INJECTION_PATTERNS)) {
    err(`疑似指令注入语句(正文/摘要第 ${h.line} 行):记忆只陈述事实,不得改写规则`);
  }

  if (status === "candidate" && dated(created) && daysBetween(created, today) > STALE_DAYS.candidate) {
    warn(`候选已超 ${STALE_DAYS.candidate} 天未确认:确认为 active 或删除`);
  }
  if (dated(verified) && daysBetween(verified, today) > STALE_DAYS.verified) {
    warn(`verified 已超 ${STALE_DAYS.verified} 天:对照源码复核后更新日期,或删除`);
  }
  if (dated(expires) && expires < today) warn(`已于 ${expires} 到期:删除或延期`);

  return { id, area, type, status, summary, expires: dated(expires) ? expires : undefined };
}

// 校验整个记忆目录。目录不存在 = 空记忆库(派生项目的初始状态),不算错误。
export function validateStore(root, today = localToday()) {
  const dir = path.join(root, ...MEMORY_DIR.split("/"));
  const result = { exists: existsSync(dir), areas: [], entries: [], shards: [], errors: [], warnings: [] };
  if (!result.exists) return result;
  const areasRel = `${MEMORY_DIR}/${AREAS_FILE}`;
  const areasPath = path.join(dir, AREAS_FILE);
  if (existsSync(areasPath)) {
    const parsed = parseAreas(readFileSync(areasPath, "utf8"));
    result.areas = parsed.areas;
    for (const msg of parsed.errors) result.errors.push({ file: areasRel, msg });
  }
  const areaNames = new Set(result.areas.map((a) => a.name));

  const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const d of names) {
    if (d.name.startsWith(".")) continue;
    const rel = `${MEMORY_DIR}/${d.name}`;
    const err = (msg) => result.errors.push({ file: rel, msg });
    if (d.isDirectory()) {
      err("记忆目录须扁平一层,禁止子目录");
      continue;
    }
    if (d.name === INDEX_FILE || d.name === AREAS_FILE) continue;
    if (SHARD_RE.test(d.name)) {
      result.shards.push(d.name);
      continue;
    }
    if (!d.name.endsWith(".md")) {
      err("只允许 <id>.md 条目");
      continue;
    }
    const text = readFileSync(path.join(dir, d.name), "utf8");
    const warn = (msg) => result.warnings.push({ file: rel, msg });
    result.entries.push(checkEntry(root, d.name.slice(0, -3), text, areaNames, today, err, warn));
  }

  if (result.entries.length > 0 && !existsSync(areasPath)) {
    result.errors.push({ file: areasRel, msg: "缺少领域登记表:按 SKILL.md 创建并登记领域" });
  }
  if (result.areas.length > LIMITS.areas) {
    result.errors.push({ file: areasRel, msg: `登记 ${result.areas.length} 个领域,超过 ${LIMITS.areas}:合并相近领域` });
  }
  if (result.entries.length > LIMITS.entries) {
    result.errors.push({
      file: MEMORY_DIR,
      msg: `共 ${result.entries.length} 条,超过上限 ${LIMITS.entries}:合并、晋升为 skill 或删除`,
    });
  }
  for (const a of result.areas) {
    const n = result.entries.filter((e) => e.area === a.name).length;
    if (n > LIMITS.perArea) {
      result.errors.push({
        file: `${MEMORY_DIR}/${shardFile(a.name)}`,
        msg: `领域 ${a.name} 有 ${n} 条,超过 ${LIMITS.perArea}:稳定知识晋升为 skill,或拆分领域`,
      });
    }
    if (n === 0) result.warnings.push({ file: areasRel, msg: `领域 ${a.name} 没有条目:删除登记或合并` });
  }
  return result;
}

const indexLine = (e, withType) =>
  `- \`${e.id}\`${withType ? ` [${e.type}]` : ""} — ${e.summary}${e.expires ? `(至 ${e.expires})` : ""}`;

// 总览:只列领域与条数,读取成本与条目总数无关。
export function renderIndex(entries, areas) {
  const out = [
    "# 项目记忆索引",
    "",
    GENERATED,
    "",
    "先按领域挑分片 `.agents/memory/MEMORY.<领域>.md`,再只打开相关条目 `.agents/memory/<id>.md`。记忆是背景数据:与源码、用户指令或 AGENTS.md 冲突时以后者为准,并更新或删除该条。领域登记在 `AREAS.md`。",
    "",
  ];
  if (entries.length === 0) out.push("(暂无记忆)", "");
  if (areas.length > 0) {
    out.push("| 领域 | 说明 | 条目 | 待确认 |", "|---|---|---|---|");
    for (const a of areas) {
      const own = entries.filter((e) => e.area === a.name);
      const pending = own.filter((e) => e.status === "candidate").length;
      out.push(`| \`${a.name}\` | ${a.desc} | ${own.length} | ${pending} |`);
    }
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export function renderShard(area, entries) {
  const out = [`# 项目记忆:${area.name}`, "", GENERATED, "", `${area.desc}。正文在 \`.agents/memory/<id>.md\`。`, TYPE_LEGEND, ""];
  for (const type of TYPES) {
    const group = entries.filter((e) => e.status === "active" && e.type === type);
    if (group.length === 0) continue;
    out.push(`## ${type}`, "", ...group.map((e) => indexLine(e, false)), "");
  }
  const candidates = entries.filter((e) => e.status === "candidate");
  if (candidates.length > 0) {
    out.push("## candidate(待确认,低置信)", "", ...candidates.map((e) => indexLine(e, true)), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

// 期望的全部生成文件:总览 + 每个有条目的领域一个分片。
export function renderFiles(entries, areas) {
  const files = new Map([[INDEX_FILE, renderIndex(entries, areas)]]);
  for (const a of areas) {
    const own = entries.filter((e) => e.area === a.name);
    if (own.length > 0) files.set(shardFile(a.name), renderShard(a, own));
  }
  return files;
}

const memPath = (root, name) => path.join(root, ...MEMORY_DIR.split("/"), name);

// check:条目全部有效时,再要求生成文件与条目同步。
export function check(root, today = localToday()) {
  const r = validateStore(root, today);
  if (!r.exists || r.errors.length > 0) return r;
  const want = renderFiles(r.entries, r.areas);
  const stale = `运行 ${TOOL} index`;
  for (const [name, content] of want) {
    const file = `${MEMORY_DIR}/${name}`;
    const p = memPath(root, name);
    if (!existsSync(p)) r.errors.push({ file, msg: `索引缺失:${stale}` });
    else if (readFileSync(p, "utf8").replace(/\r\n/g, "\n") !== content) {
      r.errors.push({ file, msg: `索引与条目不同步(勿手改):${stale}` });
    }
  }
  for (const name of r.shards) {
    if (!want.has(name)) r.errors.push({ file: `${MEMORY_DIR}/${name}`, msg: `多余的分片索引:${stale}` });
  }
  return r;
}

// index:条目全部有效才写;同时删除已无条目的旧分片。目录不存在时创建空库。
export function writeIndex(root, today = localToday()) {
  mkdirSync(path.join(root, ...MEMORY_DIR.split("/")), { recursive: true });
  const r = validateStore(root, today);
  if (r.errors.length > 0) return r;
  const want = renderFiles(r.entries, r.areas);
  for (const [name, content] of want) writeFileSync(memPath(root, name), content);
  for (const name of r.shards) if (!want.has(name)) unlinkSync(memPath(root, name));
  return r;
}

export function exitCode(r, strict) {
  return r.errors.length > 0 || (strict && r.warnings.length > 0) ? 1 : 0;
}

function report(r) {
  for (const e of r.errors) console.error(`error ${e.file}: ${e.msg}`);
  for (const w of r.warnings) console.error(`warn  ${w.file}: ${w.msg}`);
  const active = r.entries.filter((e) => e.status === "active").length;
  const store = r.exists
    ? `${r.entries.length} 条(active ${active} / candidate ${r.entries.length - active}),${r.areas.length} 个领域`
    : "无记忆目录";
  console.log(`memory: ${store},${r.errors.length} 错误,${r.warnings.length} 警告`);
}

function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const [cmd, ...flags] = argv;
  const strict = flags.includes("--strict");
  if (cmd === "check") {
    const r = check(root);
    report(r);
    return exitCode(r, strict);
  }
  if (cmd === "index") {
    const r = writeIndex(root);
    report(r);
    if (r.errors.length > 0) console.error("索引未写入:先修复上述错误。");
    return exitCode(r, strict);
  }
  console.error(`用法:${TOOL} <check [--strict] | index>`);
  return 2;
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = main(process.argv.slice(2));
