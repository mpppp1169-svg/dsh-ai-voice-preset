# dsh-ai-voice-preset

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的「预制上下文」插件：把一份写好的多步对话当成真实历史注入当前会话；也可以给一张角色卡，让模型先生成一版草稿再交给你改。

> **0.3.0（v2 预设格式）**，在 DSH 0.3.0-rc.4 / desktop profile 上验证；Node ≥ 20。旧 0.1.0 / 0.2.1 预设读取时自动迁移。

## 它做什么

- **注入**：一条预设是一组有序的「用户 / 助手」消息对。现在每对的助手回复是一串有序步骤，每步可包含多段思考、正文、图片和结构化工具调用记录。插件把它们写进当前会话，成为真实历史；被替换的那些回合直接短路 `llm/stream`，**不调用 provider**（`open` 模式的最后一轮交棒除外）。
- **多段思考链**：同一条助手消息里可以有多段 `reasoning`，也可以与正文交错；思考与正文按预设顺序落盘。旧预设的单个 `thinking` 会迁成一段思考。
- **正文代码块**：`text` 块原样保留，Markdown 围栏由 DSH 客户端渲染为带语法高亮的代码块。插件设置页内只编辑原文，不做页内高亮预览。
- **结构化工具调用记录**：每次调用保存原始 `id`、`name`、`arguments` 和配对的文本/图片结果。注入时由宿主正常的工具管线回放，不执行原工具。
- **图片**：用户附件与工具结果支持宿主原生 `ImageAttachmentRef`。网络图片也可作为 Markdown 文本写在正文里；两者的区别与限制见下文。
- **制作**：设置页「预制上下文 › 制作」根据角色卡、关系起点、目标、禁区、语气样本生成带多段思考的 v3 草稿并做机检；采纳后可在结构化编辑器里继续修改。
- **代理工具** `ai_voice_preset`：`list` / `insert` / `status` / `cancel` / `selftest` / `agents` / `probe` / `capture` / `generate`。

## 安装与升级

推荐在 DSH 里装：**设置 → 插件 → 添加插件**，填仓库地址 `github:mpppp1169-svg/dsh-ai-voice-preset`。

也可以先克隆到本地，再用「添加插件」选本地目录：

```powershell
git clone https://github.com/mpppp1169-svg/dsh-ai-voice-preset "$env:DSH_HOME\plugins\dsh-ai-voice-preset"
```

插件在仓库根目录直接加载，无需构建。升级后重载插件并刷新页面。**从 0.1.0 / 0.2.1 升级到 0.3.0 会首次把预设库迁成 schema 2**：原文件字节保存在同目录 `presets.v1.json`，上一份好状态仍在 `.bak`；回退旧插件前请先用备份恢复。

## v2 预设格式

```json
{
  "schemaVersion": 2,
  "name": "示例",
  "pairs": [
    {
      "user": "用户这一轮说的话",
      "userImages": [],
      "steps": [
        {
          "blocks": [
            { "type": "reasoning", "text": "第一段思考。" },
            { "type": "reasoning", "text": "第二段思考。" },
            { "type": "text", "text": "正文，可含代码围栏。" }
          ]
        }
      ]
    }
  ],
  "handoffUser": null
}
```

- `steps` 对应宿主一条条真实的 `assistant/message`。除最后一步外，每步至少有一个 `tool-call`，否则宿主不会进入下一次模型调用；空步骤会被拒绝。
- `tool-call` 形如 `{ "type":"tool-call", "id", "name", "arguments", "result": { "content": [...], "isError": false, "meta": ... } }`。`arguments` 保留原始 JSON 字符串；`result.content` 可由 text 与 image 块组成，`meta` 是可选的展示元数据。
- 文本不 trim 首尾，围栏、缩进和换行原样保存。字数上限 2,000,000 码点，按 user、reasoning/text、工具名、arguments、结果文本计；对步骤、块、图片数量与 meta 大小另有边界。
- 完整示例见 [`examples/preset-sample.json`](examples/preset-sample.json)，用户向说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 工具调用记录怎么回放

宿主对装配后的 `tool-call` 没有「只记录不执行」模式。本插件不绕过 `tools.execute`，也不遮蔽真实工具，而是：

1. 导入前在目标 Agent 自己的 scope 注册插件自有工具 `ai_voice_preset_replay`，导入终局并安全结束后注销。
2. 合成流中每个预设工具记录变成对该回放工具的调用：分配新的宿主 `callId` 与一次性不透明 token，原始工具名与 `arguments` 放在 wire parameters 的 `tool` / `arguments` 字段里，不拿来调用真实工具。
3. 回放工具只接受本轮未使用 token，无外部副作用；返回记录的原结果内容与可选 meta。中间步骤不结束本轮，loop 会继续向下一个合成步骤要回复；最后一步以工具调用收尾时，只有该终局步的成功调用才 `concludeTurn()`，宿主把同批调用全部结算并落盘后结束本轮。

因此会话里会出现原生的 `tool/call`、`tool/result` 事件与通用工具行，但**卡片 wire 名是 `ai_voice_preset_replay`，不会变成原工具的专用卡片**；展开参数能看到原工具名与 arguments，结果区是记录的原结果。原生结果的 `isError` 表示回放工具执行成功与否：原记录为错误时只在预设和运行时值里保真，不伪装成原生错误样式。回放历史是否被某个第三方 provider 接受取决于该路由。

## 图片的三条路线

| 路线 | 能做什么 | 边界 |
|---|---|---|
| 正文里的围栏或 Markdown 图片链接 | 代码块由客户端高亮；`![说明](https://…)` 由客户端尝试显示 | 对模型而言都只是文本，不是图片输入；渲染器只接受绝对 http/https，直接写 `data:`/`blob:`/`file:`/`attachment:` 不显示。插件不抓取外链。 |
| 用户图片 `userImages`、工具结果里的 image 块 | 原生附件，随消息/工具结果落盘，界面显示缩略图/画廊 | 只存同一个 `$DSH_HOME` 附件库的引用，导出文件不内嵌字节；附件库被清理后引用会断。 |
| 助手正文的原生 `image` 块 | 能写入会话历史并保留 | **不能保证继续对话。** 在已测 `deepseek-account` 路由上，后续真实回合会在本地报 `UNSUPPORTED_CONTENT`，因为适配器只允许 user/tool 图片；第三方视觉适配器源码也拒绝 assistant 历史图片，纯文本路由则把图片投影成 omitted 占位。除非宿主适配器明确支持，否则不要把助手原生图片当作可续聊功能。 |

设置页上传图片时，浏览器把文件读成 data URL 交给插件 `POST /assets`，Host 校验 MIME/base64、25MB 上限后交 DSH `attachments.saveImage` 解码、归一化并落库，返回真实引用；`GET /asset?ref=…` 只读本地附件。注入前会用 `attachments.readImage` 预检预设引用的全部图片，预检失败就不开始。

## 设置页与导入导出

- 每对可编辑用户文本、用户图和多个步骤；每步能添加、删除、移动四类块。工具结果可编辑文本/图片块与记录的 `isError`，`meta` 保留原值但不提供复杂编辑。
- 列表摘要保留 `pairCount / charCount / thinkingCount / firstUserLine / firstAssistantLine` 等旧键，新增 `stepCount / reasoningCount / textBlockCount / toolCallCount / imageCount / userImageCount`。
- 单条与「导出全部」输出 schema 2 完整记录。导入接受 v2 单件/合集、旧 v1 导出与原始备份、裸数组、`{messages}` 和纯文本。纯文本与 messages 只产文本对，不自动造工具/图片。
- 发布包里旧的 `prompts/generate-v1.md`、`generate-v2.md` 原样保留供旧预设的 `generation.promptVersion` 对账；默认生成用 `prompts/generate-v3.md`。

## 数据与隐私

- 预设存在 `$DSH_HOME/ai-voice-preset/presets.json`，原子写 + `.bak`；v1 迁到 v2 时额外保留 `presets.v1.json`。损坏或含无法迁移条目的库会只读拒写，不覆盖原文件。
- **生成会把角色卡内容发给你选择的 provider**；面板显示实际目标模型并要求显式确认。未指定时优先 `deepseek-account / deepseek-flash`，不可用则回退当前默认模型。
- 插件不收集数据，也不上传预设；工具回放不调用真实工具。`generate` 的诊断证据只写本机 `$DSH_HOME/ai-voice-preset/verify/`。
- 预设包含对话原文、思考、工具参数/结果和附件引用，请像保护聊天记录一样保护 `presets.json` 与导出文件。

## 已知限制

- 预设会被长上下文推远或压缩稀释；建议从短而精的预设开始。同一条预设不要反复注进同一会话。
- 合成 `reasoning` 没有原 provider 的签名/replay 元数据。原生 DeepSeek 序列化会把每段转成无签名 `thinking`；pi-ai 的 anthropic-messages / openai-completions 会在发请求前丢弃这种合成思考，模型只收到正文，但日志与界面仍保留。多段无签名思考的上游接受度需按目标路由验证。
- 只有终局步骤的成功回放调用会 conclude；同批全部调用仍会结算。取消发生在已发出的合成轮内时，插件会把该轮排空到 `turn/end` 再停，不提前撤走正在使用的定义。
- 导入失败或取消不回滚已经提交的历史。`partial:true` 表示会话里有部分预设；重试请新建会话，插件不会自动回放。
- 极端情况下插件重载/进程退出无法清理已落盘前缀；若宿主不再发 `turn/end`，注册只能等插件卸载释放，任务会保留 `draining/replayHeld` 供诊断。
- 生成过程没有取消按钮，离开页面不中断服务端等待（240 秒超时）。机检文案仅中文。
- 附件引用绑定本机 `$DSH_HOME`，不随预设 JSON 跨机器迁移。

## 开发与测试

```powershell
npm test        # Node ≥ 22，8 个测试文件，123 条；全部为合成夹具，不访问真实会话或 provider
```

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：路由、canonical 任务/多步合成流、Agent-scoped replay 工具、结构尾段机检、图片预检与资产路由、工具、诊断 |
| `client.js` | Client 半：v2 结构化设置页、导入/导出/生成结果、会话工具条（React，无构建步骤） |
| `match.js` | v2 `expectedTail` 结构匹配、source-aware 运行时上下文过滤；兼容旧纯文本手造任务 |
| `parse.js` / `store.js` | v2 校验/计数/摘要/迁移/导入导出；v2 原子存储、v1 迁移与保护性备份 |
| `generate.js` + `prompts/generate-v3.md` | 草稿生成、canonical 解析、围栏感知机检、目标解析；v1/v2 模板保留 |
| `docs/DETAIL.md` | 完整用户向机制与边界说明 |
| `test/` | 纯函数、桩集成、真实 bundle 的 VM 静态交互测试 |

## 灵感来源

本插件是从 [xcm1145/dsh-ai-voice](https://github.com/xcm1145/dsh-ai-voice) 长出来的：那个插件用「以 AI 口吻发言」证明了可以在 `llm/stream` 上合成一轮回复、同时让 agent loop 把它记成正常的 `assistant/message`。本插件的注入机制沿用这个做法，再扩成整段对话，并加了自动生成通道。

- 原插件仓库：https://github.com/xcm1145/dsh-ai-voice
- 作者 B 站主页：https://space.bilibili.com/1789145286

谢谢作者把思路和实现都开源出来。

## License

MIT
