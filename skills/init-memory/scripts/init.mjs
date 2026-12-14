#!/usr/bin/env node
// init-memory:把项目记忆系统(.agents/memory + project-memory skill + 校验工具)装进任意项目。
// 纯 Node ESM,无依赖;幂等,可重复运行。
// 用法:node init.mjs [项目目录=cwd] [--dry-run] [--force] [--no-claude] [--no-omp]
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_DIR = path.join(HERE, "..", "template");
const SNIPPET = path.join(HERE, "..", "snippets", "agents-section.md");

export const SKILL_DIR = ".agents/skills/project-memory";
export const TOOL = `${SKILL_DIR}/scripts/memory.mjs`;
export const BEGIN = "<!-- project-memory:begin -->";
export const END = "<!-- project-memory:end -->";
// 用户数据:只在缺失时创建,--force 也不覆盖。
const DATA_FILES = new Set([".agents/memory/AREAS.md"]);
const CLAUDE_SETTINGS = ".claude/settings.json";
const OMP_RULE = ".omp/rules/memory-no-secrets.md";

const abs = (root, rel) => path.join(root, ...rel.split("/"));
const readText = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

function listFiles(dir, base = "") {
  const out = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...listFiles(path.join(dir, d.name), rel));
    else if (d.name !== ".DS_Store") out.push(rel);
  }
  return out.sort();
}

// 已有其他记忆工具(如 ZKit 的 zerx-memory)时拒绝安装,避免两套协议并存。
export function findConflicts(root) {
  const skills = abs(root, ".agents/skills");
  if (!existsSync(skills)) return [];
  return readdirSync(skills, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "project-memory")
    .map((d) => `.agents/skills/${d.name}/scripts/memory.mjs`)
    .filter((rel) => existsSync(abs(root, rel)));
}

// 项目自带的、同样守卫 .agents/memory 的 omp 规则(如 ZKit 的 arch-memory-no-secrets)。
export function findOtherMemoryRule(root) {
  const dir = abs(root, ".omp/rules");
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir)
    .filter((f) => f.endsWith(".md") && `.omp/rules/${f}` !== OMP_RULE)
    .sort()
    .find((f) => /^\s*-\s*["']?\.agents\/memory\//m.test(readText(path.join(dir, f))));
  return name ? `.omp/rules/${name}` : null;
}

// 无标记的旧“项目记忆”节:标题含“项目记忆/project memory”,且节内提到 .agents/memory。
// 返回 { start, end }(行号,end 不含);多处命中返回 { ambiguous: true };无命中返回 null。
export function findLegacySection(text) {
  const lines = text.split("\n");
  const heads = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) heads.push({ i, level: m[1].length, title: m[2] });
  });
  const hits = [];
  heads.forEach((h, k) => {
    if (!/项目记忆|project memory/i.test(h.title)) return;
    const next = heads.slice(k + 1).find((n) => n.level <= h.level);
    const end = next ? next.i : lines.length;
    if (lines.slice(h.i, end).join("\n").includes(".agents/memory")) hits.push({ start: h.i, end });
  });
  if (hits.length > 1) return { ambiguous: true };
  return hits[0] ?? null;
}

// 在 Markdown 中插入或替换标记块;返回新文本与动作。
// 已有无标记的旧记忆节时:replaceLegacy 则就地替换,否则不追加(避免两份读协议)。
export function upsertBlock(text, block, { force = false, replaceLegacy = false } = {}) {
  const i = text.indexOf(BEGIN);
  const j = text.indexOf(END);
  if (i !== -1 && j > i) {
    const next = text.slice(0, i) + block + text.slice(j + END.length);
    if (next === text) return { next: text, action: "unchanged" };
    return force ? { next, action: "update" } : { next: text, action: "skip" };
  }
  const legacy = findLegacySection(text);
  if (legacy?.ambiguous) return { next: text, action: "skip", legacy: "ambiguous" };
  if (legacy) {
    if (!replaceLegacy) return { next: text, action: "skip", legacy: `第 ${legacy.start + 1} 行` };
    const lines = text.split("\n");
    const before = lines.slice(0, legacy.start).join("\n").trimEnd();
    const after = lines.slice(legacy.end).join("\n").trim();
    const next = `${before ? `${before}\n\n` : ""}${block}\n${after ? `\n${after}\n` : ""}`;
    return { next, action: "update" };
  }
  return { next: text.trim() ? `${text.trimEnd()}\n\n${block}\n` : `${block}\n`, action: text ? "update" : "create" };
}

export async function init(root, { force = false, dryRun = false, claude = true, omp = true, replaceLegacy = false } = {}) {
  const actions = [];
  const notes = [];
  const conflicts = findConflicts(root);
  if (conflicts.length > 0) {
    const names = conflicts.map((rel) => rel.split("/")[2]);
    throw new Error(
      `项目已有其他记忆工具:${conflicts.join(", ")}。不要再装一套;格式相同的旧工具用 ` +
        `\`node ${path.join(HERE, "migrate.mjs")} switch-tool <dir> --from ${names[0]}\` 切换。`,
    );
  }
  const write = (rel, content) => {
    if (dryRun) return;
    mkdirSync(path.dirname(abs(root, rel)), { recursive: true });
    writeFileSync(abs(root, rel), content);
  };
  const put = (rel, content) => {
    const p = abs(root, rel);
    let action = "create";
    if (existsSync(p)) {
      if (readText(p) === content) action = "unchanged";
      else if (DATA_FILES.has(rel)) action = "keep";
      else action = force ? "update" : "skip";
    }
    if (action === "create" || action === "update") write(rel, content);
    actions.push({ action, file: rel });
  };

  const otherRule = omp ? findOtherMemoryRule(root) : null;
  for (const rel of listFiles(TEMPLATE_DIR)) {
    if (!omp && rel.startsWith(".omp/")) continue;
    if (otherRule && rel === OMP_RULE) {
      actions.push({ action: "dup", file: rel });
      notes.push(`${otherRule} 已守卫 .agents/memory,未装重复规则 ${rel}`);
      continue;
    }
    put(rel, readText(path.join(TEMPLATE_DIR, rel)));
  }

  // 读协议块:写进 AGENTS.md(缺失则创建);CLAUDE.md 存在且未 @import AGENTS.md 时同步写入(Claude Code 优先读它)。
  const block = `${BEGIN}\n${readText(SNIPPET).trimEnd()}\n${END}`;
  const claudeMd = abs(root, "CLAUDE.md");
  const targets = ["AGENTS.md"];
  if (existsSync(claudeMd) && !/@AGENTS\.md\b/.test(readText(claudeMd))) targets.push("CLAUDE.md");
  for (const f of targets) {
    const p = abs(root, f);
    const { next, action, legacy } = upsertBlock(existsSync(p) ? readText(p) : "", block, { force, replaceLegacy });
    if (action === "create" || action === "update") write(f, next);
    actions.push({ action, file: `${f}(项目记忆节)` });
    if (legacy) {
      notes.push(
        legacy === "ambiguous"
          ? `${f} 有多处旧“项目记忆”节:手动合并为一个标记块`
          : `${f} ${legacy}已有旧“项目记忆”节,未追加:手动替换,或用 migrate.mjs switch-tool`,
      );
    }
  }

  // Claude Code auto memory 默认开启,会把“记住”写进本机私有目录;项目内关闭。
  if (claude) {
    const p = abs(root, CLAUDE_SETTINGS);
    if (!existsSync(p)) {
      write(CLAUDE_SETTINGS, `${JSON.stringify({ autoMemoryEnabled: false }, null, 2)}\n`);
      actions.push({ action: "create", file: CLAUDE_SETTINGS });
    } else {
      let cfg;
      try {
        cfg = JSON.parse(readText(p));
      } catch {
        cfg = undefined;
      }
      if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
        actions.push({ action: "skip", file: CLAUDE_SETTINGS });
        notes.push(`${CLAUDE_SETTINGS} 不是合法 JSON 对象:手动加 "autoMemoryEnabled": false`);
      } else if (cfg.autoMemoryEnabled === false) {
        actions.push({ action: "unchanged", file: CLAUDE_SETTINGS });
      } else {
        write(CLAUDE_SETTINGS, `${JSON.stringify({ ...cfg, autoMemoryEnabled: false }, null, 2)}\n`);
        actions.push({ action: "update", file: CLAUDE_SETTINGS });
      }
    }
  }

  // 用项目内(可能已被本地修改的)工具生成索引,保证 check 与之同步。
  const index = ".agents/memory/MEMORY.md";
  if (dryRun) {
    actions.push({ action: existsSync(abs(root, index)) ? "reindex" : "create", file: index });
  } else {
    const before = existsSync(abs(root, index)) ? readText(abs(root, index)) : null;
    const { writeIndex } = await import(pathToFileURL(abs(root, TOOL)).href);
    const r = writeIndex(root);
    for (const e of r.errors) notes.push(`记忆校验错误 ${e.file}: ${e.msg}`);
    const after = existsSync(abs(root, index)) ? readText(abs(root, index)) : null;
    const action = r.errors.length > 0 ? "skip" : before === null ? "create" : before === after ? "unchanged" : "update";
    actions.push({ action, file: index });
  }

  if (actions.some((a) => a.action === "skip")) notes.push("skip = 本地内容与模板不同,已保留;确认要覆盖时加 --force(不影响记忆数据)");
  if (omp && existsSync(abs(root, ".omp/rules/memory-no-secrets.md"))) {
    notes.push("omp 规则按路径门控:默认 hashline edit 不带 path,增量编辑时规则可能不触发;需要时在 .omp/config.yml 设 edit.mode: replace");
  }
  return { actions, notes };
}

function parseArgs(argv) {
  const opts = { force: false, dryRun: false, claude: true, omp: true, help: false };
  const dirs = [];
  for (const a of argv) {
    if (a === "--force") opts.force = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-claude") opts.claude = false;
    else if (a === "--no-omp") opts.omp = false;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a.startsWith("-")) throw new Error(`未知参数:${a}`);
    else dirs.push(a);
  }
  if (dirs.length > 1) throw new Error("只能指定一个项目目录");
  return { opts, dir: dirs[0] ?? process.cwd() };
}

const USAGE = "用法:node init.mjs [项目目录=cwd] [--dry-run] [--force] [--no-claude] [--no-omp]";

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    return 2;
  }
  const { opts, dir } = parsed;
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const root = path.resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`不是目录:${root}`);
    return 2;
  }
  let result;
  try {
    result = await init(root, opts);
  } catch (e) {
    console.error(`init-memory: ${e.message}`);
    return 1;
  }
  console.log(`init-memory${opts.dryRun ? "(dry-run,未写入)" : ""} → ${root}`);
  for (const a of result.actions) console.log(`  ${a.action.padEnd(9)} ${a.file}`);
  for (const n of result.notes) console.log(`注意:${n}`);
  console.log(`下一步:把 \`node ${TOOL} check\` 接入项目 lint 与 CI;写记忆前读 ${SKILL_DIR}/SKILL.md。`);
  console.log(`已有记忆(Claude auto memory、memory-bank 等):\`node ${path.join(HERE, "migrate.mjs")} scan ${root}\` 盘点后迁移。`);
  return 0;
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main(process.argv.slice(2));
