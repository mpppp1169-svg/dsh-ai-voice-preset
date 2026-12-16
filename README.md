# dsh-ai-voice-preset

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的「预制上下文」插件：把一份写好的对话当成真实历史注入当前会话；也可以给一张角色卡，让模型先生成一版草稿再交给你改。

> 面向 DSH desktop profile；0.2.1 在 DSH 0.3.0-rc.3 上使用；Node ≥ 20。

## 它做什么

- **注入**：一条预设是一组有序的「用户 / 助手」消息对，每对的助手可带一段可选的思考过程（`thinking`）。插件把它们写进当前会话，成为真实历史；被替换的那些回合直接短路 `llm/stream`，**不调用 provider**（`open` 模式的最后一轮除外）。之后你自己说的话，模型看到的是完整上下文。
- **可预制的思考过程（0.2.1）**：`thinking` 非空时，这一轮的合成流先发 `reasoning` 块、再发 `text` 块，落成同一条 assistant 消息里的真实内容；留空则和旧版一样只有正文。编辑、保存、JSON 导入导出和生成器都支持这段思考。
- **两种模式**：`closed` 演完就停；`open` 额外带一条「交棒」用户消息，注入完由真模型接着演。
- **制作**：设置页「预制上下文 › 制作」里填角色卡（酒馆 v2 JSON 或 markdown 卡）、关系起点、目标、禁区、语气样本，选预算与模式，生成一版每对含 `user` / `assistant` / `thinking` 的草稿并做机检；不满意就改，满意就采纳保存。未指定目标时优先用 `deepseek-account / deepseek-flash`（不可用就回退当前默认模型）。
- **代理工具** `ai_voice_preset`：同一套能力给 agent 用（列预设 / 插入 / 查进度 / 取消 / 自检 / 生成 / 诊断）。

## 安装

推荐在 DSH 里装：**设置 → 插件 → 添加插件**，填仓库地址 `github:mpppp1169-svg/dsh-ai-voice-preset`。

也可以先克隆到本地，再用「添加插件」选本地目录：

```powershell
git clone https://github.com/mpppp1169-svg/dsh-ai-voice-preset "$env:DSH_HOME\plugins\dsh-ai-voice-preset"
```

插件会以本地目录形式安装（profile 的 `node_modules` 里是一个指向它的链接）。装完在 DSH 设置里能看到「预制上下文」一页；会话输入框左侧多出「预制上下文」按钮。改代码后需要重载一次插件才生效，改 `client.js` 还要刷新页面。

## 用法

**插入**：会话工具条 →「预制上下文」→ 选一条 → 插入。徽章显示 `注入中 i/N`，可取消；已落盘的保留。

**制作**：设置 → 预制上下文 → 制作 → 选目标模型 → 勾选「我知道角色卡内容会发往 …」→ 粘角色卡 → 填目标（必填）→ 生成 → 看草稿与机检 → 采纳并编辑 → 保存。

**导入 / 导出**：设置页支持 JSON（预设对象或 `[{user, assistant, thinking?}]`，`thinking` 可选）与纯文本（`用户:` / `助手:` 这类行前缀，歧义行会提示而不是瞎猜；纯文本导入不写 `thinking`）。旧预设不用迁移：缺 `thinking` 按空串处理，保存结果不变。

**模型差异**：带 `thinking` 的预设照常注入所有模型，不按模型分功能，也不提供两套开关。合成思考是会话历史与界面里的真实块，但后续请求会不会随历史发给模型由 DSH 适配器决定：

- 原生 `deepseek-account` 路由（`dsh-llm-deepseek`）会把历史里的 `reasoning` 转回 `thinking` 一起回传，占用后续请求的 token。
- MiniMax / `DeepSeek-Flash`（pi-ai 的 `anthropic-messages`）把这种没有原生 replay 元数据的消息当作外来消息，思考在适配层被静默丢弃，**模型只收到正文，正常回合不报错**；思考仍留在会话日志和界面里。

## 数据与隐私

- 预设存在 `$DSH_HOME/ai-voice-preset/presets.json`，原子写 + `.bak`，文件损坏时只读拒写。
- **生成会把角色卡内容发给你选择的 provider**，面板上会显示实际目标模型并要求勾选确认；插件本身不收集、不外发任何数据。
- 生成通道的模型调用走 DSH 已配置的 provider 与凭据，不写会话日志；模板是可编辑的 `prompts/generate-v2.md`（每对包含 `thinking`）。`generate-v1.md` 原样保留，供旧预设的 `generation.promptVersion` 对账。
- 诊断动作 `generate` 会把草稿写到 `$DSH_HOME/ai-voice-preset/verify/`（只在本机，不含角色卡原文）。

## 已知限制

- 预设会随会话变长被推远、也可能被上下文压缩吃掉；建议 8–20 对、1.5k–4k 字。
- 注入是往会话里写真实历史，注多了会臃肿；同一条预设不要反复注进同一个会话。
- 机检文案目前只有中文，英文界面也会显示中文机检。
- `thinking` 计入预设的 200 000 字总上限，但不算进生成的「正文总字数」预算；生成时每题建议 30–200 字，超过约 400 字会给警告。机检不给 `thinking` 套用台词的无括号/无旁白格式检查。
- 合成思考在默认 MiniMax 路由下不会进模型请求（见上文「模型差异」）；原生 `deepseek-account` 路由对无签名思考的接受度仍需在目标账号上实测。
- 生成过程没有取消按钮，离开页面也不会中断（服务端 240 秒超时）。
- 只测过单机单账号；并发导入、卸载重装、打包分发都没有实机验证。

## 开发

```powershell
npm test        # node --test test/*.test.mjs，60 条
```

结构：

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：路由、任务状态机、`llm/stream` 拦截、会话事件记账、工具 |
| `client.js` | Client 半：设置页与「预制上下文」按钮（React，无构建步骤） |
| `match.js` | 请求前缀判定（`match` / `mismatch` / `not-ours`）与运行时上下文清单 |
| `parse.js` / `store.js` | 预设校验、导入解析；原子存储 |
| `generate.js` | 生成通道：卡解析、prompt、草稿解析、机检、目标解析 |
| `prompts/generate-v2.md` | 当前生成模板，要求每对带 `thinking`（可改，版本号写进预设的 `generation.promptVersion`） |
| `prompts/generate-v1.md` | 旧版生成模板，保留用于对账旧预设 |
| `test/` | 纯函数与桩集成测试 |

## 灵感来源

本插件是从 [xcm1145/dsh-ai-voice](https://github.com/xcm1145/dsh-ai-voice) 长出来的：那个插件用「以 AI 口吻发言」证明了可以在 `llm/stream` 上合成一轮回复、同时让 agent loop 把它记成正常的 `assistant/message`。本插件的注入机制沿用这个做法，再扩成整段对话，并加了自动生成通道。

- 原插件仓库：https://github.com/xcm1145/dsh-ai-voice
- 作者 B 站主页：https://space.bilibili.com/1789145286

谢谢作者把思路和实现都开源出来。

## License

MIT
