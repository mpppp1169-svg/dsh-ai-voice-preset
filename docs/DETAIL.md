# Prepared transcripts · v2

把一段写好的多步对话注入当前会话，成为真实历史。0.3.0 起每轮不再只有一条正文和一条思考，而是有序的助手步骤与内容块；旧版预设自动迁移。

## 数据形状

- 预设 `schemaVersion: 2`。每对是 `{ user, userImages, steps }`。
- `user` 是用户原文；`userImages` 是宿主附件引用数组，按顺序排在用户文本之前。
- `steps` 至少一步，每步 `{ blocks }`，对应宿主的一次模型调用、一条真实的 `assistant/message`。除最后一步外每步必须有至少一个工具调用，否则宿主不会继续下一步。空步骤拒绝。
- 块只许四种：`reasoning {text}`、`text {text}`、`image {attachment}`、`tool-call {id,name,arguments,result}`。`arguments` 是原始 JSON 字符串，原样保存不重写。`result = {content,isError,meta?}`，`content` 是该次原生工具结果的 text/image 块。
- 文本与思考块只要求非空，v2 原样保存，不 trim 首尾；旧 v1 迁入时沿用旧 trim。代码围栏、缩进、Markdown 原样保真。
- 字数按 user、reasoning/text、工具名、arguments、结果文本的码点合计，上限 2,000,000。另限制步骤、块、图片数量和 meta 深度/节点/字节，超限拒绝不截断。
- 图片只存宿主 `ImageAttachmentRef`（attachmentId、mediaType、bytes、width、height、name? 等），不把二进制塞进预设。

## 旧预设与存储

- `store.js` 的磁盘信封版本为 2。读到合法 v1 文件会在单写者内迁移为 canonical v2：原文件字节尽量保留为同目录 `presets.v1.json`（已存在不覆盖，以后不再改），`.bak` 轮换旧状态，再原子替换主文件。
- 混有任何坏条目或迁移失败时整库标损坏并拒绝读写，不改写原文件。版本高于 2 仍拒读。`.bak` 可回退，`presets.v1.json` 是迁移前原始兜底。
- 旧 `{user,assistant,thinking}` → 单步：非空 thinking 是第一段 reasoning，assistant 是 text。旧导出文件、裸数组、`{messages}` 与纯文本导入仍接受；纯文本与 messages 不自动造工具或图片。

## 设置页 › 预制上下文

- 每对可编辑用户文本、用户图片、多个助手步骤；每步可增删、上下移动或编辑四类块。工具调用可编辑原始 id、名称、arguments、记录的 isError 和结果的 text/image 块；结果 `meta` 保留原值不提供复杂编辑。保存前本地校验，失败显示原因且不丢草稿。
- 图片上传经插件 `POST /assets`：文件在浏览器读成 data URL，Host 严检 MIME/base64/25MB 上限后交宿主 `attachments.saveImage` 解码、归一化、落库，返回真实引用。预览经 `GET /asset?ref=…` 从宿主只读读取，不代理远程 URL，不需要把虚拟路径交给浏览器。
- 列表摘要保留旧键，并新增 stepCount / reasoningCount / textBlockCount / toolCallCount / imageCount / userImageCount。会话工具条仍只选预设并插入。
- 导出单条或整库为 schemaVersion 2，含完整 canonical pairs（思考、工具记录、图片引用、meta、generation）；导入预览/批量/旧文件兼容。导出只带附件引用，不内嵌图片字节。

## 注入与多段思考

- 每对的 user 及用户图通过 `agent.followup` 成为正常用户消息。每个助手步骤由插件在 `llm/stream` 合成一条助手消息，不再调用 provider 生成被替换的部分。
- 合成流按步骤给块分配从 0 连续递增的索引：reasoning/text 走 start→delta→end；image 无增量，以完整 block-end 交付；tool-call 走 start→tool-call-delta→end。宿主 BlockAssembler 不合并同类 reasoning，一个步骤可有任意有序的 reasoning/text/image 段，也可跨多个步骤；每步只落一条 assistant/message。
- 任务维护 expectedTail（user、已发/当前预测的 assistant 步及原生工具结果）。每次接管前结构核对 role、reasoning/text、图片引用、wire 工具调用 id/名称/参数和结果配对；不匹配且含本轮 user 文本即失败关闭，不让真模型接手。旁路/标题请求不含本任务尾段则 `next()`。
- 最终历史保留全部块。原生 DeepSeek 序列化把每个 reasoning 各自发成 `{type:"thinking"}`，合成块不带签名；pi-ai 的 anthropic-messages/openai-completions 等仍把无原生 replayState 的合成 reasoning 丢在发请求前——这是既有跨适配器边界，界面与会话日志仍保留。多段无签名 thinking 的上游接受度未作为普遍保证。

## 结构化工具调用记录：插件自有回放工具

- 宿主没有 record-only 语义：装配后的 tool-call 必进 `tools.execute`，`finish{stop}` 也拦不住。插件不绕过它，也不遮蔽真实工具；只在导入前向目标 `agent.ctx.tools.register` 注册自有 wire 工具 `ai_voice_preset_replay`，它只进该 Agent scope，导入终局且当前轮安全结束后 disposer 注销。
- 预设保留原记录 `id/name/arguments/result`。派发时每个调用换新宿主 callId 与一次性不透明 token，wire name 固定为回放工具，arguments 为 `{key,token,tool:原name,arguments:原arguments}`。工具体只认本轮未消费 token，无外部副作用、不调用真实工具或 provider；未知/重复/过期 token 抛错且不 conclude。
- 中间步骤回放成功不 conclude，让 loop 正常进入下一步合成；最后一步若以工具调用收尾，只有该终局步的成功调用才调用 `exec.concludeTurn()`，批内全部结算、原生事件提交后本轮结束。最后一步为普通正文/图片则自然结束。
- 原生 `tool/call` 与配对 `tool/result`、通用工具卡都会出现。卡片 wire 名是 `ai_voice_preset_replay`（不是原工具名），展开参数可见原工具名/arguments，结果内容为记录的原 result.content，可选 meta 经 presentationMeta 透传。原生结果的 `isError` 描述回放工具这次是否成功；原始记录的错误标志保真在预设与运行时值里，不伪装成原生失败，也不用故意失败破坏 conclude。
- 已知边界：回放记录在后续真实请求里表现为对插件回放工具的调用及其结果；provider 是否接受这类合成历史由所用路由决定。跨原生 DeepSeek 的严格序列化，回放结果与调用保持成对有序；pi-ai 会按自身规则转换工具历史。

## 图片与代码块：三条路线

1. **代码围栏**留在 text 块内，原样进宿主 Markdown。客户端用 GFM + Shiki 渲染代码块、语法高亮、复制；插件设置页只提供纯文本源码编辑，不做页内高亮预览。
2. **Markdown 远程图** `![alt](https://…)` 仍是 text 块里的普通文本。宿主渲染器只接受绝对 http/https；模型侧只看见这串文本。不要用 data: 或本地 file: 直写正文冒充附件；插件不抓取外链图片。
3. **原生本地图**用 userImages、assistant image 块或工具 result 的 image 块。注入前对每个引用调宿主 `attachments.readImage`，取回字节数须与引用一致，否则不注册、不 followup。助手图片块在界面是独立附件画廊，不是 Markdown 段落里的行内像素。

原生图片与模型的边界必须看清：纯文本模型路由会把所有角色历史里的 image 块投影成 `[image omitted because this model accepts text only; …]` 占位，会话与界面仍保留图片；声明视觉输入的已装路由只原生支持 user/tool 角色图片，遇到 assistant 历史里的非 offloaded 图片会在本地报 `UNSUPPORTED_CONTENT`，后续携带它的真实请求会反复失败。真实会话的材料里图片全在 user/tool 角色时不受这条影响。预设只引用同一 `DSH_HOME` 的附件库；清空附件会让引用断图，导出文件本身不含图片字节。

## 生成通道（制作）

- 提示词版本 3，新模板 `prompts/generate-v3.md`；v1/v2 保留供旧 `generation.promptVersion` 对账。
- 生成请求仍走已配置的 provider/凭据、显式确认后发送角色卡；输出 `{pairs,handoffUser}`，每对 `{user,steps:[{blocks}]}`，可多段 reasoning 与 text 交替。生成响应只接受 reasoning/text 块与空 userImages，不替用户伪造工具或图片。
- `/generate/check` 与编辑器机检接受完整 canonical（包括工具记录、图片、meta）并原样透传；缺 reasoning 或单段超过约 400 字只是警告。台词格式只检查 user 与正文围栏外内容，围栏内代码、reasoning 与工具记录不误报。禁区与抄样仍覆盖叙述和 reasoning。正文预算沿用 user+text，reasoning 另计。

## 任务护栏、取消与部分历史

- 同一会话单任务；目标 Agent 必须 live/idle。所有被替换的轮不触达 provider；开放模式交棒那条 user 才真调模型，交棒前撤掉回放工具。`selftest` 的一次性会话结束后另发真实短句验后续可用。
- 取消若发生在已发出的合成轮内，不提前撤走正在被 ToolStep 引用的回放定义：保留注册把当前轮排空到自然 turn/end，只停止后续对。失败关闭时当前轮已结算的工具事件保持成对。
- 无法回滚已经提交的历史。失败/取消后 `partial:true` 表示会话留有部分预设前缀，`done` 只计完整完成的配对；重试必须新建会话，不自动重放。插件重载/进程退出不能清理此前落盘的表面事件；极端情况下宿主永不发 turn/end 时注册只能等插件卸载强制释放，任务会保持 draining/replayHeld 供诊断，不假装 done。

## 诊断与测试

- `ai_voice_preset`：list/insert/status/cancel 保持；selftest 可在 throwaway 会话跑指定预设或内置两对，再发一条真实「收到」验后续；agents/probe/capture/generate 保留。status 新增 partial/replayHeld/draining。
- 自动化：`node --test test/*.test.mjs` 与 `tools/pack-session.test.mjs`；真实宿主契约由带多步/多调用/终局 conclude/续步的合成富夹具实机验收，真实源预设逐事件对账报告只放计数与哈希，不回显敏感正文。
