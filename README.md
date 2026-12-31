# DSH Codex System Prompt

在 DeepSeek Harness（DSH）里通过 New API 使用 GPT，长对话可以复用上游返回的加密压缩结果。Astra 还可以选择 [Persistent 持续工作模式](#persistent)。按模型加载自有指令的功能可以单独使用，并保留 DSH 的工具、协作与运行环境说明。

[下载主分支源码](https://github.com/Austrust/dsh-codex-system-prompt/archive/refs/heads/main.zip) · [中文实战文章](docs/long-context.md) · [长对话指南 PDF（v0.4.3）](https://github.com/Austrust/dsh-codex-system-prompt/releases/download/v0.4.3/DSH-New-API-GPT-v0.4.3.pdf) · [配置示例](cordis.patch.yml)

This community plugin adapts locally imported Codex instructions to DeepSeek Harness. It can also reuse encrypted Responses compaction checkpoints and route DSH tool reviews through a compatible New API gateway. Bring your own provider and templates. No account, credential, model snapshot or gateway is bundled.

## 安装

**v0.5.2** 声明兼容 DSH **0.3.0-rc.2、0.4.0-rc.1 和 0.4.0-rc.2**。测试使用 Node.js 24.22.3。请先核对版本，并确认 DSH 可以通过自己的提供商正常对话。插件无运行时 npm 依赖。已有同名开发版或 `codex-system-prompt` 插件时只启用一份。

```sh
git clone --branch main --depth 1 https://github.com/Austrust/dsh-codex-system-prompt.git
cd dsh-codex-system-prompt
npm test
```

也可下载[主分支源码 ZIP](https://github.com/Austrust/dsh-codex-system-prompt/archive/refs/heads/main.zip) 并解压。按下方需要完成配置，在 DSH 的「插件 → 添加插件」中选择包含 `package.json` 的本地目录。安装后保留目录。使用 DSH Web 时，目录和环境变量都应位于运行 DSH 的主机上。

- **只要云端压缩或 Persistent**，直接跳到[配置 New API](#gateway)，无需登录订阅插件或导入提示词。
- **只要提示词**，保持端点为空且不设置环境变量，按下一节导入模板。
- **两者都用**，按顺序完成下面两节。没有模板时沿用 DSH 原来的提示词。没有端点时不会注册网关适配。

### 1. 导入本地模板

升级插件或 Codex CLI 后，已启用的提示词快照会保留。要更新提示词，在仓库目录选择下面一种来源，确保命令行和 DSH 使用相同的 `DSH_HOME`，默认是 `~/.dsh`。如果两种来源都可用，优先选最近刷新的订阅目录。CLI 内置目录和在线目录的模型及模板可能不同，同名模型会以本次导入为准。

**使用 DSH 订阅目录**。本机的 Codex 订阅插件已获取模型目录时，先检查和预览。

```sh
node scripts/extract.mjs
node scripts/extract.mjs --preview gpt-6.3-astra
```

第一条命令只显示候选版本、模型变动和哈希。第二条命令在本机预览一个模型，请替换为实际可用的 ID。核对来源和内容后，用输出中的完整 `revision` 在本机启用这一版。

```sh
node scripts/extract.mjs --publish 'REPLACE_WITH_REVISION'
```

`--publish` 只写本机文件。也可以在上述各条命令中加 `--source /path/to/catalog.json`，输入需包含 `models` 或 `rawCatalog.models`，每项提供 `slug` 和 `model_messages.instructions_template`。仅导入你有权使用且信任的指令。校验值能发现意外变更，不能证明模板来源可信。

**使用 Codex CLI 内置目录**。从 v0.4.4 起，可通过管道直接读取 CLI 的 JSON，无需把目录导出到仓库。以下命令在 Codex CLI 0.180.0 验证过。先运行前两行，确认预览并将第一行输出的完整 `revision` 填入第三行后再执行。

```sh
codex debug models --bundled | node scripts/extract.mjs --source=-
codex debug models --bundled | node scripts/extract.mjs --source=- --preview gpt-6.3-astra
codex debug models --bundled | node scripts/extract.mjs --source=- --publish 'REPLACE_WITH_REVISION'
```

`changed` 比较的是模板原文。DSH 会过滤 Codex 专用的插件管理说明，因此原文更新后，实际提示词可能不变。若适配后仍引用 `plugin_management`，导入脚本会停止并提示核查对应模型，已启用的快照保持不变。

- 快照保存在 `$DSH_HOME/state/dsh-codex-system-prompt/models.json`。更新时保留目录中暂时缺失的旧模型。运行 `node scripts/extract.mjs --active` 查询当前和上一版哈希，用 `node scripts/extract.mjs --rollback 'REPLACE_WITH_PREVIOUS'` 恢复上一版。
- 已启用的快照会在后续装配时重新加载。状态摘要位于 `$DSH_HOME/cache/dsh-codex-system-prompt/status.json`。未知模型使用 DSH 原有提示词。
- 没有订阅目录时，可以在安装前修改 [插件配置](cordis.patch.yml)，设置 `templateSource: file`、`templateFile` 的绝对路径和 `model` 的精确 ID 单独使用自己的 Markdown 指令。

<a id="gateway"></a>

### 2. 配置 New API

在 DSH 中配置 ID 为 `newapi-codex` 的提供商，使用 `openai-responses` 协议和 SSE 流式响应。密钥由 DSH 管理。先核对[配置](cordis.patch.yml)中的模型 ID 和窗口大小，再把完整的 Responses 地址提供给 DSH 进程。以下域名仅为示例。

```sh
export DSH_CODEX_RESPONSES_URL='https://gateway.example.org/v1/responses'
```

在同一环境启动 DSH。以服务方式运行时，将变量配置在服务环境中，或在安装前填写 `cloudCompaction.endpoint`。后者优先于环境变量。地址须与实际发出的 POST 地址完全一致，不带凭据、查询参数或片段。网关必须支持透传 `context_management` 和加密压缩项。更改插件配置后重新加载插件。

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `providers` | `openai-codex`、`newapi-codex` | 匹配提示词的提供商 |
| `persistent` | `true` | 为 New API Astra 提供可选档位，保留原默认档位 |
| `mode` | `hybrid` | 保留 DSH 工具说明。`replace` 仅保留导入模板 |
| `cloudCompaction.models` | `gpt-6.3-astra`、`gpt-6.2-sol` | 可替换成网关实际支持的模型 ID，仅影响 New API 适配 |
| `cloudCompaction.contextWindows` | Astra 272000，Sol 256000 | 示例值，请改为实际网关窗口，单位为 token |
| `cloudCompaction.effectivePercent` | `95` | 按窗口的 95% 计算预算，扣除显式输出预留和安全余量 |
| `cloudCompaction.threshold` | 未设置 | 可选额外上限。窗口和上限均缺失时按 100000 处理 |
| `cloudCompaction.enabled` | `true` | 配置端点后对普通流式请求启用压缩。关闭此项仍保留审核与推理档位适配 |
| `reviewModel` | `session` | 仅在网关和令牌允许时改为 `official`，将 DSH 标记的 `auto-review` 请求交给 `codex-auto-review`，推理等级为 `low` |

普通请求对示例中的两款模型默认使用简洁回答、自动推理摘要、加密推理回放和自动并行工具调用，省略温度。Astra 未选档时使用 `medium`，Sol 使用 `low`。保留 `high` 等明确选择和已有的工具限制。对其他自定义模型不会强加这套默认值。协议层的 `none` 会按网关兼容规则处理。审核失败不会自动放行。

<a id="persistent"></a>

### 3. 选用 Astra 持续工作模式

在主会话依次选择 `newapi-codex` → `gpt-6.3-astra` → 推理档位 `Persistent`。切换回常规档位即可退出。持续推进和验证可能增加调用次数与费用。若要隐藏此选项，先把使用中的会话切回常规档位，再设 `persistent: false` 并重载插件。

- **看不到选项时**，确认 `persistent: true`、已配置 Responses 端点、`providers` 包含 `newapi-codex`、`cloudCompaction.models` 包含 `gpt-6.3-astra`，且模型本身提供推理档位。无需在 pi-ai 配置中添加 `persistent`。
- **网关要求**。请求使用 `reasoning.effort=disabled` 和 `reasoning.context=all_turns`。如果网关拒绝这些参数，切回常规档位。`cloudCompaction.enabled: false` 可单独关闭压缩，保留持续工作模式。
- **时间与权限**。公开版使用[独立编写的任务指引](persistent.js)，每步附上 UTC 时间。初始参考时限为本轮开始后 24 小时，每过 12 小时在下一步刷新。任务可以提前结束，插件不会定时唤醒会话。取消、权限、审核和调用上限仍由 DSH 控制。
- **生效范围**。只有匹配端点的主会话流式请求会附加指引。子代理、侧会话、标题、审核、摘要和时间线报告均不注入。普通与持续模式分别复用云端检查点，本地历史保持不变。

### 4. 确认是否生效

选择 `newapi-codex` 下已配置的模型。验证持续工作模式时，先选择 Astra 的 `Persistent` 档位，再发送一条消息。回复结束后，查看 `$DSH_HOME/cache/dsh-codex-system-prompt/` 下的本地诊断，核对 `updatedAt` 是否对应本次请求。默认 `DSH_HOME` 为 `~/.dsh`。

| 要确认什么 | 看哪里 |
| --- | --- |
| 提示词是否注入 | `status.json` 中 `decision` 为 `injected`。未导入时 `dsh-fallback` 正常 |
| 持续工作模式是否生效 | `status.json` 的 `newApi.persistent` 只表示适配已开启。启用压缩时，检查 `gateway.json` 的 `last.preset` 为 `persistent`、`last.effort` 为 `disabled`，`last.deadline` 为 UTC 时间。关闭压缩后该文件不再更新 |
| 请求是否附带压缩参数 | `gateway.json` 中核对 `updatedAt`、`last.model` 和 `last.threshold`。短对话也能检查 |
| 上游是否返回检查点 | `last.saved` 或 `totals.saved`。短对话通常为 `false` 或 `0` |
| 后续是否复用 | 在同一长会话继续提问，检查 `last.reused`、`last.original` 和 `last.sent` |
| 网关是否拒绝压缩 | 检查 `last.fallback` 或 `totals.fallback`。确认上游协议支持后再试 |
| 分段摘要是否完成 | 触发分段后查看 `summary.json` 的 `state`、`completed` 和 `remaining`。多会话共用，最终提交以 DSH 会话记录为准 |

`totals` 跨会话累计，插件重载后从下一次符合条件的请求重新计数。`gateway.json` 只记录符合压缩条件并收到结束事件的主请求。`writeStatus: false` 可停止更新诊断。没有新记录时先检查时间、模型、提供商和 URL。切勿公开原始请求或整个缓存目录。

## 数据边界和限制

- HTTP 改写限定在指定提供商、模型和精确 URL。插件临时包装进程的 `fetch`，使用 `AsyncLocalStorage` 区分请求。依赖 DSH 与 pi-ai 的请求形态，升级后建议复测。
- 配置端点后，时间线报告精简和摘要恢复在 HTTP 层之前按提供商与模型匹配。长报告可能略去早期内容。分段摘要最多调用 48 次，可能增加等待时间和费用。`enabled: false` 停止云端压缩和分段恢复，仍保留时间线与请求参数适配。要停用全部网关适配，清空端点并移除环境变量后重载。
- 成功完成的 SSE 响应可以在本地会话回放数据中留下加密检查点和后续输出。仅当前缀、凭据摘要、模型、工具和会话匹配时才复用。检查点最大 2 MiB，最长复用七天。本地完整会话仍然保留。
- 不要把密钥、模型目录、模板、会话、检查点或带凭据的地址提交到仓库。反馈问题时请只提供版本、脱敏错误码和最小复现步骤。

## 开发

```sh
npm test
npm pack --dry-run
```

测试使用合成对话与本机模拟响应，不消耗模型额度。此项目独立维护，与 OpenAI、DeepSeek 及第三方订阅插件无官方隶属关系。
