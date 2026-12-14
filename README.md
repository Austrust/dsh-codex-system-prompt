# DSH Codex System Prompt

DeepSeek Harness 的社区插件。它按模型 ID 加载**你自己在本机导入**的 Codex 指令，根据当前可用工具调整说明，并保留 DSH 的工具、协作与运行环境提示。使用 New API 的用户还可以开启 Responses 云端压缩和工具自动审核路由。

This community plugin adapts locally imported Codex instructions to DeepSeek Harness. It can also reuse encrypted Responses compaction checkpoints and route DSH tool reviews through a compatible New API gateway. Bring your own provider and templates. No account, credential, model snapshot or gateway is bundled.

## 安装

需要 Node.js 22 或更新版本。开发环境使用 DSH Web 0.2.2-rc.5 和 Node.js 24。插件无运行时 npm 依赖，不能代替提供商登录或模型配置。

```sh
git clone https://github.com/Austrust/dsh-codex-system-prompt.git
cd dsh-codex-system-prompt
npm test
```

在 DSH 的「插件 → 添加插件」中选择克隆后的本地目录。已有同名开发版或相同 `codex-system-prompt` 行 ID 时，请只启用一份。未导入模板时继续使用 DSH 原有提示词。

### 1. 导入本地模板

如果本机已经通过 Codex 订阅插件获取了模型目录，在仓库目录运行以下命令。请确保命令行和 DSH 使用相同的 `DSH_HOME`，默认是 `~/.dsh`。

```sh
node scripts/extract.mjs
node scripts/extract.mjs --preview gpt-6.3-astra
```

第一条命令只显示候选版本、模型变动和哈希。第二条命令在本机预览一个模型，请替换为实际可用的 ID。核对来源和内容后，用输出中的完整 `revision` 在本机启用这一版。

```sh
node scripts/extract.mjs --publish 'REPLACE_WITH_REVISION'
```

`--publish` 只写本机文件。也可以在上述各条命令中加 `--source /path/to/catalog.json`，输入需包含 `models` 或 `rawCatalog.models`，每项提供 `slug` 和 `model_messages.instructions_template`。仅导入你有权使用且信任的指令。校验值能发现意外变更，不能证明模板来源可信。

- 快照保存在 `$DSH_HOME/state/dsh-codex-system-prompt/models.json`。更新时保留目录中暂时缺失的旧模型。运行 `node scripts/extract.mjs --active` 查询当前和上一版哈希，用 `node scripts/extract.mjs --rollback 'REPLACE_WITH_PREVIOUS'` 恢复上一版。
- 已启用的快照会在后续装配时重新加载。状态摘要位于 `$DSH_HOME/cache/dsh-codex-system-prompt/status.json`。未知模型使用 DSH 原有提示词。
- 没有订阅目录时，可以在安装前修改 [插件配置](cordis.patch.yml)，设置 `templateSource: file`、`templateFile` 的绝对路径和 `model` 的精确 ID 单独使用自己的 Markdown 指令。

### 2. 可选的 New API 适配

在 DSH 中自行添加名为 `newapi-codex` 的提供商，使用 `openai-responses` 协议。密钥由 DSH 管理。启动 DSH 前设置完整接口地址，或在安装前填写插件配置的 `cloudCompaction.endpoint`。示例域名需要替换。

```sh
export DSH_CODEX_RESPONSES_URL='https://gateway.example.org/v1/responses'
```

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `providers` | `openai-codex`、`newapi-codex` | 匹配提示词的提供商 |
| `mode` | `hybrid` | 保留 DSH 工具说明。`replace` 仅保留导入模板 |
| `cloudCompaction.models` | `gpt-6.3-astra`、`gpt-6.2-sol` | 可替换成网关实际支持的模型 ID，仅影响 New API 适配 |
| `cloudCompaction.threshold` | `100000` | 请求压缩的 token 阈值。可用 `contextWindows` 映射为各模型补充窗口上限 |
| `cloudCompaction.enabled` | `true` | 配置端点后对普通流式请求启用压缩。关闭此项仍保留审核与推理档位适配 |
| `reviewModel` | `session` | 仅在网关和令牌允许时改为 `official`，将 DSH 标记的 `auto-review` 请求交给 `codex-auto-review`，推理等级为 `low` |

省略端点和环境变量即可完全停用网络适配。它只匹配 `newapi-codex`、指定模型和精确 URL。`none` 推理等级会转换成 `low`，普通请求的 `medium` 等显式档位保持不变。审核失败不会自动放行。上游功能可用性与费用取决于服务商和账号。

## 数据边界和限制

- 网络适配在目标请求期间临时包装进程的 `fetch`，使用 `AsyncLocalStorage` 区分请求。其他请求原样转发。依赖 DSH 与 pi-ai 的请求形态，升级后建议复测。
- 成功完成的 SSE 响应可以在本地会话回放数据中留下加密检查点和后续输出。仅当前缀、凭据摘要、模型、工具和会话匹配时才复用。检查点最大 2 MiB，最长复用七天。本地完整会话仍然保留。
- 不要把密钥、模型目录、模板、会话、检查点或带凭据的地址提交到仓库。反馈问题时请只提供版本、脱敏错误码和最小复现步骤。

## 开发

```sh
npm test
npm pack --dry-run
```

测试使用合成对话与本机模拟响应，不消耗模型额度。此项目独立维护，与 OpenAI、DeepSeek 及第三方订阅插件无官方隶属关系。
