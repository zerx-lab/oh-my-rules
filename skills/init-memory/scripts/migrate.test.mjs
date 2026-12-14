import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BEGIN, init, TOOL } from "./init.mjs";
import { apply, archive, claudeMemoryDir, DRAFTS_DIR, scan, stage, switchTool } from "./migrate.mjs";

const TODAY = "2026-12-07";
const TEMPLATE_TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "template", TOOL);

function tree(files = {}, prefix = "migrate-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) put(root, rel, content);
  return root;
}
function put(root, rel, content) {
  const p = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
}
const read = (root, rel) => readFileSync(path.join(root, ...rel.split("/")), "utf8");
const has = (root, rel) => existsSync(path.join(root, ...rel.split("/")));
const drafts = (root) => (has(root, DRAFTS_DIR) ? readdirSync(path.join(root, ...DRAFTS_DIR.split("/"))).sort() : []);

async function checkStore(root) {
  const { check } = await import(pathToFileURL(path.join(root, ...TOOL.split("/"))).href);
  return check(root, TODAY);
}

// 填好草稿的 area,并在 AREAS.md 登记。
function fill(root, id, area = "general") {
  const rel = `${DRAFTS_DIR}/${id}.md`;
  put(root, rel, read(root, rel).replace(/^area:$/m, `area: ${area}`).replace(/^type:$/m, "type: reference").replace(/^expires:$/m, "expires: 2027-01-31"));
  const areas = read(root, ".agents/memory/AREAS.md");
  if (!areas.includes(`\`${area}\``)) put(root, ".agents/memory/AREAS.md", `${areas.trimEnd()}\n- \`${area}\` — 通用\n`);
}

// 带 Claude Code auto memory 的项目;返回 { root, claudeDir, memDir }。
async function claudeProject() {
  const root = tree();
  await init(root);
  const claudeDir = tree({}, "claude-");
  const memDir = claudeMemoryDir(root, claudeDir);
  put(memDir, "user_role.md", "---\nname: 角色\ndescription: 用户是后端工程师,偏好简短回复\ntype: user\n---\n用户是后端工程师,偏好简短回复。\n");
  put(memDir, "feedback_tests.md", "---\nname: tests\ndescription: 集成测试必须连真实数据库\ntype: feedback\n---\n集成测试必须连真实数据库,不要 mock。token: abc123def456ghi\n");
  put(memDir, "project_freeze.md", "---\nname: freeze\ndescription: 发版冻结到月底\ntype: project\n---\n发版冻结到月底,只合入修复。\n");
  put(memDir, "MEMORY.md", "# Memory\n- [角色](user_role.md)\n- [tests](feedback_tests.md)\n- [freeze](project_freeze.md)\n部署走 staging 集群,dashboard 在内部 wiki。\n");
  return { root, claudeDir, memDir };
}

test("Claude auto memory:stage 生成草稿(类型映射、脱敏、注释提示),area 未填 apply 失败并回滚", async () => {
  const { root, claudeDir } = await claudeProject();
  const s = scan(root, { claudeDir });
  assert.equal(s.sources[0].kind, "claude");
  assert.equal(s.sources[0].pending, 4);

  const m = stage(root, { claudeDir, today: TODAY });
  assert.deepEqual(drafts(root), ["claude-memory-index.md", "feedback-tests.md", "project-freeze.md", "user-role.md"]);
  const fb = read(root, `${DRAFTS_DIR}/feedback-tests.md`);
  assert.match(fb, /^type: preference$/m);
  assert.match(fb, /<redacted:口令\/密钥赋值>/);
  assert.ok(!fb.includes("abc123def456ghi"));
  assert.match(fb, /# 提示:已脱敏 1 处/);
  const pj = read(root, `${DRAFTS_DIR}/project-freeze.md`);
  assert.match(pj, /^type: context$/m);
  assert.match(pj, /^expires:$/m);
  assert.equal(m.items.length, 4);

  const r = await apply(root, { today: TODAY });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.file.startsWith(DRAFTS_DIR) && /area/.test(e.msg)));
  assert.ok(!has(root, ".agents/memory/feedback-tests.md"), "失败不落库");
  assert.equal(drafts(root).length, 4, "草稿保留待修");
});

test("审阅后 apply:落库、删注释、记账;删掉的草稿记为拒绝;再次 stage 不重复;archive 归档 Claude 目录", async () => {
  const { root, claudeDir, memDir } = await claudeProject();
  stage(root, { claudeDir, today: TODAY });
  for (const id of ["feedback-tests", "project-freeze", "user-role"]) fill(root, id);
  rmSync(path.join(root, ...DRAFTS_DIR.split("/"), "claude-memory-index.md"));

  const r = await apply(root, { today: TODAY });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.imported.length, 3);
  assert.equal(r.rejected.length, 1);
  const entry = read(root, ".agents/memory/feedback-tests.md");
  assert.ok(!/^#/m.test(entry.split("---")[1]), "frontmatter 注释已去掉");
  assert.ok(!has(root, DRAFTS_DIR));
  assert.deepEqual((await checkStore(root)).errors, []);
  assert.match(read(root, ".agents/memory/MEMORY.md"), /`general`/);

  assert.equal(stage(root, { claudeDir, today: TODAY }).items.length, 0, "已决来源不再导入");
  assert.equal(scan(root, { claudeDir }).sources[0].pending, 0);

  const a = archive(root, { claudeDir, today: TODAY });
  assert.equal(a.archived.length, 1);
  assert.ok(!existsSync(memDir));
  assert.ok(existsSync(`${memDir}.migrated-${TODAY}`));
});

test("同名冲突与重复:已有条目同名则换 id,内容相近提示重复;草稿改成已有 id 时 apply 拒绝覆盖", async () => {
  const root = tree();
  await init(root);
  put(root, ".agents/memory/AREAS.md", `${read(root, ".agents/memory/AREAS.md")}\n- \`general\` — 通用\n`);
  put(
    root,
    ".agents/memory/notes.md",
    "---\narea: general\ntype: decision\nstatus: active\nsummary: 选用 PostgreSQL 作为主库\ncreated: 2026-12-01\nverified: 2026-12-01\n---\n选用 PostgreSQL 作为主库,因为需要 JSONB 与事务 DDL。\n",
  );
  put(root, "memory-bank/notes.md", "选用 PostgreSQL 作为主库,因为需要 JSONB 与事务 DDL 支持。\n");
  const m = stage(root, { today: TODAY });
  assert.deepEqual(m.items.map((i) => i.id), ["notes-2"]);
  assert.match(read(root, `${DRAFTS_DIR}/notes-2.md`), /疑似与 notes 重复/);

  fill(root, "notes-2");
  cpSync(path.join(root, ...DRAFTS_DIR.split("/"), "notes-2.md"), path.join(root, ...DRAFTS_DIR.split("/"), "notes.md"));
  rmSync(path.join(root, ...DRAFTS_DIR.split("/"), "notes-2.md"));
  const r = await apply(root, { today: TODAY });
  assert.equal(r.ok, false);
  assert.match(r.errors[0].msg, /与已有条目 .*notes\.md 同名/);
  assert.match(read(root, ".agents/memory/notes.md"), /status: active/, "已有条目未被覆盖");
});

test("--source 按二级标题拆分;仓内不合规的 .agents/memory 文件原地替换", async () => {
  const root = tree();
  await init(root);
  put(root, ".agents/memory/old-note.md", "随手记:CI 只在 main 分支跑 e2e。\n");
  const ext = tree({ "export.md": "# 导出\n\n## 发布流程\n先打 tag 再发版。\n\n## 监控\n告警看 Grafana 的 api 面板。\n" }, "src-");
  const m = stage(root, { sources: [path.join(ext, "export.md")], today: TODAY });
  assert.deepEqual(m.items.map((i) => i.id).sort(), ["file-" + m.items.find((i) => i.title === "发布流程").key.slice(0, 8), "file-" + m.items.find((i) => i.title === "监控").key.slice(0, 8), "old-note"].sort());

  for (const i of m.items) fill(root, i.id);
  const r = await apply(root, { today: TODAY });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.match(read(root, ".agents/memory/old-note.md"), /^---\narea: general/);
  assert.deepEqual((await checkStore(root)).errors, []);
});

test("stage 前置:未 init 报错;有旧工具要求先 switch-tool;已有草稿要求 apply 或 --reset", async () => {
  assert.throws(() => stage(tree(), { today: TODAY }), /先运行 init/);

  const root = tree();
  await init(root);
  put(root, "MEMORY.md", "部署走 staging。\n");
  stage(root, { today: TODAY });
  assert.throws(() => stage(root, { today: TODAY }), /已有待审草稿/);
  assert.equal(stage(root, { reset: true, today: TODAY }).items.length, 1);

  put(root, ".agents/skills/old-mem/scripts/memory.mjs", "export {};\n");
  assert.throws(() => stage(root, { reset: true, today: TODAY }), /先 switch-tool/);
});

test("switch-tool:同格式旧工具 → project-memory,条目保留,旧节替换为标记块,引用改写,旧规则不重复", async () => {
  const entry =
    "---\narea: backend\ntype: gotcha\nstatus: active\nsummary: s\ncreated: 2026-12-01\nverified: 2026-12-01\nanchors:\n  - Taskfile.yml#memory:check\n---\n事实。\n";
  const root = tree({
    ".agents/skills/zerx-memory/SKILL.md": "---\nname: zerx-memory\n---\n旧协议\n",
    ".agents/memory/AREAS.md": "# 领域\n\n- `backend` — 后端\n",
    ".agents/memory/fact-one.md": entry,
    "AGENTS.md":
      "# P\n\n## 10. 守卫\n见 `skill://zerx-memory`。\n\n## 11. 项目记忆(跨 agent 共享)\n\n- 写:读 `.agents/skills/zerx-memory/SKILL.md`,存 `.agents/memory`。\n\n## 12. 其他\n保留。\n",
    "Taskfile.yml": "vars:\n  MEMORY_TOOL: .agents/skills/zerx-memory/scripts/memory.mjs\ntasks:\n  memory:check:\n    cmds: [node {{.MEMORY_TOOL}} check]\n",
    ".omp/rules/arch-memory-no-secrets.md": '---\nglobs:\n  - ".agents/memory/*.md"\n---\n见 skill://zerx-memory\n',
    "cmd/seed.go": 'var seeds = []string{".agents/skills/zerx-memory/assets/AREAS.md", ".agents/skills/zerx-memory/scripts/*"}\n',
  });
  put(root, ".agents/skills/zerx-memory/scripts/memory.mjs", readFileSync(TEMPLATE_TOOL, "utf8"));
  await assert.rejects(init(root), /switch-tool/);

  const r = await switchTool(root, { today: TODAY });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok(!has(root, ".agents/skills/zerx-memory"));
  assert.ok(has(root, `${r.backup}/scripts/memory.mjs`));
  assert.equal(read(root, ".agents/memory/fact-one.md"), entry);
  const agents = read(root, "AGENTS.md");
  assert.equal(agents.split(BEGIN).length, 2);
  assert.ok(!agents.includes("## 11."));
  assert.match(agents, /## 10\. 守卫\n见 `skill:\/\/project-memory`/);
  assert.match(agents, /## 12\. 其他\n保留。/);
  assert.match(read(root, "Taskfile.yml"), /MEMORY_TOOL: \.agents\/skills\/project-memory\/scripts\/memory\.mjs/);
  assert.equal(
    read(root, "cmd/seed.go"),
    'var seeds = []string{".agents/skills/zerx-memory/assets/AREAS.md", ".agents/skills/project-memory/scripts/*"}\n',
    "新工具没有的路径不改写",
  );
  assert.ok(r.mentions.includes("cmd/seed.go:1"));
  assert.ok(!has(root, ".omp/rules/memory-no-secrets.md"), "已有同类规则,不装重复");
  assert.match(read(root, ".omp/rules/arch-memory-no-secrets.md"), /skill:\/\/project-memory/);
  assert.deepEqual((await checkStore(root)).errors, []);
});

test("switch-tool:旧条目不合协议时不动任何文件", async () => {
  const root = tree({
    ".agents/memory/AREAS.md": "# 领域\n\n- `backend` — 后端\n",
    ".agents/memory/bad.md": "---\narea: backend\ntype: gotcha\nstatus: active\nsummary: s\ncreated: 2026-12-01\nverified: 2026-12-01\nowner: me\n---\n事实。\n",
  });
  // 旧工具放宽了字段校验:它眼里 bad.md 合法。
  put(root, ".agents/skills/zerx-memory/scripts/memory.mjs", "export const validateStore = () => ({ errors: [] });\n");
  const r = await switchTool(root, { today: TODAY });
  assert.equal(r.ok, false);
  assert.match(r.errors.map((e) => e.msg).join(), /未知字段:owner/);
  assert.ok(has(root, ".agents/skills/zerx-memory/scripts/memory.mjs"));
  assert.ok(!has(root, TOOL));
});
