# Prepared transcripts

把一段写好的对话注入当前会话，成为真实历史。

## 做了什么

- **设置 › 预制上下文**：管理预设。一条预设是一组有序的 `{ 用户, 助手, 思考过程 }` 消息对；每对助手可带一段可选的思考过程（`thinking`），编辑、保存、导入导出和生成都支持。`thinking` 缺省、`null` 或只含空白按空串处理，旧预设完全兼容、不迁移；它只属于助手那一轮，保存和生成时都会去掉首尾空白，计入预设的 200 000 字总上限。
- **导入**两条通道：JSON（预设对象或 `[{user, assistant, thinking?}]` 数组）与纯文本（`用户:` / `我:` / `U:` / `assistant:` / `助手:` / `你:` / `AI:` 行前缀，未标注的行并入上一条）。JSON 的 `thinking` 可选；纯文本导入不新增标记语法，结果 `thinking` 为空。解析后先出预览，有歧义的行进「提示」，不做静默猜测。
- **会话工具条**：选一条预设 →「插入到本会话」，徽章显示 `注入中 i/N`，可取消；刷新页面后按 Host 侧任务状态恢复显示，不重发。
- **制作（生成预设）**：**设置 › 预制上下文 › 制作**。选目标模型（制作默认用 DeepSeek 官方账号路由 `deepseek-account`，优先模型 `deepseek-flash`；该路由不可用时回退到当前智能体默认模型；可以手动换目标）→ 勾选「我知道角色卡内容会发往 …」（不勾无法生成，换模型会自动取消勾选）→ 粘角色卡（酒馆 v2 JSON 或 markdown 卡）→ 填关系起点（可空）、目标（必填，写成后续一两轮能观察到的行为）、禁区（可空）、语气样本（一行一条，可空）→ 选 closed/open 与 short/standard/long → 生成。出结果后能看到每一对草稿、机检（error 红、warn 黄）和耗时；点「采纳并编辑」进编辑器，改完保存。机检有硬伤时采纳要二次确认，保存前还会再复核一次（纯函数，不再调模型），仍有硬伤需再点一次「强制保存」。
- **生成通道**（`POST …/generate`）：角色卡 + 关系起点/目标/禁区 → 模型产出一版 `{pairs, handoffUser}` 草稿（每对含 `user` / `assistant` / `thinking`）+ 机检结果。草稿不自动入库，需在设置页确认保存后才成为预设。生成走 DSH 已配置的 provider 与凭据（`ctx.llm.stream`），不写会话日志；未指定 provider/model 时同样默认 `deepseek-account / deepseek-flash`（不可用则回退当前默认模型），显式指定的目标优先。模板是可编辑的 `prompts/generate-v2.md`，版本号写进每条生成预设的 `generation.promptVersion`（当前为 2）。旧模板 `generate-v1.md` 原样保留，供旧预设的 `generation.promptVersion` 对账。输出上限按预算给（short 6000 / standard 11000 / long 16000），生成时关闭思考以把额度留给草稿；被 `max-tokens` 截断会直接说明原因。
- **生成器的思考过程**：prompt v2 要求每对写出 `thinking` —— 这一轮助手说出台词前的第一人称角色内心活动，要回应当前 user、和紧随其后的 assistant 自洽、不剧透后续、不出戏、不逐字照抄角色卡示例并受禁区约束。建议每题 30–200 字、1–3 句。机检对缺失/空白给 `thinking-missing`、超过约 400 字给 `thinking-too-long`，都是不阻断保存的警告，不套用台词的无括号/无旁白格式检查；`totalChars` 与预算仍只算 user + assistant，另有 `thinkingChars` / `thinkingPairs` 供界面显示。
- **代理工具 `ai_voice_preset`**：同一套操作的第二个调用方。`list` 列出预设；`insert {sessionId, presetId}` 插进指定会话（护栏与 UI 一致：会话必须在内存中且空闲、单会话单任务）；`status` 查进度；`cancel` 取消且保留已落盘内容。

## 注入是怎么发生的

每一对真跑一轮 agent：

1. `agent.followup()` 把 user 那半作为普通用户消息送进会话；
2. `llm/stream` 上命中本任务时，用合成的流回答，不调 provider：有 `thinking` 的轮次先发 `block-start(reasoning) / reasoning-delta / block-end(reasoning)`，再发 `block-start(text) / text-delta / block-end(text)`；没有 `thinking` 的轮次只发 text 块。最后都是 `finish{stop}`，不伪造 `replayState` 或 usage；
3. loop 自己提交 `assistant/message`，turn/step 编号由 loop 分配。

所以注入结果是真实历史：可向上翻、`fork` / `resume` 后一致、后续请求由 `deriveMessages()` 派生。有 `thinking` 的轮次落成同一条 assistant 消息里的真实 `reasoning` 块 + `text` 块，顺序为 reasoning 在前、text 在后；没有 `thinking` 的轮次仍然只有 `text` 块，和改造前一致。

护栏：只有「本会话 + 本任务处于等待态 + `options.messages` 末尾与期望前缀逐条一致」才拦截。对不上就停止任务并让这一轮失败，不会偷偷交给真模型；非导入轮一律 `next()`。

## 两个收尾模式

- `closed`（`handoffUser` 留空）：全部对都替换，停在最后一条助手发言。末条要留能接的话头。
- `open`（填了 `handoffUser`）：对注入完后，把这条作为真实用户消息发给真模型，由它自由接第一句。

## 已知限制

- **导入期间不要在这个会话里发自己的消息。** 前缀对不上会立刻停止任务（已落盘的保留，显示 `已完成 i/N`），不会误吞你的话。
- 预设只在**当前会话**注入；预设本身跨会话复用。
- 会话标题功能会在会话第一次有内容时自己发一次真实模型请求（`session/title-llm-request`），那不是导入轮，也不由本插件发起。
- 运行时上下文（`<system-reminder>`）会作为真实用户消息出现在历史里；匹配时会先过滤它。
- 预设存在 `$DSH_HOME/ai-voice-preset/presets.json`，写入是原子的并保留 `.bak`；文件损坏时只读、拒绝写入，不会覆盖原文件。
- 长预设会随会话变长被推远、被稀释，也可能被上下文压缩吃掉。建议 8–20 对、1.5k–4k 字，上限 200 000 字。
- 会话休眠（agent 不在内存）时不能插入：先在界面上打开该会话。
- `open` 模式的最后那一轮会真的调用 provider，会产生费用；其余导入轮不花 token。
- 生成通道的模型调用走 DSH 已配置的 provider/凭据，角色卡内容会发往该 provider；不做逐次二次确认。
- 生成通道首版为单段直出，没有「先出节拍表再展开」的两段式。
- **模型差异（不做代码分支）**：合成的 `reasoning` 块是会话历史与界面里的真实内容，但后续请求里它是否随历史发给模型由适配器决定。默认的 MiniMax / DeepSeek-Flash（pi-ai 的 `anthropic-messages`）会把 synthetic（无原生 replay 元数据）消息当 foreign 处理，pi-ai 的 `transformMessages` 只保留同 provider / API / model 的 thinking，所以合成思考在发请求前被静默丢弃，模型只拿到正文，正常回合不报错；它仍留在会话日志和界面里。原生 `deepseek-account` 路由（`dsh-llm-deepseek`）会把 `reasoning` 序列化为写回上游的 `thinking` 块（签名字段可缺省），因此合成思考随历史回传并占用 token。一条数据路径，带 thinking 的预设照常注入所有模型，不提供按模型开关或两套功能。
