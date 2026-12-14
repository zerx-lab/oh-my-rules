import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BEGIN, END, init, SKILL_DIR, TOOL } from "./init.mjs";

function repo(files = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "init-memory-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return root;
}

const read = (root, rel) => readFileSync(path.join(root, ...rel.split("/")), "utf8");
const has = (root, rel) => existsSync(path.join(root, ...rel.split("/")));
const actionOf = (r, file) => r.actions.find((a) => a.file.startsWith(file))?.action;

async function checkStore(root) {
  const { check } = await import(pathToFileURL(path.join(root, ...TOOL.split("/"))).href);
  return check(root);
}

test("空项目:装齐工具、空库、AGENTS.md 节、Claude 设置、omp 规则,且 check 通过", async () => {
  const root = repo();
  const r = await init(root);
  for (const rel of [`${SKILL_DIR}/SKILL.md`, TOOL, ".agents/memory/AREAS.md", ".agents/memory/MEMORY.md", ".omp/rules/memory-no-secrets.md"]) {
    assert.ok(has(root, rel), rel);
  }
  assert.match(read(root, "AGENTS.md"), new RegExp(`^${BEGIN}\\n## 项目记忆`));
  assert.deepEqual(JSON.parse(read(root, ".claude/settings.json")), { autoMemoryEnabled: false });
  assert.ok(r.actions.every((a) => a.action === "create"), JSON.stringify(r.actions));
  const c = await checkStore(root);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.areas, [], "不预置领域");
});

test("重复运行幂等:全部 unchanged", async () => {
  const root = repo();
  await init(root);
  const r = await init(root);
  assert.ok(r.actions.every((a) => a.action === "unchanged"), JSON.stringify(r.actions));
});

test("已有 AGENTS.md:追加到末尾,保留原文", async () => {
  const root = repo({ "AGENTS.md": "# Foo\n\n规则 A\n" });
  await init(root);
  const text = read(root, "AGENTS.md");
  assert.ok(text.startsWith("# Foo\n\n规则 A\n\n" + BEGIN));
  assert.ok(text.endsWith(`${END}\n`));
});

test("本地改过的托管文件默认保留;--force 覆盖工具但不碰 AREAS.md 与条目", async () => {
  const root = repo();
  await init(root);
  const areas = "# 记忆领域\n\n- `api` — 接口层\n";
  const entry = "---\narea: api\ntype: preference\nstatus: active\nsummary: s\ncreated: 2026-12-01\nverified: 2026-12-01\n---\n正文。\n";
  writeFileSync(path.join(root, ".agents/memory/AREAS.md"), areas);
  writeFileSync(path.join(root, ".agents/memory/keep-me.md"), entry);
  writeFileSync(path.join(root, SKILL_DIR, "SKILL.md"), "本地改动\n");
  const agents = read(root, "AGENTS.md").replace("## 项目记忆", "## 改过的记忆");
  writeFileSync(path.join(root, "AGENTS.md"), agents);

  const soft = await init(root);
  assert.equal(actionOf(soft, `${SKILL_DIR}/SKILL.md`), "skip");
  assert.equal(actionOf(soft, "AGENTS.md"), "skip");
  assert.equal(actionOf(soft, ".agents/memory/AREAS.md"), "keep");
  assert.equal(read(root, `${SKILL_DIR}/SKILL.md`), "本地改动\n");

  const hard = await init(root, { force: true });
  assert.equal(actionOf(hard, `${SKILL_DIR}/SKILL.md`), "update");
  assert.equal(actionOf(hard, "AGENTS.md"), "update");
  assert.equal(actionOf(hard, ".agents/memory/AREAS.md"), "keep");
  assert.equal(read(root, ".agents/memory/AREAS.md"), areas);
  assert.equal(read(root, ".agents/memory/keep-me.md"), entry);
  assert.match(read(root, "AGENTS.md"), /## 项目记忆/);
  assert.equal(read(root, "AGENTS.md").split(BEGIN).length, 2, "块不重复");
  assert.match(read(root, ".agents/memory/MEMORY.md"), /`api`/);
  assert.deepEqual((await checkStore(root)).errors, []);
});

test("已有其他记忆工具(如 zerx-memory):拒绝安装且不写任何文件", async () => {
  const root = repo({ ".agents/skills/zerx-memory/scripts/memory.mjs": "// x\n" });
  await assert.rejects(init(root), /已有其他记忆工具/);
  assert.ok(!has(root, "AGENTS.md"));
  assert.ok(!has(root, SKILL_DIR));
});

test("Claude 设置:合并已有字段;非法 JSON 跳过并提示", async () => {
  const merged = repo({ ".claude/settings.json": '{"hooks": {"x": 1}}' });
  await init(merged);
  assert.deepEqual(JSON.parse(read(merged, ".claude/settings.json")), { hooks: { x: 1 }, autoMemoryEnabled: false });

  const broken = repo({ ".claude/settings.json": "{oops" });
  const r = await init(broken);
  assert.equal(actionOf(r, ".claude/settings.json"), "skip");
  assert.equal(read(broken, ".claude/settings.json"), "{oops");
  assert.ok(r.notes.some((n) => n.includes("autoMemoryEnabled")));
});

test("CLAUDE.md:未引用 AGENTS.md 时同步写入;@AGENTS.md 时不写", async () => {
  const plain = repo({ "CLAUDE.md": "# C\n" });
  await init(plain);
  assert.ok(read(plain, "CLAUDE.md").includes(BEGIN));
  assert.ok(read(plain, "AGENTS.md").includes(BEGIN));

  const imported = repo({ "CLAUDE.md": "@AGENTS.md\n" });
  await init(imported);
  assert.equal(read(imported, "CLAUDE.md"), "@AGENTS.md\n");
});

test("已有无标记旧记忆节:不追加第二份并提示;已有同类 omp 规则:不装重复规则", async () => {
  const agents = "# P\n\n## 11. 项目记忆\n存 `.agents/memory`。\n";
  const root = repo({ "AGENTS.md": agents, ".omp/rules/old.md": '---\nglobs:\n  - ".agents/memory/*.md"\n---\nx\n' });
  const r = await init(root);
  assert.equal(read(root, "AGENTS.md"), agents);
  assert.ok(r.notes.some((n) => n.includes("第 3 行已有旧“项目记忆”节")));
  assert.equal(actionOf(r, ".omp/rules/memory-no-secrets.md"), "dup");
  assert.ok(!has(root, ".omp/rules/memory-no-secrets.md"));
});

test("--no-claude / --no-omp 跳过对应文件", async () => {
  const root = repo();
  await init(root, { claude: false, omp: false });
  assert.ok(!has(root, ".claude"));
  assert.ok(!has(root, ".omp"));
  assert.ok(has(root, TOOL));
});

test("--dry-run 只报告,不写入", async () => {
  const root = repo();
  const r = await init(root, { dryRun: true });
  assert.ok(r.actions.length > 0);
  assert.ok(!has(root, ".agents"));
  assert.ok(!has(root, "AGENTS.md"));
  assert.ok(!has(root, ".claude"));
});
