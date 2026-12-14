# oh-my-rules

可复用的 Agent 技能（[Agent Skills](https://agentskills.io)），以及一个把它们装进各家 Coding Agent 的终端工具。

## 安装技能

从 [Releases](https://github.com/zerx-lab/oh-my-rules/releases) 下载对应平台的压缩包，解压后运行其中的 `oh-my-rules`。工具每次启动和按 `F5` 时都会从本仓库 `main` 分支拉取最新的 `skills/`，所以技能更新不必等新版本发布。离线时使用上次下载的缓存。

- 每个技能只在 `~/.agents/skills/<技能>` 保存一份真实副本。
- 能直接读取 `~/.agents/skills` 的 Agent 不需要额外操作；其他 Agent 在自己的技能目录里放一个指向这份副本的链接（Windows 上是目录联接 junction，不需要管理员权限）。
- 按 `F3` 勾选目标 Agent，关闭面板后记住勾选，下次启动沿用；首次启动勾选本机已检测到的 Agent。

| 方式 | Agent | 链接位置 |
| --- | --- | --- |
| 直接读取 `~/.agents/skills` | Codex、omp、Pi、OpenCode、Gemini CLI、Cursor、GitHub Copilot、Amp、Cline、Kilo Code、Droid、Kimi Code CLI、Goose、Warp、Zed | — |
| 链接 | Claude Code | `$CLAUDE_CONFIG_DIR/skills/`，默认 `~/.claude/skills/` |
| 链接 | Antigravity | `~/.gemini/config/skills/` |
| 链接 | Windsurf | `~/.codeium/windsurf/skills/` |
| 链接 | Roo Code、Kiro CLI、Qwen Code、Trae、Trae CN、Qoder、CodeBuddy、Lingma、iFlow CLI、Augment、OpenHands、Continue、Junie、OpenClaw | `~/.<agent>/skills/`，如 `~/.roo/skills/`、`~/.trae-cn/skills/` |
| 链接 | Crush | `~/.config/crush/skills/` |
| 链接 | Devin for Terminal | `$XDG_CONFIG_HOME/devin/skills/`，默认 `~/.config/devin/skills/` |
| 链接 | Mistral Vibe、Hermes Agent、Grok Build | `$VIBE_HOME`、`$HERMES_HOME`、`$GROK_HOME` 下的 `skills/`，默认 `~/.vibe`、`~/.hermes`、`~/.grok` |

目录和检测规则取自 [vercel-labs/skills](https://github.com/vercel-labs/skills/blob/main/docs/agents.md)，omp 取自其文档。

### 按键

`F2` 搜索，`F3` Agent 面板（`Space` 勾选，`Esc` 关闭），`F5` 同步并刷新，`F6` 安装，`F7` 更新，`F8` 卸载，`Tab` 切换区域，方向键选择，`Ctrl+C` 退出。

- **安装**：写入共享副本，并在勾选的 Agent 目录中建立链接。
- **更新**：重写共享副本，链接随之生效；旧版本留下的整份副本会换成链接。
- **旧版副本**：omp、OpenCode、Gemini CLI、Cursor、GitHub Copilot、Amp、Kilo Code、Droid、Goose 也读取自己的技能目录（如 `~/.omp/agent/skills`），旧版本曾装在那里。详情中这些副本标为"将删除"，安装、更新或卸载时一并删除，避免 Agent 加载两份；有本地改动或不是本工具装的同名目录保持原样。
- **卸载**：删除共享副本以及所有 Agent 目录中指向它的链接，执行前确认。

工具只管理自己写入的副本和链接。同名的其他目录、有本地改动的副本会被跳过并标为“未托管”或“已修改”。某个目录失败时其余目录照常执行，结果栏列出失败的 Agent。安装只复制文件，不执行技能脚本，也不写入任何项目。

## 技能

| 技能 | 用途 |
| --- | --- |
| [`init-memory`](skills/init-memory/SKILL.md) | 为项目装上跨 Agent 共享的项目记忆系统（`.agents/memory`），并迁移已有记忆 |

新增技能：在 `skills/<名称>/` 下放 `SKILL.md`，其 `name` 与目录名一致，`description` 不能为空。合入 `main` 后，用户刷新即可看到。

## 开发

工具用 [NSH](https://nsh.dev) 以 Rust 编写。开发构建读取本仓库的 `skills/`；设置 `OH_MY_RULES_SKILLS=github` 改读 GitHub，或设为任意目录读取该目录。

```sh
nsh run --target tui           # 在终端运行
nsh check                      # cargo check 与 App.test.tsx 类型检查
nsh test                       # cargo test 与 App.test.tsx（无界面）
cargo test -- --ignored        # 访问 GitHub 的同步测试
nsh package --target tui       # 打包当前平台的终端版本
```

推送 `v*` 标签后，[release](.github/workflows/release.yml) 工作流为 macOS（arm64）、Linux（x86_64、arm64）和 Windows（x86_64）打包并发布。

## 许可

[MIT](LICENSE)
