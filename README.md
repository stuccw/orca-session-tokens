# Session Tokens (Orca Plugin)

纯本地监控当前 Orca 工作区会话的实时 **TPS（tokens/s）**、**Token 用量拆解**、**上下文占用率** 以及 **工作区 / 全机今日总用量**。

## 功能

- **当前会话实时速率**：计算最近步骤 TPS 与整场会话平均 TPS。
- **Token 明细与上下文**：展示输入（未命中缓存）、输出（含思考）、缓存读取与命中率、缓存写入及上下文占用进度条。
- **今日总体用量**：按本地日期汇总当前聚焦工作区今日总用量与全机今日总用量，在状态栏双条目实时展示。
- **纯本地零联网**：所有计算均基于本机日志与 Orca 会话索引，不上传任何数据。

## 数据来源

- **Claude Code**：读取 `~/.claude/projects/**/*.jsonl`（按 `message.id` 去重，精确计算 `api-request` → `assistant` 步骤速率与输入/输出/缓存明细）。
- **DeepSeek Harness**：读取 `~/.dsh/storages/session_projcache/sessions/*.json`（读取 `tokenUsage`、`contextPressure` 与模型信息，结合 Orca 活跃状态追踪每步速率和今日增量）。
- **其他 Orca 追踪的 Agent**：通过 Orca `agent.listSessions` 补充会话总用量与运行状态。

## 安装

```powershell
orca plugin install stuccw/orca-session-tokens
```

## 本地开发与验证

```powershell
npx tsc -p .
orca plugin test .
orca plugin check .
orca plugin validate .
```
