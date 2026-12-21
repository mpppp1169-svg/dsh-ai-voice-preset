# Changelog

## 0.3.0 · 2026-12-21

v2 预设格式：每轮从「一条正文 + 一条思考」升级为有序助手步骤与内容块，支持多段思考、结构化工具调用记录、图片和代码块，并自动迁移旧预设。

### 预设与存储

- 新增 canonical v2：`pairs[].{user,userImages,steps}`，每步 `blocks` 可为 `reasoning` / `text` / `image` / `tool-call`。工具结果内嵌为 `tool-call.result.{content,isError,meta?}`；`arguments` 保留原始 JSON 字符串；思考/正文原文不 trim，meta 做无损 JSON 边界校验。
- 字数统计改计全部可读载荷（user、思考/正文、工具名、arguments、结果文本），默认上限从 200,000 提到 2,000,000 码点，另限制步骤、块、图片数量与 meta。摘要保留旧键并新增 `stepCount / reasoningCount / textBlockCount / toolCallCount / imageCount / userImageCount`。
- `store.js` 信封升到 schema 2。读到合法 v1 库会原子迁移：原始字节保留为 `presets.v1.json`（已有不覆盖），`.bak` 轮换上一份文件；混有坏条目或迁移失败时整库拒读写且不改原文件。旧 v1 `{user,assistant,thinking}` 迁成单步：非空 thinking 为第一段 reasoning，assistant 为 text。
- 单条/整库导出为 schema 2 完整记录；旧导出、原始备份、裸数组、`{messages}` 与纯文本导入继续接受，后两者不自动造工具或图片。

### 多段思考与代码块

- 每步可含多段有序 reasoning/text；合成流按块分配连续递增 index，宿主装配为同一条真实 `assistant/message`，不同步骤仍是多条助手消息。可跨多个步骤与工具调用交替。
- 正文与思考原文进入流，不剥离代码围栏。DSH 客户端继续用 Markdown/Shiki 渲染围栏；设置页提供纯文本源码编辑，不做页内高亮。

### 结构化工具调用记录（宿主约束内回放）

- 导入前在目标 `agent.ctx.tools.register` 注册插件自有 wire 工具 `ai_voice_preset_replay`，只在目标 Agent scope 生效并在安全结束后注销；不遮蔽真实工具，不改宿主循环。
- 每段记录派发时分配新宿主 callId 与一次性 token，wire args 为 `{key,tool:原name,arguments:原arguments}`。回放工具体只认本轮未消费 token，无外部副作用，不触达真实工具或 provider。
- 中间步骤成功不 conclude，loop 正常请求下一次合成；最后一步若以工具调用收尾，终局步成功调用才 `concludeTurn()`。真实宿主探针覆盖同消息多调用批、终局全量结算、非终局后自动续步。
- 原生 `tool/call`、`tool/result` 与通用工具行由宿主正常管线写入；原结果文本/图片/meta 原样 render，原生 wire 名固定为回放工具，不冒充原工具专用卡。原始记录的 `isError:true` 只在预设/运行时值保真，原生成功结果仍是回放成功态。

### 图片

- 预设支持 `userImages`、助手 `image` 块、工具结果 image 块，统一用宿主 `ImageAttachmentRef` 校验/保存，不把二进制写进 JSON。
- 注入前用 `attachments.readImage` 预检全部引用，失败不启动。新增 `POST /assets`（严格 base64/data URL、png/jpeg/webp/gif、解码 ≤25MB，经 `attachments.saveImage` 落库返回真实 ref）与 `GET /asset?ref=…`（只读本地附件）。
- 设置页可上传/删除用户图与结果图，缩略图从本地附件路由显示。正文 Markdown `https` 图片仍只是文本，不抓取外链。
- **兼容边界**：助手角色原生图片能写入历史，但在已测真实路由继续发模型会报 `UNSUPPORTED_CONTENT`（原生适配器只允许 user/tool 图）。纯文本路由投影为 omitted 占位。不要把它当成可续聊的通用多模态能力。

### 注入护栏、界面与诊断

- 任务改用 `expectedTail` 对 user、每步 assistant、成对 tool 结果做结构核对；运行时提醒优先按 role/source.kind 过滤，普通 assistant/tool 文本不再因为长得像提醒被误删。
- 取消发生在已发出的合成轮内时保持注册排空到 `turn/end`，不再启动后续对。新增 `partial / replayHeld / draining`；失败/取消不回滚已提交前缀，重试需新建会话。
- `inject` 增加 `attachments`；`/assets`、`/asset` 为新增本地路由。构建戳与包版本更新为 0.3.0。
- 设置页重构为 v2 结构化编辑器：配对、多步骤、四类块、工具参数/结果/meta 保留、图片上传预览、canonical 保存与字数；导入预览、批量、导出、生成结果与工具条进度全部适配。
- 更新 `docs/DETAIL.md` 与 `README.md`，说明 v2 形状、迁移、回放与图片硬边界。

### 生成通道

- 提示词版本 3，新增 `prompts/generate-v3.md`：模型输出 `{pairs,handoffUser}`，每对 `{user,steps:[{blocks}]}`，可多段 reasoning 与 text 交替；生成响应只接受生成用的 reasoning/text，不伪造工具/图片。v1/v2 模板保留。
- `parseDraft / readCheckRequest / checkDraft / presetFromDraft` 接受 canonical v2 并兼容旧 v1 响应；`/generate/check` 对完整 canonical（含工具/图片/meta）原样透传。机检缺思考/单段过长仅警告，台词格式只检查围栏外正文，reasoning 与工具记录不误报。预算上限沿用 short 6000 / standard 11000 / long 16000。

### 测试

- 插件测试从 60 增至 **123 条**，新增 v2 校验/迁移/保护性备份、注入事件序列/多调用 conclude/取消排空/token 边界、source-aware 匹配、真实 client bundle VM 交互测试；全部使用合成夹具。旧的过时预算常量断言一并校正。

## 0.2.1 · 2026-12-16

每对助手消息可以额外预制思考过程，旧预设无需迁移。

- **预制思考过程**：预设的每一对支持可选的 `thinking`（缺省、`null` 或空白按空串处理）。非空时注入的合成流先发 `reasoning-delta` 块、再发 `text` 块，落成同一条 assistant 消息里的真实 `reasoning` + `text` 内容；空串时保持旧的纯文本注入。`thinking` 计入预设 200 000 字总上限，`summarize()` 增加 `thinkingCount` 并把它计入 `charCount`。
- **编辑与导入导出**：设置页每对多一个可选的思考过程输入框；保存会保留 `thinking`；JSON 导入导出与预览保真；纯文本导入不写 `thinking`。旧预设打开后直接兼容。
- **生成器 v2**：新增 `prompts/generate-v2.md`，要求每对产出 `{ user, assistant, thinking }`，思考是助手说出台词前的第一人称角色内心活动；保留 `generate-v1.md` 供旧预设对账。`PROMPT_VERSION` 升到 2，`parseDraft` 接受 `thinking`，`readCheckRequest` / `checkDraft` 保留它。机检新增 `thinking-missing` / `thinking-too-long` 两条不阻断保存的警告，禁区词与照抄示例检测覆盖 `thinking`，台词预算仍只算 `user + assistant`，另返回 `thinkingChars` / `thinkingPairs`。默认输出上限升至 short 6000 / standard 11000 / long 16000。
- **生成默认目标**：未显式指定 provider/model 时优先 `deepseek-account / deepseek-flash`，不可用则回退到当前默认模型；普通聊天的默认模型不受影响。
- **诊断**：`ai_voice_preset` 的 `selftest` 支持 `provider` / `model` 指定临时测试会话的路由，返回 `build` 与每条消息的 `contentTypes` / `blocks`，便于确认 reasoning 是否落盘；`status` 返回 `build`。
- **界面**：会话输入框左侧的入口收成 32px 圆形图标并带 `aria-label`；生成结果直接显示每对的 `thinking` 和思考字数。
- **模型差异**：不按模型分功能。合成的 `reasoning` 是会话历史里的真实内容；原生 `deepseek-account` 路由会把它作为 `thinking` 回传，默认 MiniMax / `DeepSeek-Flash`（pi-ai）路由会在适配层静默丢弃思考、只发正文且不报错。详见 `docs/DETAIL.md`。
- **测试**：补上 `thinking` 的校验、生成解析/机检、注入流顺序与前缀匹配覆盖，更新预算上限断言。

## 0.1.0 · 2026-11-27

首个公开版本。

- 注入：把准备好的 `{用户, 助手}` 对话对当真实历史写进当前会话；被替换的那些回合不调用 provider。
- 制作：设置页「制作」面板，角色卡 + 关系起点/目标/禁区 → 草稿 + 机检 → 预览 → 采纳进编辑器保存。
- 两种模式：`closed`（演完即停，零模型调用）与 `open`（多一条交棒消息，交给真模型接话）。
- 机检：对数/字数预算、closed 末句不许问句或告别、open 必须有交棒句、禁区词、照抄示例检测。
- 代理工具 `ai_voice_preset`：`list` / `insert` / `status` / `cancel` / `selftest` / `agents` / `probe` / `capture` / `generate`。
- 修复：注入的 user 消息补上 `role: 'user'`，注入过的会话之后可以继续正常对话（早期版本会让会话里所有真实回合失败）。
- 修复：生成通道按预算给输出上限（short 4000 / standard 8000 / long 12000）并关闭思考，避免 `max-tokens` 截断。
- 灵感来源：[xcm1145/dsh-ai-voice](https://github.com/xcm1145/dsh-ai-voice) 及其作者（B 站 https://space.bilibili.com/1789145286），本插件的 `llm/stream` 合成流做法来自它。
