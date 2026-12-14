---
description: "项目记忆禁止写入密钥/口令/token/私钥/含口令连接串"
scope: "tool:edit, tool:write"
globs:
  - ".agents/memory/*.md"
interruptMode: always
condition: "-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.|[a-z][a-z0-9+.-]*://[^\\s/:@<>]+:[^\\s/@<>*$]+@"
---

检测到记忆条目含疑似密钥/口令/token/私钥/含口令连接串。记忆入库且被所有 agent 读取,泄露不可撤回(git 历史)。

## 必须这样做
- 删除该值,改写**位置**(例:见 `.env` 的 `JWT_SECRET`)或使用占位符 `<password>`。
- 误报则改写措辞,避开上述密钥形态。

完整协议见 `skill://project-memory`。
