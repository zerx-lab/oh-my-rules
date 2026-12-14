---
name: init-memory
description: "把跨 agent 共享的项目记忆系统(.agents/memory 条目 + 领域分片索引 + 校验工具 + project-memory 写入协议)装进任意项目,并把已有记忆(Claude Code auto memory、memory-bank、手写记忆文件、同格式旧工具如 zerx-memory、omp/Codex 导出)迁移进来。用户说 init-memory、/init-memory、初始化项目记忆、给项目加记忆系统、迁移记忆、导入记忆、升级记忆工具时使用。Keywords: init-memory, 初始化记忆, 项目记忆, 记忆系统, 迁移记忆, 导入记忆, migrate, memory init, .agents/memory, project-memory, AREAS.md, MEMORY.md, auto memory, memory-bank, zerx-memory"
---
# init-memory

把 ZKit 的项目记忆系统通用化后装进目标项目,并迁入项目已有的记忆。装好后项目自带写入协议 `skill://project-memory`,不再依赖本 skill。

下文 `$S` 指本文件所在目录下的 `scripts/`，从规则集合根目录运行时为 `skills/init-memory/scripts`。安装到其他位置后，按本文件的实际位置解析脚本路径。`<dir>` 为目标项目根目录，默认使用当前工作目录。

## 1. 先盘点(只读)
`node $S/migrate.mjs scan <dir>`:报告是否已装、旧记忆工具、待审草稿、每个来源的条数与待迁移数。按结果走:

| scan 结果 | 走哪步 |
|---|---|
| 有旧记忆工具(`.agents/skills/<名>/scripts/memory.mjs`) | 2B 切换工具 |
| 未安装 | 2A 安装 |
| 有来源待迁移 | 3 迁移条目 |

## 2A. 安装
1. 预览:`node $S/init.mjs <dir> --dry-run`;执行去掉 `--dry-run`。升级已装工具加 `--force`(不碰 `AREAS.md` 与条目)。
2. 已有无标记的旧“项目记忆”节、或同类 omp 规则时,脚本不追加、不重复安装,并在“注意”行说明;按提示处理。

| 目标路径 | 作用 | 已存在且不同 |
|---|---|---|
| `.agents/skills/project-memory/` | 写入协议 + 校验/索引工具(纯 Node) | skip;`--force` 覆盖 |
| `.agents/memory/AREAS.md` | 空领域登记表 | 永不覆盖 |
| `.agents/memory/MEMORY.md` | 用项目内工具 `index` 生成 | 重新生成 |
| `AGENTS.md`(缺失则创建)、`CLAUDE.md`(存在且未 `@AGENTS.md` 时) | `<!-- project-memory:begin/end -->` 读协议块 | 块不同 skip,`--force` 覆盖;有旧记忆节则不追加 |
| `.claude/settings.json` | `autoMemoryEnabled: false`,合并其余字段 | 非法 JSON 时 skip;`--no-claude` 不动 |
| `.omp/rules/memory-no-secrets.md` | omp TTSR:记忆条目禁写密钥 | 已有同类规则时不装(`dup`);`--no-omp` 不装 |

## 2B. 切换同格式旧工具(如 ZKit 派生项目的 zerx-memory)
`node $S/migrate.mjs switch-tool <dir> [--from <旧 skill 名>]`
- 先用新协议校验旧条目;不合规则一个文件都不动,列出错误,修完重跑。
- 旧 skill 目录备份到 `.agents/memory/.import/old-tools/<名>/` 后移除;条目原地保留;旧“项目记忆”节替换为标记块。
- 只把指向新工具里**确实存在**的路径改写为 `project-memory`(如 `scripts/memory.mjs`、`SKILL.md`、`skill://<旧名>`);旧工具独有路径(如 `assets/`)不改。
- 输出的“仍提到旧名的位置”逐个人工判断:skill 索引表、生成器代码等按项目语义改或保留。
- ZKit 本仓库是模板源(`task new` 依赖 `zerx-memory/assets`),不要在 ZKit 里执行。

## 3. 迁移条目
来源自动发现:Claude Code auto memory(`autoMemoryDirectory` 或 `~/.claude/projects/<编码路径>/memory/`)、仓内 `MEMORY.md` / `memory-bank/` / `.memory/` / `.claude/memory/`、`.agents/memory` 里不合协议的手写文件(原地替换)。其他来源用 `--source <文件|目录>`(可多次);omp 记忆先 `read memory://root/MEMORY.md`、`memory://root/learned.md` 存成临时文件再传入;Codex `~/.codex/memories` 跨项目,只挑本项目相关内容。

1. `node $S/migrate.mjs stage <dir> [--source …]`:每条来源生成一份草稿到 `.agents/memory/.import/drafts/<id>.md`。已决过的来源(ledger)不再出现;同一内容多处出现只出一份;与已有条目同名自动换 id;密钥形态自动脱敏为 `<redacted:类别>`。
2. 逐份审阅草稿(主会话做,按 `skill://project-memory` 的「放哪」与「写入门槛」判断):
   - 没价值、能从代码/git 推出、已在 `AGENTS.md` 或 skills 里 → 删除草稿文件(记为拒绝)。
   - `# 提示:疑似与 X 重复` → 把新信息合并进已有条目 X(原地改,`verified` 设今天),删除草稿。
   - 保留的:填 `area`(先在 `AREAS.md` 登记,按子系统划分)、核对 `type`/`summary`、`context` 填 `expires`;对源码或用户核实过才改 `status: active`。
   - 太长就拆成多个草稿文件,每个都保留 `# import-key:` 行;不要改 import-key。
3. `node $S/migrate.mjs apply <dir>`:草稿与已有条目同名、或任何新增校验错误 → 整体回滚,草稿保留,按报错修后重跑。成功后注释行被去掉、条目落库、索引重建、决定写入 ledger。
4. 外部来源归档(先问用户):`node $S/migrate.mjs archive <dir>` 把全部已决的 Claude auto memory 目录改名为 `*.migrated-<日期>`(可恢复);仓内来源只列出,由 agent 在同一 diff 里删除。

`.agents/memory/.import/` 自带 `.gitignore`,草稿、manifest、ledger、旧工具备份都不入库;`memory.mjs` 跳过点开头目录。

## 4. 收尾
1. 接入检查:项目有 lint 入口(`package.json` scripts、`Taskfile.yml`、`Makefile`、`justfile`、CI)且尚未接入时,按项目风格加 `node .agents/skills/project-memory/scripts/memory.mjs check`;没有入口则跳过并在回复说明。
2. 验证:上述 check 输出 0 错误。
3. 回复:列出脚本报告的动作与“注意”行、导入/拒绝条数、未处理的旧名引用;不要预先登记空领域。

## 维护
- 模板 `template/` 由 ZKit `.agents/skills/zerx-memory` 通用化而来(`zerx-memory` → `project-memory`,去掉 Taskfile/arch-guard/`task new` 专属内容);ZKit 侧协议或工具改动后同步。读协议块正文在 `snippets/agents-section.md`。
- 自测 `node --test "$S"/*.test.mjs "$S/../template/.agents/skills/project-memory/scripts/memory.test.mjs"`。
