# Changelog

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
