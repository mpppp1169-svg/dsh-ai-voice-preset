/**
 * Client half of dsh-ai-voice-preset.
 *
 * Two surfaces:
 * - A settings page (`settings.section`) that manages presets: list, edit,
 *   import JSON or pasted text with a preview, export.
 * - A composer entry (`conversation.input.left`) that inserts one preset into
 *   the open session and shows the import progress.
 *
 * All data goes through the plugin's Host routes; the Client never holds preset
 * data of its own beyond the current edit.
 *
 * @module dsh-ai-voice-preset/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-ai-voice-preset',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Host route prefix. */
    const BASE = '/api/local/dsh-ai-voice-preset'

    /** Copy keyed by interface language. */
    const STRINGS = {
      en: {
        sectionTitle: 'Prepared transcripts',
        sectionDescription: 'Import a prepared user/assistant transcript and replay it into the open session as real history.',
        empty: 'No presets yet. Create one or import a transcript.',
        create: 'New preset',
        importAction: 'Import',
        exportAction: 'Export JSON',
        edit: 'Edit',
        remove: 'Delete',
        save: 'Save',
        cancel: 'Cancel',
        back: 'Back',
        name: 'Name',
        pairs: 'Pairs',
        addPair: 'Add pair',
        removePair: 'Remove',
        user: 'User',
        assistant: 'Assistant',
        thinking: 'Thinking (optional)',
        thinkingHint: 'Optional. The assistant character\'s inner thoughts before speaking; left empty, this turn injects no reasoning block.',
        charsWithThinking: 'chars (incl. thinking)',
        thinkingCharsUnit: 'thinking chars',
        handoff: 'Hand-off user message (open mode only)',
        handoffHint: 'When filled, this single message is sent to the real model after the pairs; leave empty to stop on the last assistant line.',
        formatJson: 'JSON',
        formatText: 'Plain text',
        importHint: 'JSON accepts a preset object or [{user, assistant, thinking?}]; thinking is optional. Plain text uses 用户:/助手: style prefixes; ambiguous lines are reported, never guessed.',
        parse: 'Preview',
        warnings: 'Notes',
        previewTitle: 'Preview',
        confirmSave: 'Save preset',
        failed: 'Something went wrong.',
        loading: 'Loading...',
        inserting: 'Inserting',
        insert: 'Insert into this session',
        noPreset: 'No preset selected.',
        noSession: 'No conversation is open.',
        running: 'Inserting',
        done: 'Done',
        failedState: 'Stopped',
        cancelled: 'Cancelled',
        dismiss: 'Dismiss',
        pickPreset: 'Choose a preset',
        pairsUnit: 'pairs',
        charsUnit: 'chars',
        generated: 'generated',
        manual: 'manual',
        openMode: 'open',
        closedMode: 'closed',
        requirement: 'The last assistant line must leave a line the user can pick up.',
        generate: 'Generate',
        genPanelHint:
          'Fill in the character card and the goal. The Host asks one model for a draft, runs the machine check, and you adopt the draft into the editor.',
        genTargetModel: 'Target model',
        genProvider: 'Provider',
        genModel: 'Model',
        genPickProvider: 'Choose a provider',
        genPickModel: 'Choose a model',
        genSendingTo: 'Sends to {provider} / {model}',
        genNoDefault: 'No default model is selected; choose a provider and a model first.',
        genConfirm: 'I understand the character card content will be sent to {provider}/{model}',
        genConfirmEmpty: 'Choose the target model before confirming.',
        genCard: 'Character card',
        genCardHint: 'Paste the raw card: Tavern v2 JSON or a markdown card.',
        genStart: 'Relationship start',
        genGoal: 'Goal',
        genGoalHint: 'Required. Phrase it as observable behaviour over the next turn or two.',
        genForbidden: 'Forbidden',
        genOptional: 'optional',
        genVoice: 'Voice samples (one per line)',
        genMode: 'Mode',
        genBudget: 'Budget',
        genName: 'Preset name',
        genButton: 'Generate',
        genRunning: 'Generating…',
        genNeedTarget: 'Pick a provider and a model before generating.',
        genNeedConfirm: 'Tick the confirmation above first.',
        genGoalRequired: 'The goal is required.',
        genResultTitle: 'Draft',
        genElapsed: 'Took {ms} ms',
        genChecks: 'Machine check',
        genChecksOk: 'Machine check passed.',
        genChecksFailed: 'Machine check flagged {n} hard errors',
        genPairAt: 'pair {n}',
        genCardWarnings: 'Card notes',
        genAdopt: 'Adopt and edit',
        genAdoptConfirm: 'Machine check flagged {n} hard errors; fix them yourself after adopting.',
        genAdoptAnyway: 'Adopt anyway',
        genDefaultName: 'Generated preset',
        genRecheckBlocked:
          'The machine check still flags {n} hard errors; click “Force save” once more to write it anyway.',
        genForceSave: 'Force save',
        budgetShort: 'Short',
        budgetStandard: 'Standard',
        budgetLong: 'Long',
      },
      zh: {
        sectionTitle: '预制上下文',
        sectionDescription: '把一段写好的用户/助手对话整段注入当前会话，成为真实历史。',
        empty: '还没有预设。新建一个，或导入一段对话。',
        create: '新建预设',
        importAction: '导入',
        exportAction: '导出 JSON',
        edit: '编辑',
        remove: '删除',
        save: '保存',
        cancel: '取消',
        back: '返回',
        name: '名称',
        pairs: '消息对',
        addPair: '加一对',
        removePair: '删除',
        user: '用户',
        assistant: '助手',
        thinking: '思考过程（可选）',
        thinkingHint: '可选：助手说出台词前的角色内心活动；留空则这一轮不注入思考块。',
        charsWithThinking: '字（含思考）',
        thinkingCharsUnit: '思考字',
        handoff: '交棒的用户消息（仅 open 模式）',
        handoffHint: '填了就在前面对注入完后，把这条作为真实用户消息发给真模型；留空则停在最后一条助手发言。',
        formatJson: 'JSON',
        formatText: '纯文本',
        importHint: 'JSON 可接受预设对象或 [{user, assistant, thinking?}] 数组，thinking 可选；纯文本用「用户:/助手:」这类前缀，有歧义的行会提示，不会静默猜。',
        parse: '预览',
        warnings: '提示',
        previewTitle: '预览',
        confirmSave: '保存预设',
        failed: '出错了。',
        loading: '加载中…',
        inserting: '注入中',
        insert: '插入到本会话',
        noPreset: '还没选预设。',
        noSession: '当前没有打开的会话。',
        running: '注入中',
        done: '完成',
        failedState: '已停止',
        cancelled: '已取消',
        dismiss: '收起',
        pickPreset: '选一个预设',
        pairsUnit: '对',
        charsUnit: '字',
        generated: '生成',
        manual: '手写',
        openMode: 'open',
        closedMode: 'closed',
        requirement: '末条助手发言要留个能接的话头。',
        generate: '制作',
        genPanelHint: '填角色卡和目标，由后台调一次模型出草稿、跑机检，再把草稿采纳进编辑器。',
        genTargetModel: '目标模型',
        genProvider: '服务商',
        genModel: '模型',
        genPickProvider: '选择服务商',
        genPickModel: '选择模型',
        genSendingTo: '将发往 {provider} / {model}',
        genNoDefault: '没有默认模型，先选服务商和模型。',
        genConfirm: '我知道角色卡内容会发往 {provider}/{model}',
        genConfirmEmpty: '先选好目标模型，再确认。',
        genCard: '角色卡',
        genCardHint: '粘贴原文：酒馆 v2 JSON 或 markdown 角色卡。',
        genStart: '关系起点',
        genGoal: '目标',
        genGoalHint: '必填。写成后续一两轮可观察的行为。',
        genForbidden: '禁区',
        genOptional: '可空',
        genVoice: '语气样本（一行一条）',
        genMode: '模式',
        genBudget: '预算',
        genName: '预设名',
        genButton: '生成',
        genRunning: '生成中…',
        genNeedTarget: '先选服务商和模型才能生成。',
        genNeedConfirm: '先勾选上面的确认。',
        genGoalRequired: '目标必填。',
        genResultTitle: '草稿',
        genElapsed: '耗时 {ms} ms',
        genChecks: '机检',
        genChecksOk: '机检通过。',
        genChecksFailed: '机检有 {n} 个硬伤',
        genPairAt: '第 {n} 对',
        genCardWarnings: '卡解析提示',
        genAdopt: '采纳并编辑',
        genAdoptConfirm: '机检有 {n} 个硬伤，采纳后请自行修改。',
        genAdoptAnyway: '确认采纳',
        genDefaultName: '生成的预设',
        genRecheckBlocked: '机检仍有 {n} 个硬伤，再点一次「强制保存」即写入。',
        genForceSave: '强制保存',
        budgetShort: '短',
        budgetStandard: '标准',
        budgetLong: '长',
      },
    }

    /** Resolve copy for the current interface language. */
    function strings() {
      const language = typeof navigator === 'object' && typeof navigator.language === 'string' ? navigator.language : 'en'
      return language.toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en
    }

    /** Fetch one Host route and unwrap its envelope. */
    async function api(path, options = {}) {
      const response = await fetch(`${BASE}${path}`, {
        credentials: 'include',
        ...options,
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body?.ok === false) {
        throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
      }
      return body
    }

    /** Fill `{name}` placeholders in one copy line. */
    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) =>
        values[key] === undefined ? match : String(values[key]),
      )
    }

    /** Code-point length, counted the way the Host counts preset characters. */
    function charCountOf(text) {
      return typeof text === 'string' ? [...text].length : 0
    }

    /** Non-empty trimmed lines of a one-per-line textarea. */
    function linesOf(text) {
      return String(text ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }

    /** Normalize one Host listing entry (`{id, name}` or a bare id) into a select option. */
    function optionOf(entry) {
      if (typeof entry === 'string') return entry.length === 0 ? null : { id: entry, name: entry }
      if (entry === null || typeof entry !== 'object') return null
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (id.length === 0) return null
      const name = typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name : id
      return { id, name }
    }

    /** Options expanded with the selected id, so a value missing from the listing stays visible. */
    function optionsWith(list, id) {
      if (id.length === 0 || list.some((entry) => entry.id === id)) return list
      return [...list, { id, name: id }]
    }

    /** Shared styles; every color is a theme token. */
    const styles = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '4px 2px 24px',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '13px',
      },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px' },
      toolbar: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      row: {
        display: 'flex',
        gap: '10px',
        alignItems: 'center',
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      rowMain: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 },
      rowTitle: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      rowMeta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: '16px' },
      button: {
        padding: '4px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: '18px',
        cursor: 'pointer',
      },
      primary: {
        padding: '4px 12px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '8px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: '18px',
        fontWeight: 600,
        cursor: 'pointer',
      },
      option: {
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
      },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: 0 },
      label: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '13px',
        lineHeight: '20px',
        outline: 'none',
      },
      textarea: {
        width: '100%',
        minHeight: '64px',
        boxSizing: 'border-box',
        padding: '6px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '13px',
        lineHeight: '20px',
        resize: 'vertical',
        outline: 'none',
      },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-base)',
      },
      pairLine: { display: 'flex', gap: '8px', alignItems: 'flex-start' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '18px' },
      warn: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: '16px' },
      badge: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '8px',
        alignSelf: 'flex-start',
        padding: '2px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '999px',
        fontSize: '11px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      trigger: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        flex: 'none',
        width: '32px',
        height: '32px',
        alignSelf: 'flex-start',
        padding: 0,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '50%',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '15px',
        lineHeight: 1,
        cursor: 'pointer',
      },
      panel: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)',
        maxWidth: '420px',
      },
      metaLine: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: '16px' },
      cbRow: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '12px', lineHeight: '18px' },
      readonly: {
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        padding: '6px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-base)',
        fontSize: '12px',
        lineHeight: '18px',
      },
      pairBox: { display: 'flex', flexDirection: 'column', gap: '4px' },
      issueError: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '18px' },
      issueWarn: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px' },
    }

    /** Two-argument input row used by the editor. */
    function Field(props) {
      return h('label', { style: styles.field }, h('span', { style: styles.label }, props.label), props.children)
    }

    /** One preset row in the list. */
    function PresetRow(props) {
      const { preset, copy } = props
      const mode = preset.mode === 'open' ? copy.openMode : copy.closedMode
      return h(
        'div',
        { style: styles.row },
        h(
          'div',
          { style: styles.rowMain },
          h('span', { style: styles.rowTitle }, preset.name),
          h(
            'span',
            { style: styles.rowMeta },
            `${preset.pairCount} ${copy.pairsUnit} · ${preset.charCount} ${copy.charsUnit} · ${mode} · ${
              preset.origin === 'generated' ? copy.generated : copy.manual
            }`,
          ),
          h('span', { style: styles.rowMeta }, `${preset.firstUserLine} / ${preset.firstAssistantLine}`),
        ),
        h('button', { type: 'button', style: styles.button, onClick: () => props.onEdit(preset) }, copy.edit),
        h('button', { type: 'button', style: styles.button, onClick: () => props.onRemove(preset) }, copy.remove),
      )
    }

    /** Pair editor: two textareas per pair plus add/remove. */
    function PairEditor(props) {
      const { pairs, copy, onChange } = props
      const update = (index, side, value) => {
        const next = pairs.slice()
        next[index] = { ...next[index], [side]: value }
        onChange(next)
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        pairs.map((pair, index) =>
          h(
            'div',
            { key: String(index), style: styles.pairLine },
            h(
              'div',
              { style: { ...styles.field, gap: '4px' } },
              h('span', { style: styles.label }, `${index + 1} · ${copy.user}`),
              h('textarea', {
                style: styles.textarea,
                value: pair.user,
                spellCheck: false,
                onChange: (event) => update(index, 'user', event.target.value),
              }),
            ),
            h(
              'div',
              { style: { ...styles.field, gap: '4px' } },
              h('span', { style: styles.label }, `${index + 1} · ${copy.assistant}`),
              h('textarea', {
                style: styles.textarea,
                value: pair.assistant,
                spellCheck: false,
                onChange: (event) => update(index, 'assistant', event.target.value),
              }),
            ),
            h(
              'div',
              { style: { ...styles.field, gap: '4px' } },
              h('span', { style: styles.label }, `${index + 1} · ${copy.thinking}`),
              h('textarea', {
                style: styles.textarea,
                value: pair.thinking ?? '',
                spellCheck: false,
                onChange: (event) => update(index, 'thinking', event.target.value),
              }),
            ),
            h(
              'button',
              {
                type: 'button',
                style: { ...styles.button, alignSelf: 'center' },
                onClick: () => onChange(pairs.filter((_entry, at) => at !== index)),
                title: copy.removePair,
              },
              '×',
            ),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            style: { ...styles.button, alignSelf: 'flex-start' },
            onClick: () => onChange([...pairs, { user: '', assistant: '', thinking: '' }]),
          },
          copy.addPair,
        ),
      )
    }

    /** The editor for one preset (new, edited, an import preview, or a generated draft). */
    function PresetEditor(props) {
      const { copy, initial, onCancel, onSaved, source } = props
      const [draft, setDraft] = React.useState(initial)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [pendingForce, setPendingForce] = React.useState(false)
      const generated = initial?.origin === 'generated'
      const checks = initial?.checks ?? null
      const hardErrors = Array.isArray(checks?.issues)
        ? checks.issues.filter((issue) => issue.severity === 'error').length
        : 0
      const draftChars = (draft.pairs ?? []).reduce(
        (sum, pair) => sum + charCountOf(pair.user) + charCountOf(pair.assistant) + charCountOf(pair.thinking),
        0,
      )

      const patch = (change) => {
        // Any edit invalidates the earlier re-check, so the next save checks again.
        setPendingForce(false)
        setDraft((current) => ({ ...current, ...change }))
      }

      /** Deterministic re-check of the edited draft; it never calls a model. */
      const recheck = async (pairs) => {
        const handoff =
          typeof draft.handoffUser === 'string' && draft.handoffUser.trim().length > 0 ? draft.handoffUser.trim() : null
        // An open draft carries a hand-off line; re-check it under the same mode it will run in.
        const mode = draft.mode === 'open' || draft.mode === 'closed' ? draft.mode : handoff !== null ? 'open' : 'closed'
        const body = await api('/generate/check', {
          method: 'POST',
          body: JSON.stringify({
            mode,
            budget: typeof initial?.generation?.budgetName === 'string' ? initial.generation.budgetName : 'standard',
            pairs,
            handoffUser: handoff,
            goal: { forbidden: initial?.generation?.goal?.forbidden ?? '' },
            voice: { samples: [] },
          }),
        })
        return body.checks ?? {}
      }

      const save = async () => {
        if (busy) return
        const pairs = (draft.pairs ?? []).map((pair) => ({
          user: typeof pair.user === 'string' ? pair.user.trim() : '',
          assistant: typeof pair.assistant === 'string' ? pair.assistant.trim() : '',
          thinking: typeof pair.thinking === 'string' ? pair.thinking.trim() : '',
        }))
        if (typeof draft.name !== 'string' || draft.name.trim().length === 0) {
          setError(copy.failed)
          return
        }
        if (pairs.length === 0 || pairs.some((pair) => pair.user.length === 0 || pair.assistant.length === 0)) {
          setError(copy.failed)
          return
        }
        setBusy(true)
        setError('')
        try {
          if (generated && !pendingForce) {
            const current = await recheck(pairs)
            if (current.ok !== true) {
              const hard = Array.isArray(current.issues)
                ? current.issues.filter((issue) => issue.severity === 'error').length
                : 0
              setPendingForce(true)
              setError(format(copy.genRecheckBlocked, { n: hard }))
              return
            }
          }
          await api('/presets', {
            method: 'POST',
            body: JSON.stringify({
              preset: {
                ...draft,
                name: draft.name.trim(),
                pairs,
                handoffUser:
                  typeof draft.handoffUser === 'string' && draft.handoffUser.trim().length > 0
                    ? draft.handoffUser.trim()
                    : null,
              },
            }),
          })
          onSaved()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : copy.failed)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.card },
        h(
          'div',
          { style: styles.toolbar },
          h('div', { style: { ...styles.field } }, h('span', { style: styles.label }, copy.name), h('input', {
            style: styles.input,
            value: draft.name ?? '',
            spellCheck: false,
            onChange: (event) => patch({ name: event.target.value }),
          })),
        ),
        source === 'import'
          ? h('div', { style: styles.metaLine }, `${(draft.pairs ?? []).length} ${copy.pairsUnit} · ${draft.warnings ? draft.warnings.join(' / ') : ''}`)
          : null,
        source === 'generate'
          ? h(
              'div',
              { style: styles.field },
              h(
                'span',
                { style: styles.metaLine },
                `${(draft.pairs ?? []).length} ${copy.pairsUnit} · ${draftChars} ${copy.charsWithThinking} · ${copy.genChecks}: ${
                  checks !== null && checks.ok === false ? format(copy.genChecksFailed, { n: hardErrors }) : copy.genChecksOk
                }`,
              ),
            )
          : null,
        h(PairEditor, { pairs: draft.pairs ?? [], copy, onChange: (pairs) => patch({ pairs }) }),
        h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, copy.handoff),
          h('textarea', {
            style: { ...styles.textarea, minHeight: '44px' },
            value: draft.handoffUser ?? '',
            spellCheck: false,
            onChange: (event) => patch({ handoffUser: event.target.value }),
          }),
          h('span', { style: styles.metaLine }, copy.handoffHint),
        ),
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
        h(
          'div',
          { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
          h('button', { type: 'button', style: styles.button, onClick: onCancel, disabled: busy }, copy.cancel),
          h('button', { type: 'button', style: styles.primary, onClick: () => void save(), disabled: busy },
            pendingForce ? copy.genForceSave : copy.save,
          ),
        ),
      )
    }

    /** Import panel: paste JSON or plain text, preview, then edit/save. */
    function ImportPanel(props) {
      const { copy, onCancel, onPreview } = props
      const [format, setFormat] = React.useState('json')
      const [content, setContent] = React.useState('')
      const [name, setName] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      return h(
        'div',
        { style: styles.card },
        h('div', { style: styles.hint }, copy.importHint),
        h(
          'div',
          { style: styles.toolbar },
          h(
            'select',
            {
              style: { ...styles.input, width: 'auto' },
              value: format,
              onChange: (event) => setFormat(event.target.value),
            },
            h('option', { value: 'json', style: styles.option }, copy.formatJson),
            h('option', { value: 'text', style: styles.option }, copy.formatText),
          ),
          h('input', {
            style: { ...styles.input, width: 'auto', flex: 1 },
            placeholder: copy.name,
            value: name,
            spellCheck: false,
            onChange: (event) => setName(event.target.value),
          }),
        ),
        h('textarea', {
          style: { ...styles.textarea, minHeight: '160px' },
          value: content,
          spellCheck: false,
          placeholder: format === 'json' ? '[{"user": "…", "assistant": "…", "thinking": "…"}]' : '用户: …\n助手: …',
          onChange: (event) => setContent(event.target.value),
        }),
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
        h(
          'div',
          { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
          h('button', { type: 'button', style: styles.button, onClick: onCancel, disabled: busy }, copy.cancel),
          h(
            'button',
            {
              type: 'button',
              style: styles.primary,
              disabled: busy,
              onClick: async () => {
                if (busy) return
                setBusy(true)
                setError('')
                try {
                  const body = await api('/import', {
                    method: 'POST',
                    body: JSON.stringify({ format, content, name: name.trim() }),
                  })
                  onPreview(body.preview, body.warnings ?? [])
                } catch (failure) {
                  setError(failure instanceof Error ? failure.message : copy.failed)
                } finally {
                  setBusy(false)
                }
              },
            },
            copy.parse,
          ),
        ),
      )
    }

    /** Result of one generation: read-only draft, machine checks, card notes, adopt. */
    function GenerateResult(props) {
      const { copy, result, onAdopt } = props
      const [pending, setPending] = React.useState(false)
      const checks = result.checks ?? {}
      const pairs = Array.isArray(result.draft?.pairs) ? result.draft.pairs : []
      const issues = Array.isArray(checks.issues) ? checks.issues : []
      const blocked = checks.ok === false
      const hardErrors = issues.filter((issue) => issue.severity === 'error').length
      const cardWarnings = Array.isArray(result.cardWarnings) ? result.cardWarnings : []
      const handoff = typeof result.draft?.handoffUser === 'string' ? result.draft.handoffUser : ''
      return h(
        'div',
        { style: styles.card },
        h(
          'div',
          { style: styles.toolbar },
          h('span', { style: styles.label }, copy.genResultTitle),
          h('span', { style: styles.badge }, `${checks.pairCount ?? pairs.length} ${copy.pairsUnit}`),
          h('span', { style: styles.badge }, `${checks.totalChars ?? 0} ${copy.charsUnit}`),
          h('span', { style: styles.badge }, `${checks.thinkingChars ?? 0} ${copy.thinkingCharsUnit}`),
          h('span', { style: styles.badge }, format(copy.genElapsed, { ms: result.elapsedMs ?? 0 })),
        ),
        pairs.map((pair, index) =>
          h(
            'div',
            { key: String(index), style: styles.pairBox },
            h('span', { style: styles.label }, `${index + 1} · ${copy.user}`),
            h('div', { style: styles.readonly }, typeof pair.user === 'string' ? pair.user : ''),
            typeof pair.thinking === 'string' && pair.thinking.trim().length > 0
              ? h('span', { style: styles.label }, `${index + 1} · ${copy.thinking}`)
              : null,
            typeof pair.thinking === 'string' && pair.thinking.trim().length > 0
              ? h('div', { style: styles.readonly }, pair.thinking)
              : null,
            h('span', { style: styles.label }, `${index + 1} · ${copy.assistant}`),
            h('div', { style: styles.readonly }, typeof pair.assistant === 'string' ? pair.assistant : ''),
          ),
        ),
        handoff.length > 0
          ? h(
              'div',
              { style: styles.pairBox },
              h('span', { style: styles.label }, copy.handoff),
              h('div', { style: styles.readonly }, handoff),
            )
          : null,
        h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, copy.genChecks),
          issues.length === 0
            ? h('div', { style: styles.metaLine }, copy.genChecksOk)
            : issues.map((issue, index) =>
                h(
                  'div',
                  {
                    key: String(index),
                    style: issue.severity === 'error' ? styles.issueError : styles.issueWarn,
                  },
                  `${
                    issue.pair !== null && issue.pair !== undefined
                      ? `${format(copy.genPairAt, { n: issue.pair })} · `
                      : ''
                  }${typeof issue.message === 'string' ? issue.message : ''}`,
                ),
              ),
        ),
        cardWarnings.length > 0
          ? h(
              'div',
              { style: styles.field },
              h('span', { style: styles.label }, copy.genCardWarnings),
              cardWarnings.map((line, index) => h('div', { key: String(index), style: styles.warn }, String(line))),
            )
          : null,
        blocked && pending
          ? h(
              'div',
              { style: styles.field },
              h('div', { style: styles.issueError }, format(copy.genAdoptConfirm, { n: hardErrors })),
              h(
                'div',
                { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
                h('button', { type: 'button', style: styles.button, onClick: () => setPending(false) }, copy.cancel),
                h('button', { type: 'button', style: styles.primary, onClick: () => onAdopt() }, copy.genAdoptAnyway),
              ),
            )
          : h(
              'div',
              { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
              h(
                'button',
                {
                  type: 'button',
                  style: styles.primary,
                  onClick: () => {
                    if (blocked) {
                      setPending(true)
                      return
                    }
                    onAdopt()
                  },
                },
                copy.genAdopt,
              ),
            ),
      )
    }

    /** Generate panel: card and goal in, checked draft out, then adopt into the editor. */
    function GeneratePanel(props) {
      const { copy, onCancel, onAdopt } = props
      const [providers, setProviders] = React.useState([])
      const [provider, setProvider] = React.useState('')
      const [models, setModels] = React.useState([])
      const [model, setModel] = React.useState('')
      const [target, setTarget] = React.useState(null)
      const [targetLoaded, setTargetLoaded] = React.useState(false)
      const [modelsLoading, setModelsLoading] = React.useState(false)
      const [confirmed, setConfirmed] = React.useState(false)
      const [card, setCard] = React.useState('')
      const [start, setStart] = React.useState('')
      const [goal, setGoal] = React.useState('')
      const [forbidden, setForbidden] = React.useState('')
      const [voice, setVoice] = React.useState('')
      const [mode, setMode] = React.useState('closed')
      const [budget, setBudget] = React.useState('standard')
      const [name, setName] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [result, setResult] = React.useState(null)
      const sequence = React.useRef(0)

      // Leaving the panel invalidates every in-flight generation.
      React.useEffect(
        () => () => {
          sequence.current += 1
        },
        [],
      )

      // Default target plus the provider list, fetched once when the panel opens.
      React.useEffect(() => {
        let live = true
        Promise.all([api('/generate/target').catch(() => null), api('/providers').catch(() => null)]).then(
          ([targetBody, providerBody]) => {
            if (!live) return
            setProviders(
              Array.isArray(providerBody?.providers)
                ? providerBody.providers.map(optionOf).filter((entry) => entry !== null)
                : [],
            )
            const found =
              targetBody !== null &&
              targetBody.target !== null &&
              typeof targetBody.target === 'object' &&
              typeof targetBody.target.provider === 'string' &&
              typeof targetBody.target.model === 'string' &&
              targetBody.target.provider.length > 0
                ? { provider: targetBody.target.provider, model: targetBody.target.model }
                : null
            setTarget(found)
            setTargetLoaded(true)
            if (found !== null) {
              setProvider(found.provider)
              setModel(found.model)
            }
          },
        )
        return () => {
          live = false
        }
      }, [])

      // Model list follows the provider; a fresh provider starts without a model.
      React.useEffect(() => {
        if (provider.length === 0) {
          setModels([])
          return undefined
        }
        let live = true
        setModelsLoading(true)
        api(`/providers?provider=${encodeURIComponent(provider)}`)
          .then((body) => {
            if (!live) return
            const listed = Array.isArray(body.models) ? body.models.map(optionOf).filter((entry) => entry !== null) : []
            setModels(listed)
            setModel((current) => (current.length > 0 ? current : listed.length > 0 ? listed[0].id : ''))
          })
          .catch((failure) => {
            if (!live) return
            setModels([])
            setError(failure instanceof Error ? failure.message : copy.failed)
          })
          .finally(() => {
            if (live) setModelsLoading(false)
          })
        return () => {
          live = false
        }
      }, [provider, copy.failed])

      const generate = async () => {
        if (busy) return
        if (provider.length === 0 || model.length === 0) {
          setError(copy.genNeedTarget)
          return
        }
        if (!confirmed) {
          setError(copy.genNeedConfirm)
          return
        }
        if (goal.trim().length === 0) {
          setError(copy.genGoalRequired)
          return
        }
        const ticket = sequence.current + 1
        sequence.current = ticket
        setBusy(true)
        setError('')
        setResult(null)
        try {
          const body = await api('/generate', {
            method: 'POST',
            body: JSON.stringify({
              provider,
              model,
              confirmedTarget: `${provider}/${model}`,
              mode,
              budget,
              name: name.trim(),
              card,
              goal: { start: start.trim(), target: goal.trim(), forbidden: forbidden.trim() },
              voice: { samples: linesOf(voice) },
            }),
          })
          // A late answer from an older request must not overwrite a newer draft.
          if (sequence.current !== ticket) return
          setResult(body)
        } catch (failure) {
          if (sequence.current !== ticket) return
          setError(failure instanceof Error ? failure.message : copy.failed)
        } finally {
          // A stale request must not unlock the form while a newer one is running.
          if (sequence.current === ticket) setBusy(false)
        }
      }

      const adopt = () => {
        if (result === null) return
        const draft = result.draft ?? {}
        const samples = linesOf(voice)
        const suggested = typeof result.suggestedName === 'string' ? result.suggestedName.trim() : ''
        onAdopt({
          name: suggested.length > 0 ? suggested : name.trim().length > 0 ? name.trim() : copy.genDefaultName,
          pairs: Array.isArray(draft.pairs) ? draft.pairs : [],
          handoffUser: typeof draft.handoffUser === 'string' ? draft.handoffUser : '',
          origin: 'generated',
          userVoice: samples.length > 0 ? 'sample' : 'generic',
          generation: result.generation,
          checks: result.checks,
        })
      }

      const ready = provider.length > 0 && model.length > 0
      const sendLine = ready ? format(copy.genSendingTo, { provider, model }) : ''
      const readyHint = ready ? copy.genNeedConfirm : copy.genNeedTarget

      return h(
        'div',
        { style: styles.card },
        h('div', { style: styles.hint }, copy.genPanelHint),
        h('span', { style: styles.label }, copy.genTargetModel),
        h(
          'div',
          { style: styles.toolbar },
          h(
            Field,
            { label: copy.genProvider },
            h(
              'select',
              {
                style: { ...styles.input, width: 'auto' },
                value: provider,
                disabled: busy,
                onChange: (event) => {
                  // A new provider is a new send target: drop the confirmation.
                  setConfirmed(false)
                  setProvider(event.target.value)
                  setModel('')
                },
              },
              h('option', { value: '', style: styles.option }, copy.genPickProvider),
              optionsWith(providers, provider).map((entry) =>
                h('option', { key: entry.id, value: entry.id, style: styles.option }, entry.name),
              ),
            ),
          ),
          h(
            Field,
            { label: copy.genModel },
            h(
              'select',
              {
                style: { ...styles.input, width: 'auto' },
                value: model,
                disabled: busy || provider.length === 0 || modelsLoading,
                onChange: (event) => {
                  setConfirmed(false)
                  setModel(event.target.value)
                },
              },
              h('option', { value: '', style: styles.option }, modelsLoading ? copy.loading : copy.genPickModel),
              optionsWith(models, model).map((entry) =>
                h('option', { key: entry.id, value: entry.id, style: styles.option }, entry.name),
              ),
            ),
          ),
        ),
        sendLine.length > 0 ? h('div', { style: styles.metaLine }, sendLine) : null,
        targetLoaded && target === null ? h('div', { style: styles.hint }, copy.genNoDefault) : null,
        h(
          'label',
          { style: styles.cbRow },
          h('input', {
            type: 'checkbox',
            checked: confirmed,
            disabled: busy || !ready,
            onChange: (event) => setConfirmed(event.target.checked),
          }),
          h('span', null, ready ? format(copy.genConfirm, { provider, model }) : copy.genConfirmEmpty),
        ),
        h(
          Field,
          { label: copy.genCard },
          h('textarea', {
            style: { ...styles.textarea, minHeight: '140px' },
            value: card,
            spellCheck: false,
            disabled: busy,
            onChange: (event) => setCard(event.target.value),
          }),
          h('span', { style: styles.metaLine }, copy.genCardHint),
        ),
        h(
          Field,
          { label: `${copy.genStart} · ${copy.genOptional}` },
          h('textarea', {
            style: styles.textarea,
            value: start,
            spellCheck: false,
            disabled: busy,
            onChange: (event) => setStart(event.target.value),
          }),
        ),
        h(
          Field,
          { label: copy.genGoal },
          h('textarea', {
            style: styles.textarea,
            value: goal,
            spellCheck: false,
            disabled: busy,
            onChange: (event) => setGoal(event.target.value),
          }),
          h('span', { style: styles.metaLine }, copy.genGoalHint),
        ),
        h(
          Field,
          { label: `${copy.genForbidden} · ${copy.genOptional}` },
          h('textarea', {
            style: styles.textarea,
            value: forbidden,
            spellCheck: false,
            disabled: busy,
            onChange: (event) => setForbidden(event.target.value),
          }),
        ),
        h(
          Field,
          { label: `${copy.genVoice} · ${copy.genOptional}` },
          h('textarea', {
            style: styles.textarea,
            value: voice,
            spellCheck: false,
            disabled: busy,
            onChange: (event) => setVoice(event.target.value),
          }),
        ),
        h(
          'div',
          { style: styles.toolbar },
          h(
            Field,
            { label: copy.genMode },
            h(
              'select',
              {
                style: { ...styles.input, width: 'auto' },
                value: mode,
                disabled: busy,
                onChange: (event) => setMode(event.target.value),
              },
              h('option', { value: 'closed', style: styles.option }, copy.closedMode),
              h('option', { value: 'open', style: styles.option }, copy.openMode),
            ),
          ),
          h(
            Field,
            { label: copy.genBudget },
            h(
              'select',
              {
                style: { ...styles.input, width: 'auto' },
                value: budget,
                disabled: busy,
                onChange: (event) => setBudget(event.target.value),
              },
              h('option', { value: 'short', style: styles.option }, copy.budgetShort),
              h('option', { value: 'standard', style: styles.option }, copy.budgetStandard),
              h('option', { value: 'long', style: styles.option }, copy.budgetLong),
            ),
          ),
          h(
            Field,
            { label: `${copy.genName} · ${copy.genOptional}` },
            h('input', {
              style: styles.input,
              value: name,
              spellCheck: false,
              disabled: busy,
              onChange: (event) => setName(event.target.value),
            }),
          ),
        ),
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
        !ready || !confirmed ? h('div', { style: styles.hint }, readyHint) : null,
        h(
          'div',
          { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
          h('button', { type: 'button', style: styles.button, onClick: onCancel, disabled: busy }, copy.cancel),
          h(
            'button',
            {
              type: 'button',
              style: styles.primary,
              disabled: busy || !ready || !confirmed,
              onClick: () => void generate(),
            },
            busy ? copy.genRunning : copy.genButton,
          ),
        ),
        result !== null ? h(GenerateResult, { copy, result, onAdopt: adopt }) : null,
      )
    }

    /** The settings page. */
    function PresetsPage() {
      const copy = strings()
      const [state, setState] = React.useState({ loading: true, presets: [], error: '', broken: null, file: '' })
      const [view, setView] = React.useState({ kind: 'list' })

      const refresh = React.useCallback(async () => {
        try {
          const body = await api('/presets')
          setState({ loading: false, presets: body.presets ?? [], error: '', broken: body.broken ?? null, file: body.file ?? '' })
        } catch (failure) {
          setState((current) => ({
            ...current,
            loading: false,
            error: failure instanceof Error ? failure.message : copy.failed,
          }))
        }
      }, [copy.failed])

      React.useEffect(() => {
        void refresh()
      }, [refresh])

      const edit = async (preset) => {
        try {
          const body = await api(`/export?id=${encodeURIComponent(preset.id)}`)
          setView({ kind: 'edit', preset: body.preset })
        } catch (failure) {
          setState((current) => ({ ...current, error: failure instanceof Error ? failure.message : copy.failed }))
        }
      }

      const remove = async (preset) => {
        try {
          await api(`/presets?id=${encodeURIComponent(preset.id)}`, { method: 'DELETE' })
          await refresh()
        } catch (failure) {
          setState((current) => ({ ...current, error: failure instanceof Error ? failure.message : copy.failed }))
        }
      }

      const exportAll = async () => {
        try {
          const body = await api('/export')
          const text = JSON.stringify(body, null, 2)
          const blob = new Blob([text], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = 'ai-voice-presets.json'
          anchor.click()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        } catch (failure) {
          setState((current) => ({ ...current, error: failure instanceof Error ? failure.message : copy.failed }))
        }
      }

      if (view.kind === 'edit' || view.kind === 'import-preview') {
        const initial = view.preset
        const source = view.source === 'generate' ? 'generate' : view.kind === 'import-preview' ? 'import' : 'manual'
        return h(PresetEditor, {
          copy,
          initial,
          source,
          onCancel: () => setView({ kind: 'list' }),
          onSaved: async () => {
            setView({ kind: 'list' })
            await refresh()
          },
        })
      }

      return h(
        'div',
        { style: styles.page },
        h('div', { style: styles.hint }, copy.sectionDescription),
        h(
          'div',
          { style: styles.toolbar },
          h(
            'button',
            {
              type: 'button',
              style: styles.primary,
              onClick: () =>
                 setView({ kind: 'edit', preset: { name: '', pairs: [{ user: '', assistant: '', thinking: '' }], handoffUser: '' } }),
            },
            copy.create,
          ),
          h('button', { type: 'button', style: styles.button, onClick: () => setView({ kind: 'import' }) }, copy.importAction),
          h('button', { type: 'button', style: styles.button, onClick: () => setView({ kind: 'generate' }) }, copy.generate),
          h('button', { type: 'button', style: styles.button, onClick: () => void exportAll() }, copy.exportAction),
        ),
        state.broken !== null ? h('div', { style: styles.error }, state.broken) : null,
        state.error.length > 0 ? h('div', { style: styles.error }, state.error) : null,
        state.loading
          ? h('div', { style: styles.hint }, copy.loading)
          : state.presets.length === 0
            ? h('div', { style: styles.hint }, copy.empty)
            : state.presets.map((preset) =>
                h(PresetRow, {
                  key: preset.id,
                  preset,
                  copy,
                  onEdit: (target) => void edit(target),
                  onRemove: (target) => void remove(target),
                }),
              ),
        state.file.length > 0 ? h('div', { style: styles.metaLine }, state.file) : null,
        view.kind === 'generate'
          ? h(GeneratePanel, {
              copy,
              onCancel: () => setView({ kind: 'list' }),
              onAdopt: (preset) => setView({ kind: 'edit', source: 'generate', preset }),
            })
          : null,
        view.kind === 'import'
          ? h(ImportPanel, {
              copy,
              onCancel: () => setView({ kind: 'list' }),
              onPreview: (preview, warnings) =>
                setView({
                  kind: 'import-preview',
                  preset: {
                    id: preview.id,
                    name: preview.name,
                    pairs: preview.pairs,
                    handoffUser: preview.handoffUser ?? '',
                    origin: 'manual',
                    warnings,
                  },
                }),
            })
          : null,
      )
    }

    /** The composer entry: insert one preset, then show progress. */
    function ComposerEntry(props) {
      const copy = strings()
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const [presets, setPresets] = React.useState([])
      const [selected, setSelected] = React.useState('')
      const [task, setTask] = React.useState(null)
      const [error, setError] = React.useState('')
      const [open, setOpen] = React.useState(false)

      const refreshTask = React.useCallback(async () => {
        if (sessionId.length === 0) return
        try {
          const body = await api(`/task?sessionId=${encodeURIComponent(sessionId)}`)
          setTask(body.task ?? null)
        } catch {
          // Progress is advisory; a failed poll must not break the composer.
        }
      }, [sessionId])

      React.useEffect(() => {
        void refreshTask()
      }, [refreshTask])

      React.useEffect(() => {
        if (!open) return undefined
        let live = true
        api('/presets')
          .then((body) => {
            if (live) setPresets(body.presets ?? [])
          })
          .catch(() => {})
        return () => {
          live = false
        }
      }, [open])

      const running = task !== null && task.state === 'running'
      React.useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => void refreshTask(), 1000)
        return () => clearInterval(timer)
      }, [running, refreshTask])

      const insert = async () => {
        if (running) return
        if (sessionId.length === 0) {
          setError(copy.noSession)
          return
        }
        if (selected.length === 0) {
          setError(copy.noPreset)
          return
        }
        setError('')
        try {
          const body = await api('/task', {
            method: 'POST',
            body: JSON.stringify({ sessionId, presetId: selected }),
          })
          setTask(body.task ?? null)
          setOpen(false)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : copy.failed)
        }
      }

      const cancel = async () => {
        try {
          const body = await api(`/task?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
          setTask(body.task ?? null)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : copy.failed)
        }
      }

      const dismiss = async () => {
        try {
          await api(`/task?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
        } catch {
          // Dismissing best-effort only.
        }
        setTask(null)
      }

      if (task !== null) {
        const finished = task.state !== 'running'
        const label = running
          ? `${copy.running} ${Math.min(task.done + 1, task.total)}/${task.total}`
          : task.state === 'done'
            ? `${copy.done} ${task.total}/${task.total}`
            : task.state === 'cancelled'
              ? `${copy.cancelled} ${task.done}/${task.total}`
              : `${copy.failedState} ${task.done}/${task.total}`
        return h(
          'div',
          { style: styles.panel },
          h(
            'div',
            { style: styles.badge },
            h('span', null, `${label} · ${task.presetName}`),
            finished
              ? h('button', { type: 'button', style: styles.button, onClick: () => void dismiss() }, copy.dismiss)
              : h('button', { type: 'button', style: styles.button, onClick: () => void cancel() }, copy.cancel),
          ),
          task.error !== null && task.error !== undefined
            ? h('div', { style: styles.error }, String(task.error))
            : null,
        )
      }

      if (!open) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h(
            'button',
            {
              type: 'button',
              style: styles.trigger,
              onClick: () => setOpen(true),
              title: copy.sectionTitle,
              'aria-label': copy.sectionTitle,
            },
            h('span', { 'aria-hidden': true, style: { fontSize: '15px', lineHeight: 1 } }, '⌘'),
          ),
          error.length > 0 ? h('div', { style: styles.error }, error) : null,
        )
      }

      return h(
        'div',
        { style: styles.panel },
        h(
          'select',
          {
            style: { ...styles.input, width: 'auto' },
            value: selected,
            onChange: (event) => setSelected(event.target.value),
          },
          h('option', { value: '', style: styles.option }, copy.pickPreset),
          presets.map((preset) =>
            h('option', { key: preset.id, value: preset.id, style: styles.option }, `${preset.name} (${preset.pairCount})`),
          ),
        ),
        h('div', { style: styles.metaLine }, copy.requirement),
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
        h(
          'div',
          { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
          h('button', { type: 'button', style: styles.button, onClick: () => setOpen(false) }, copy.cancel),
          h('button', { type: 'button', style: styles.primary, onClick: () => void insert() }, copy.insert),
        ),
      )
    }

    /** Icon used by the settings navigation list. */
    function SettingsIcon() {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M4 5h16v11H8l-4 4z',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M8 9h8M8 12.5h5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'ai-voice-preset',
              order: 40,
              label: () => strings().sectionTitle,
            },
            PresetsPage,
          ),
        )
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: 'ai-voice-preset',
              order: 40,
            },
            SettingsIcon,
          ),
        )
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'ai-voice-preset',
              order: 40,
              label: () => strings().sectionTitle,
            },
            ComposerEntry,
          ),
        )
      },
    }
  },
})
