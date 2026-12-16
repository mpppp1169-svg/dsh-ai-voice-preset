# Changelog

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
