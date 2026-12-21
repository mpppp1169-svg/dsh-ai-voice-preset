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
        exportAction: 'Export all',
        exportOne: 'Export',
        pickFile: 'Choose file',
        batchTitle: 'Ready to import {n} presets',
        batchHint: 'Every preset in this file will be added to your library; presets with the same id are updated.',
        importAll: 'Import all',
        importing: 'Importing…',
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
        importHint: 'JSON accepts a preset object, an exported file (one preset or a whole-library bundle), or [{user, assistant, thinking?}]; thinking is optional. Choose the exported .json file to load it, or paste JSON / plain text. Plain text uses 用户:/助手: style prefixes; ambiguous lines are reported, never guessed.',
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
        pairLabel: 'Pair',
        userImages: 'User images',
        addImage: 'Add image',
        replaceImage: 'Replace image',
        uploadImage: 'Upload image',
        uploadingImage: 'Uploading…',
        removeImage: 'Remove image',
        imageBlock: 'Image block',
        imageMissing: 'No image uploaded yet. Upload one before saving.',
        imageLoadFailed: 'Could not load the thumbnail. Check that this attachment still exists.',
        imageRefMissing: 'Image attachment reference is missing or invalid.',
        imageUploadFailed: 'Image upload failed: {message}',
        steps: 'Steps',
        step: 'Step',
        addStep: 'Add step',
        removeStep: 'Remove step',
        blocks: 'Blocks',
        noBlocks: 'No blocks in this step yet.',
        noPairs: 'No pairs yet.',
        addReasoning: 'Add reasoning',
        addText: 'Add text',
        addImageBlock: 'Add image',
        addToolCall: 'Add tool call',
        reasoningBlock: 'Reasoning',
        textBlock: 'Text',
        toolCallBlock: 'Tool call',
        moveUp: 'Move up',
        moveDown: 'Move down',
        removeBlock: 'Remove block',
        textBlockHint: 'Stored verbatim: fenced code blocks and Markdown https images stay as written.',
        toolId: 'Tool call id',
        toolName: 'Tool name',
        toolArguments: 'Arguments (raw string)',
        toolArgumentsHint: 'Stored verbatim. Kept as text even when it is not valid JSON.',
        toolResult: 'Result',
        toolIsError: 'Result isError',
        toolResultContent: 'Result content',
        addResultText: 'Add result text',
        addResultImage: 'Add result image',
        removeResultItem: 'Remove',
        toolResultMeta: 'Result meta is preserved unchanged.',
        resultContentEmpty: 'Result content must contain at least one item.',
        invalidName: 'Enter a preset name.',
        invalidPairs: 'Add at least one pair.',
        invalidUser: 'Pair {pair}: user text is empty.',
        invalidUserImage: 'Pair {pair}: a user image attachment reference is missing or invalid.',
        invalidSteps: 'Pair {pair}: add at least one step.',
        emptyStepBlocks: 'Pair {pair}, step {step}: add at least one block.',
        invalidBlockText: 'Pair {pair}, step {step}: {kind} text is empty.',
        invalidImage: 'Pair {pair}, step {step}: upload an image for this image block before saving.',
        invalidToolId: 'Pair {pair}, step {step}: tool call id is empty.',
        invalidToolName: 'Pair {pair}, step {step}: tool name is empty.',
        invalidToolResult: 'Pair {pair}, step {step}: result content must contain at least one item.',
        invalidResultText: 'Pair {pair}, step {step}: tool result text must be a string.',
        invalidResultImage: 'Pair {pair}, step {step}: upload an image for this tool result item before saving.',
        invalidResultContent: 'Pair {pair}, step {step}: result content may only contain text or image items.',
        invalidBlockType: 'Pair {pair}, step {step}: unsupported block type “{type}”.',
        stepNeedsTool: 'Pair {pair}, step {step} is not the last step; add at least one tool call, or remove this step.',
        uploadPending: 'Wait for image uploads to finish before saving.',
        stepsUnit: 'steps',
        reasoningUnit: 'reasoning',
        textBlocksUnit: 'text blocks',
        toolCallsUnit: 'tool calls',
        imagesUnit: 'images',
        userImagesUnit: 'user images',
      },
      zh: {
        sectionTitle: '预制上下文',
        sectionDescription: '把一段写好的用户/助手对话整段注入当前会话，成为真实历史。',
        empty: '还没有预设。新建一个，或导入一段对话。',
        create: '新建预设',
        importAction: '导入',
        exportAction: '导出全部',
        exportOne: '导出',
        pickFile: '选择文件',
        batchTitle: '待导入 {n} 个预设',
        batchHint: '文件里的预设会全部导入预设库；id 相同的预设会被更新。',
        importAll: '全部导入',
        importing: '导入中…',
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
        importHint: 'JSON 可接受预设对象、本插件导出的 .json 文件（单条或整库合集）或 [{user, assistant, thinking?}] 数组，thinking 可选；点「选择文件」可直接载入导出文件，也可粘贴 JSON 或纯文本。纯文本用「用户:/助手:」这类前缀，有歧义的行会提示，不会静默猜。',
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
        pairLabel: '第',
        userImages: '用户图片',
        addImage: '添加图片',
        replaceImage: '更换图片',
        uploadImage: '上传图片',
        uploadingImage: '上传中…',
        removeImage: '删除图片',
        imageBlock: '图片块',
        imageMissing: '还没有上传图片，保存前请先上传。',
        imageLoadFailed: '缩略图加载失败，请确认这个附件仍然存在。',
        imageRefMissing: '图片附件引用缺失或无效。',
        imageUploadFailed: '图片上传失败：{message}',
        steps: '步骤',
        step: '步骤',
        addStep: '加一步',
        removeStep: '删除这一步',
        blocks: '内容块',
        noBlocks: '这一步还没有内容块。',
        noPairs: '还没有消息对。',
        addReasoning: '加思考块',
        addText: '加文本块',
        addImageBlock: '加图片块',
        addToolCall: '加工具调用',
        reasoningBlock: '思考块',
        textBlock: '文本块',
        toolCallBlock: '工具调用',
        moveUp: '上移',
        moveDown: '下移',
        removeBlock: '删除块',
        textBlockHint: '原样保存：可含 ``` 代码围栏与 Markdown https 图片。',
        toolId: '工具调用 id',
        toolName: '工具名',
        toolArguments: '参数（原始字符串）',
        toolArgumentsHint: '原样保存；即使不是合法 JSON 也按文本保留。',
        toolResult: '结果',
        toolIsError: '结果 isError',
        toolResultContent: '结果内容',
        addResultText: '加结果文本',
        addResultImage: '加结果图片',
        removeResultItem: '删除',
        toolResultMeta: '结果 meta 将原样保留。',
        resultContentEmpty: '结果至少需要一块内容。',
        invalidName: '请填写预设名。',
        invalidPairs: '至少要有一对消息。',
        invalidUser: '第 {pair} 对的用户文本为空。',
        invalidUserImage: '第 {pair} 对：用户图片的附件引用缺失或无效。',
        invalidSteps: '第 {pair} 对：至少要有一个步骤。',
        emptyStepBlocks: '第 {pair} 对第 {step} 步还没有内容块，至少加一块。',
        invalidBlockText: '第 {pair} 对第 {step} 步：{kind}文本为空。',
        invalidImage: '第 {pair} 对第 {step} 步：图片块还没有上传附件，保存前请先上传。',
        invalidToolId: '第 {pair} 对第 {step} 步：工具调用 id 为空。',
        invalidToolName: '第 {pair} 对第 {step} 步：工具名为空。',
        invalidToolResult: '第 {pair} 对第 {step} 步：工具结果至少要有一块内容。',
        invalidResultText: '第 {pair} 对第 {step} 步：工具结果文本必须是字符串。',
        invalidResultImage: '第 {pair} 对第 {step} 步：工具结果里的图片还没有上传附件，保存前请先上传。',
        invalidResultContent: '第 {pair} 对第 {step} 步：工具结果内容只允许文本块或图片块。',
        invalidBlockType: '第 {pair} 对第 {step} 步：不支持的内容块类型「{type}」。',
        stepNeedsTool: '第 {pair} 对第 {step} 步不是最后一步，至少加一个工具调用，或删掉这一步。',
        uploadPending: '等图片上传完成再保存。',
        stepsUnit: '步',
        reasoningUnit: '段思考',
        textBlocksUnit: '个文本块',
        toolCallsUnit: '次工具调用',
        imagesUnit: '张图片',
        userImagesUnit: '张用户图',
      },
    }

    /** Resolve copy for the current interface language. */
    function strings() {
      const language = typeof navigator === 'object' && typeof navigator.language === 'string' ? navigator.language : 'en'
      return language.toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en
    }

    /** Safe download name for one preset: drop path separators and Windows-reserved characters. */
    function exportFileName(name) {
      const stem = String(name ?? '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/[. ]+$/g, '')
        .trim()
        .slice(0, 80)
      return `${stem.length > 0 ? stem : 'ai-voice-preset'}.json`
    }

    /** Download already-serializable data as a UTF-8 JSON file. */
    function downloadJson(filename, value) {
      const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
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

    /** Raster image formats accepted by the attachment route. */
    const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'

    let uiSequence = 0

    /** Render-only key for a list node; canonical builders never emit it. */
    function newUiKey(prefix) {
      uiSequence += 1
      return `${prefix}:${uiSequence}`
    }

    function newResultItem(type) {
      return type === 'image'
        ? { _key: newUiKey('result'), type: 'image', attachment: null }
        : { _key: newUiKey('result'), type: 'text', text: '' }
    }

    /** A blank editable block. Image placeholders carry no attachment until uploaded. */
    function newBlock(type) {
      const key = newUiKey('block')
      if (type === 'reasoning') return { _key: key, type: 'reasoning', text: '' }
      if (type === 'text') return { _key: key, type: 'text', text: '' }
      if (type === 'image') return { _key: key, type: 'image', attachment: null }
      return {
        _key: key,
        type: 'tool-call',
        id: '',
        name: '',
        arguments: '',
        result: { content: [newResultItem('text')], isError: false },
      }
    }

    function newStep() {
      return { _key: newUiKey('step'), blocks: [newBlock('text')] }
    }

    function newPair() {
      return { _key: newUiKey('pair'), user: '', userImages: [], steps: [newStep()] }
    }

    /** Clone one tool result for editing while keeping its optional meta value untouched. */
    function decorateResult(result) {
      const source = result !== null && typeof result === 'object' ? result : { content: [], isError: false }
      const content = Array.isArray(source.content) ? source.content : []
      return {
        ...source,
        isError: source.isError === true,
        content: content.map((item) => ({
          ...(item !== null && typeof item === 'object' ? item : {}),
          _key: newUiKey('result'),
        })),
      }
    }

    /** Add render-only keys to a copied canonical block; payload values are not normalized here. */
    function decorateBlock(source) {
      const raw = source !== null && typeof source === 'object' ? source : {}
      const key = newUiKey('block')
      if (raw.type === 'tool-call') return { ...raw, _key: key, result: decorateResult(raw.result) }
      return { ...raw, _key: key }
    }

    /** Editor state for canonical (or newly templated) pairs. The draft keeps raw temporary input. */
    function prepareDraft(preset) {
      const source = preset !== null && typeof preset === 'object' ? preset : {}
      const pairs = Array.isArray(source.pairs) ? source.pairs : []
      return {
        ...source,
        pairs: pairs.map((pair) => {
          const raw = pair !== null && typeof pair === 'object' ? pair : {}
          const steps = Array.isArray(raw.steps) ? raw.steps : []
          return {
            ...raw,
            _key: newUiKey('pair'),
            user: typeof raw.user === 'string' ? raw.user : '',
            userImages: Array.isArray(raw.userImages) ? raw.userImages : [],
            steps: steps.map((step) => ({
              _key: newUiKey('step'),
              blocks: (Array.isArray(step?.blocks) ? step.blocks : []).map(decorateBlock),
            })),
          }
        }),
      }
    }

    /**
     * Apply an upload result to the latest draft by render-only keys. A slow upload therefore
     * attaches to its original image slot without overwriting edits or reorders made meanwhile.
     */
    function applyAttachmentUpload(draft, target, ref) {
      if (draft === null || typeof draft !== 'object' || target === null || typeof target !== 'object') return draft
      let changed = false
      const pairs = (Array.isArray(draft.pairs) ? draft.pairs : []).map((pair) => {
        if (target.kind === 'userImage') {
          if (pair?._key !== target.pairKey) return pair
          changed = true
          return { ...pair, userImages: [...(Array.isArray(pair.userImages) ? pair.userImages : []), ref] }
        }
        const steps = (Array.isArray(pair?.steps) ? pair.steps : []).map((step) => {
          const blocks = (Array.isArray(step?.blocks) ? step.blocks : []).map((block) => {
            if (block?._key !== target.blockKey) return block
            if (target.kind === 'blockImage') {
              changed = true
              return { ...block, attachment: ref }
            }
            if (target.kind === 'resultImage') {
              const result = block.result !== null && typeof block.result === 'object' ? block.result : {}
              const content = Array.isArray(result.content) ? result.content : []
              return {
                ...block,
                result: {
                  ...result,
                  content: content.map((item) => {
                    if (item?._key !== target.itemKey) return item
                    changed = true
                    return { ...item, attachment: ref }
                  }),
                },
              }
            }
            return block
          })
          return { ...step, blocks }
        })
        return { ...pair, steps }
      })
      return changed ? { ...draft, pairs } : draft
    }

    function hasAttachmentRef(value) {
      return (
        value !== null &&
        typeof value === 'object' &&
        typeof value.attachmentId === 'string' &&
        value.attachmentId.trim().length > 0
      )
    }

    /** Authenticated Host URL for an existing image attachment reference. */
    function assetUrl(ref) {
      return `${BASE}/asset?ref=${encodeURIComponent(JSON.stringify(ref))}`
    }

    function attachmentSummary(ref) {
      const parts = [typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : ref.attachmentId]
      if (typeof ref.mediaType === 'string' && ref.mediaType.length > 0) parts.push(ref.mediaType)
      if (Number.isInteger(ref.width) && Number.isInteger(ref.height)) parts.push(`${ref.width}×${ref.height}`)
      if (typeof ref.bytes === 'number') parts.push(`${ref.bytes} B`)
      return parts.join(' · ')
    }

    /** Read one browser File as a data URL, then let the Host attachment service admit it. */
    async function uploadAsset(file) {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          if (typeof reader.result === 'string' && reader.result.startsWith('data:')) resolve(reader.result)
          else reject(new Error('Could not read the image file'))
        }
        reader.onerror = () => reject(reader.error instanceof Error ? reader.error : new Error('Could not read the image file'))
        reader.readAsDataURL(file)
      })
      const body = await api('/assets', { method: 'POST', body: JSON.stringify({ dataUrl }) })
      if (!hasAttachmentRef(body?.ref)) throw new Error('The Host returned no attachment reference')
      return body.ref
    }

    /**
     * Count the canonical character and structure totals for display. During editing the same rules
     * apply to the draft: user, reasoning/text, canonical tool name (trimmed), arguments and result
     * text count as code points; ids, attachment metadata, isError and meta do not.
     */
    function countPairs(pairs) {
      const counts = {
        pairCount: 0,
        stepCount: 0,
        reasoningCount: 0,
        thinkingCount: 0,
        textBlockCount: 0,
        toolCallCount: 0,
        imageCount: 0,
        userImageCount: 0,
        charCount: 0,
      }
      let total = 0
      for (const pair of Array.isArray(pairs) ? pairs : []) {
        if (pair === null || typeof pair !== 'object') continue
        counts.pairCount += 1
        total += charCountOf(pair.user)
        counts.userImageCount += Array.isArray(pair.userImages) ? pair.userImages.length : 0
        const steps = Array.isArray(pair.steps) ? pair.steps : []
        counts.stepCount += steps.length
        for (const step of steps) {
          const blocks = Array.isArray(step?.blocks) ? step.blocks : []
          for (const block of blocks) {
            if (block === null || typeof block !== 'object') continue
            if (block.type === 'reasoning') {
              counts.reasoningCount += 1
              counts.thinkingCount += 1
              total += charCountOf(block.text)
            } else if (block.type === 'text') {
              counts.textBlockCount += 1
              total += charCountOf(block.text)
            } else if (block.type === 'image') {
              counts.imageCount += 1
            } else if (block.type === 'tool-call') {
              counts.toolCallCount += 1
              total += charCountOf(typeof block.name === 'string' ? block.name.trim() : '')
              total += charCountOf(block.arguments)
              const content = Array.isArray(block.result?.content) ? block.result.content : []
              for (const item of content) {
                if (item?.type === 'image') counts.imageCount += 1
                else if (item?.type === 'text') total += charCountOf(item.text)
              }
            }
          }
        }
      }
      counts.charCount = total
      return counts
    }

    /** Summary rows already carry canonical counts; full presets are counted locally. */
    function summaryCounts(preset) {
      const source = preset !== null && typeof preset === 'object' ? preset : {}
      const counts = countPairs(Array.isArray(source.pairs) ? source.pairs : [])
      for (const key of Object.keys(counts)) {
        if (typeof source[key] === 'number' && Number.isFinite(source[key])) counts[key] = source[key]
      }
      return counts
    }

    function formatCountsLine(counts, copy) {
      return [
        `${counts.pairCount ?? 0} ${copy.pairsUnit}`,
        `${counts.stepCount ?? 0} ${copy.stepsUnit}`,
        `${counts.reasoningCount ?? 0} ${copy.reasoningUnit}`,
        `${counts.textBlockCount ?? 0} ${copy.textBlocksUnit}`,
        `${counts.toolCallCount ?? 0} ${copy.toolCallsUnit}`,
        `${counts.imageCount ?? 0} ${copy.imagesUnit}`,
        `${counts.userImageCount ?? 0} ${copy.userImagesUnit}`,
        `${counts.charCount ?? 0} ${copy.charsUnit}`,
      ].join(' · ')
    }

    /**
     * Validate the editable draft and build the canonical pairs sent to the Host.
     * A failed check returns a localized message and never changes the draft; no block is dropped.
     */
    function buildCanonicalPairs(pairs, copy) {
      const fail = (error) => ({ ok: false, error })
      const list = Array.isArray(pairs) ? pairs : []
      if (list.length === 0) return fail(copy.invalidPairs)
      const out = []
      for (let pairIndex = 0; pairIndex < list.length; pairIndex += 1) {
        const pair = list[pairIndex] !== null && typeof list[pairIndex] === 'object' ? list[pairIndex] : {}
        const pairLabel = pairIndex + 1
        const user = typeof pair.user === 'string' ? pair.user : ''
        if (user.trim().length === 0) return fail(format(copy.invalidUser, { pair: pairLabel }))
        const userImages = Array.isArray(pair.userImages) ? pair.userImages : []
        for (const image of userImages) {
          if (!hasAttachmentRef(image)) return fail(format(copy.invalidUserImage, { pair: pairLabel }))
        }
        const steps = Array.isArray(pair.steps) ? pair.steps : []
        if (steps.length === 0) return fail(format(copy.invalidSteps, { pair: pairLabel }))
        const outSteps = []
        for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
          const step = steps[stepIndex] !== null && typeof steps[stepIndex] === 'object' ? steps[stepIndex] : {}
          const stepLabel = stepIndex + 1
          const blocks = Array.isArray(step.blocks) ? step.blocks : []
          if (blocks.length === 0) {
            return fail(format(copy.emptyStepBlocks, { pair: pairLabel, step: stepLabel }))
          }
          if (stepIndex < steps.length - 1 && !blocks.some((block) => block?.type === 'tool-call')) {
            return fail(format(copy.stepNeedsTool, { pair: pairLabel, step: stepLabel }))
          }
          const outBlocks = []
          for (const block of blocks) {
            const value = block !== null && typeof block === 'object' ? block : {}
            if (value.type === 'reasoning' || value.type === 'text') {
              const text = typeof value.text === 'string' ? value.text : ''
              if (text.trim().length === 0) {
                return fail(format(copy.invalidBlockText, {
                  pair: pairLabel,
                  step: stepLabel,
                  kind: value.type === 'reasoning' ? copy.reasoningBlock : copy.textBlock,
                }))
              }
              outBlocks.push({ type: value.type, text })
            } else if (value.type === 'image') {
              if (!hasAttachmentRef(value.attachment)) {
                return fail(format(copy.invalidImage, { pair: pairLabel, step: stepLabel }))
              }
              outBlocks.push({ type: 'image', attachment: value.attachment })
            } else if (value.type === 'tool-call') {
              const id = typeof value.id === 'string' ? value.id.trim() : ''
              const name = typeof value.name === 'string' ? value.name.trim() : ''
              if (id.length === 0) return fail(format(copy.invalidToolId, { pair: pairLabel, step: stepLabel }))
              if (name.length === 0) return fail(format(copy.invalidToolName, { pair: pairLabel, step: stepLabel }))
              const args = typeof value.arguments === 'string' ? value.arguments : ''
              const rawResult = value.result !== null && typeof value.result === 'object' ? value.result : {}
              const content = Array.isArray(rawResult.content) ? rawResult.content : []
              if (content.length === 0) {
                return fail(format(copy.invalidToolResult, { pair: pairLabel, step: stepLabel }))
              }
              const outContent = []
              for (const item of content) {
                if (item?.type === 'text') {
                  // Result text is raw string content: unlike a reasoning/text block it may be empty.
                  if (typeof item.text !== 'string') {
                    return fail(format(copy.invalidResultText, { pair: pairLabel, step: stepLabel }))
                  }
                  outContent.push({ type: 'text', text: item.text })
                } else if (item?.type === 'image') {
                  if (!hasAttachmentRef(item.attachment)) {
                    return fail(format(copy.invalidResultImage, { pair: pairLabel, step: stepLabel }))
                  }
                  outContent.push({ type: 'image', attachment: item.attachment })
                } else {
                  return fail(format(copy.invalidResultContent, { pair: pairLabel, step: stepLabel }))
                }
              }
              const result = { content: outContent, isError: rawResult.isError === true }
              if (Object.prototype.hasOwnProperty.call(rawResult, 'meta')) result.meta = rawResult.meta
              outBlocks.push({ type: 'tool-call', id, name, arguments: args, result })
            } else {
              return fail(format(copy.invalidBlockType, {
                pair: pairLabel,
                step: stepLabel,
                type: typeof value.type === 'string' ? value.type : String(value.type),
              }))
            }
          }
          outSteps.push({ blocks: outBlocks })
        }
        out.push({ user, userImages: userImages.slice(), steps: outSteps })
      }
      return { ok: true, pairs: out }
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

    styles.column = { display: 'flex', flexDirection: 'column', gap: '8px' }
    styles.columnTight = { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }
    styles.inline = { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }
    styles.smallButton = { ...styles.button, padding: '2px 8px', fontSize: '11px', lineHeight: '16px' }
    styles.nestedCard = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '10px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: '10px',
      background: 'var(--dsw-alias-bg-layer-1)',
    }
    styles.stepCard = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: '8px',
      background: 'var(--dsw-alias-bg-base)',
    }
    styles.blockCard = {
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      padding: '8px',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
    }
    styles.blockHeader = { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }
    styles.blockTitle = { fontSize: '12px', lineHeight: '18px', fontWeight: 600, flex: 1, minWidth: 0 }
    styles.thumb = {
      display: 'block',
      width: '96px',
      height: '96px',
      objectFit: 'contain',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-base)',
    }
    styles.thumbSmall = { ...styles.thumb, width: '64px', height: '64px' }
    styles.assetBox = { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }
    styles.readonlyBlock = { ...styles.readonly, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }

    /** Two-argument input row used by the editor. */
    function Field(props) {
      return h('label', { style: styles.field }, h('span', { style: styles.label }, props.label), props.children)
    }

    /** One preset row in the list: canonical counts from the Host summary. */
    function PresetRow(props) {
      const { preset, copy } = props
      const counts = summaryCounts(preset)
      const mode = preset.mode === 'open' ? copy.openMode : copy.closedMode
      return h(
        'div',
        { style: styles.row },
        h(
          'div',
          { style: styles.rowMain },
          h('span', { style: styles.rowTitle }, preset.name),
          h('span', { style: styles.rowMeta }, formatCountsLine(counts, copy)),
          h(
            'span',
            { style: styles.rowMeta },
            `${mode} · ${preset.origin === 'generated' ? copy.generated : copy.manual}`,
          ),
          h('span', { style: styles.rowMeta }, `${preset.firstUserLine} / ${preset.firstAssistantLine}`),
        ),
        h('button', { type: 'button', style: styles.button, onClick: () => props.onExport(preset) }, copy.exportOne),
        h('button', { type: 'button', style: styles.button, onClick: () => props.onEdit(preset) }, copy.edit),
        h('button', { type: 'button', style: styles.button, onClick: () => props.onRemove(preset) }, copy.remove),
      )
    }

    /** Thumbnail for an existing attachment reference, served by the plugin's own asset route. */
    function AssetThumb(props) {
      const { attachment, copy, small = false } = props
      const [broken, setBroken] = React.useState(false)
      React.useEffect(() => {
        setBroken(false)
      }, [attachment])
      if (!hasAttachmentRef(attachment)) return h('div', { style: styles.error }, copy.imageRefMissing)
      const label = typeof attachment.name === 'string' && attachment.name.length > 0 ? attachment.name : attachment.attachmentId
      return h(
        'div',
        { style: styles.assetBox },
        broken
          ? h('div', { style: styles.error }, copy.imageLoadFailed)
          : h('img', {
              src: assetUrl(attachment),
              alt: label,
              title: label,
              style: small ? styles.thumbSmall : styles.thumb,
              onError: () => setBroken(true),
            }),
        h('div', { style: styles.metaLine }, attachmentSummary(attachment)),
      )
    }

    /** Hidden file chooser: FileReader data URL → POST /assets → canonical attachment ref. */
    function ImageUploadButton(props) {
      const { copy, label, onUploaded, onStart, onEnd, disabled = false } = props
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const choose = async (event) => {
        const input = event.target
        const file = input.files && input.files[0]
        if (!file) return
        setBusy(true)
        setError('')
        if (onStart) onStart()
        try {
          const ref = await uploadAsset(file)
          onUploaded(ref)
        } catch (failure) {
          setError(format(copy.imageUploadFailed, { message: failure instanceof Error ? failure.message : copy.failed }))
        } finally {
          if (onEnd) onEnd()
          setBusy(false)
          input.value = ''
        }
      }
      const blocked = busy || disabled
      return h(
        'div',
        { style: styles.columnTight },
        h(
          'label',
          {
            style: {
              ...styles.button,
              opacity: blocked ? 0.55 : 1,
              cursor: blocked ? 'default' : 'pointer',
            },
          },
          busy ? copy.uploadingImage : label,
          h('input', {
            type: 'file',
            accept: IMAGE_ACCEPT,
            disabled: blocked,
            style: { display: 'none' },
            onChange: (event) => void choose(event),
          }),
        ),
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
      )
    }

    function blockTypeLabel(type, copy) {
      if (type === 'reasoning') return copy.reasoningBlock
      if (type === 'text') return copy.textBlock
      if (type === 'image') return copy.imageBlock
      if (type === 'tool-call') return copy.toolCallBlock
      return String(type)
    }

    /** Edit one block. Updates spread the original block/result so optional result.meta survives every field change. */
    function BlockEditor(props) {
      const { block, index, count, copy, onChange, onMove, onRemove, onUpload, onUploadStart, onUploadEnd } = props
      const value = block !== null && typeof block === 'object' ? block : {}
      const type = value.type
      const disabledUp = index === 0
      const disabledDown = index === count - 1
      const moveStyle = (disabled) => ({
        ...styles.smallButton,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? 'default' : 'pointer',
      })
      const header = h(
        'div',
        { style: styles.blockHeader },
        h('span', { style: styles.blockTitle }, `${index + 1} · ${blockTypeLabel(type, copy)}`),
        h(
          'button',
          { type: 'button', style: moveStyle(disabledUp), disabled: disabledUp, onClick: () => onMove(index, index - 1) },
          `↑ ${copy.moveUp}`,
        ),
        h(
          'button',
          { type: 'button', style: moveStyle(disabledDown), disabled: disabledDown, onClick: () => onMove(index, index + 1) },
          `↓ ${copy.moveDown}`,
        ),
        h('button', { type: 'button', style: styles.smallButton, onClick: () => onRemove(index) }, copy.removeBlock),
      )

      let body = null
      if (type === 'reasoning' || type === 'text') {
        body = h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, type === 'reasoning' ? copy.reasoningBlock : copy.textBlock),
          h('textarea', {
            style: { ...styles.textarea, minHeight: type === 'text' ? '96px' : '72px' },
            value: typeof value.text === 'string' ? value.text : '',
            spellCheck: false,
            onChange: (event) => onChange({ ...value, text: event.target.value }),
          }),
          type === 'text' ? h('span', { style: styles.metaLine }, copy.textBlockHint) : null,
        )
      } else if (type === 'image') {
        body = h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, copy.imageBlock),
          hasAttachmentRef(value.attachment)
            ? h(AssetThumb, { attachment: value.attachment, copy, small: true })
            : h('div', { style: styles.warn }, copy.imageMissing),
          h(ImageUploadButton, {
            copy,
            label: hasAttachmentRef(value.attachment) ? copy.replaceImage : copy.uploadImage,
            onUploaded: (ref) => onUpload({ kind: 'blockImage', blockKey: value._key }, ref),
            onStart: onUploadStart,
            onEnd: onUploadEnd,
          }),
        )
      } else if (type === 'tool-call') {
        const result = value.result !== null && typeof value.result === 'object' ? value.result : { content: [], isError: false }
        const content = Array.isArray(result.content) ? result.content : []
        const updateResult = (change) => onChange({ ...value, result: { ...result, ...change } })
        const replaceItem = (at, next) => updateResult({ content: content.map((item, i) => (i === at ? next : item)) })
        const removeItem = (at) => updateResult({ content: content.filter((_item, i) => i !== at) })
        body = h(
          React.Fragment,
          null,
          h(
            'div',
            { style: styles.toolbar },
            h(
              Field,
              { label: copy.toolId },
              h('input', {
                style: styles.input,
                value: typeof value.id === 'string' ? value.id : '',
                spellCheck: false,
                onChange: (event) => onChange({ ...value, id: event.target.value }),
              }),
            ),
            h(
              Field,
              { label: copy.toolName },
              h('input', {
                style: styles.input,
                value: typeof value.name === 'string' ? value.name : '',
                spellCheck: false,
                onChange: (event) => onChange({ ...value, name: event.target.value }),
              }),
            ),
          ),
          h(
            'div',
            { style: styles.field },
            h('span', { style: styles.label }, copy.toolArguments),
            h('textarea', {
              style: { ...styles.textarea, minHeight: '92px' },
              value: typeof value.arguments === 'string' ? value.arguments : '',
              spellCheck: false,
              onChange: (event) => onChange({ ...value, arguments: event.target.value }),
            }),
            h('span', { style: styles.metaLine }, copy.toolArgumentsHint),
          ),
          h(
            'div',
            { style: styles.stepCard },
            h(
              'div',
              { style: styles.blockHeader },
              h('span', { style: styles.blockTitle }, copy.toolResult),
              h(
                'label',
                { style: styles.cbRow },
                h('input', {
                  type: 'checkbox',
                  checked: result.isError === true,
                  onChange: (event) => updateResult({ isError: event.target.checked }),
                }),
                h('span', null, copy.toolIsError),
              ),
            ),
            h(
              'div',
              { style: styles.field },
              h('span', { style: styles.label }, copy.toolResultContent),
              content.length === 0 ? h('div', { style: styles.warn }, copy.resultContentEmpty) : null,
              content.map((item, at) => {
                const current = item !== null && typeof item === 'object' ? item : {}
                const isImage = current.type === 'image'
                return h(
                  'div',
                  { key: current._key ?? `${at}`, style: styles.blockCard },
                  h(
                    'div',
                    { style: styles.blockHeader },
                    h('span', { style: styles.label }, `${at + 1} · ${isImage ? copy.imageBlock : copy.textBlock}`),
                    h('button', { type: 'button', style: styles.smallButton, onClick: () => removeItem(at) }, copy.removeResultItem),
                  ),
                  isImage
                    ? h(
                        React.Fragment,
                        null,
                        hasAttachmentRef(current.attachment)
                          ? h(AssetThumb, { attachment: current.attachment, copy, small: true })
                          : h('div', { style: styles.warn }, copy.imageMissing),
                        h(ImageUploadButton, {
                          copy,
                          label: hasAttachmentRef(current.attachment) ? copy.replaceImage : copy.uploadImage,
                          onUploaded: (ref) =>
                            onUpload({ kind: 'resultImage', blockKey: value._key, itemKey: current._key }, ref),
                          onStart: onUploadStart,
                          onEnd: onUploadEnd,
                        }),
                      )
                    : h('textarea', {
                        style: { ...styles.textarea, minHeight: '52px' },
                        value: typeof current.text === 'string' ? current.text : '',
                        spellCheck: false,
                        onChange: (event) => replaceItem(at, { ...current, text: event.target.value }),
                      }),
                )
              }),
            ),
            h(
              'div',
              { style: styles.toolbar },
              h(
                'button',
                {
                  type: 'button',
                  style: styles.smallButton,
                  onClick: () => updateResult({ content: [...content, newResultItem('text')] }),
                },
                copy.addResultText,
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.smallButton,
                  onClick: () => updateResult({ content: [...content, newResultItem('image')] }),
                },
                copy.addResultImage,
              ),
            ),
            Object.prototype.hasOwnProperty.call(result, 'meta')
              ? h('div', { style: styles.metaLine }, copy.toolResultMeta)
              : null,
          ),
        )
      } else {
        body = h('div', { style: styles.error }, format(copy.invalidBlockType, { type: String(type) }))
      }

      return h('div', { style: styles.blockCard }, header, body)
    }

    /** One assistant step and its ordered blocks. */
    function StepEditor(props) {
      const { step, stepIndex, stepCount, pairIndex, copy, onChange, onRemove, onUpload, onUploadStart, onUploadEnd } = props
      const blocks = Array.isArray(step?.blocks) ? step.blocks : []
      const replaceBlocks = (next) => onChange({ ...step, blocks: next })
      const addBlock = (type) => replaceBlocks([...blocks, newBlock(type)])
      const moveBlock = (from, to) => {
        if (to < 0 || to >= blocks.length || from === to) return
        const next = blocks.slice()
        const moved = next[from]
        next[from] = next[to]
        next[to] = moved
        replaceBlocks(next)
      }
      const missingTool = stepIndex < stepCount - 1 && !blocks.some((block) => block?.type === 'tool-call')
      return h(
        'div',
        { style: styles.stepCard },
        h(
          'div',
          { style: styles.blockHeader },
          h('span', { style: styles.blockTitle }, `${copy.step} ${stepIndex + 1}`),
          h('span', { style: styles.metaLine }, `${blocks.length} ${copy.blocks}`),
          h('button', { type: 'button', style: styles.smallButton, onClick: () => onRemove(stepIndex) }, copy.removeStep),
        ),
        h(
          'div',
          { style: { ...styles.field, gap: '4px' } },
          h('span', { style: styles.label }, copy.blocks),
          h(
            'div',
            { style: styles.toolbar },
            h(
              'button',
              { type: 'button', style: styles.smallButton, onClick: () => addBlock('reasoning'), title: copy.addReasoning },
              `+ ${copy.reasoningBlock}`,
            ),
            h(
              'button',
              { type: 'button', style: styles.smallButton, onClick: () => addBlock('text'), title: copy.addText },
              `+ ${copy.textBlock}`,
            ),
            h(
              'button',
              { type: 'button', style: styles.smallButton, onClick: () => addBlock('image'), title: copy.addImageBlock },
              `+ ${copy.imageBlock}`,
            ),
            h(
              'button',
              { type: 'button', style: styles.smallButton, onClick: () => addBlock('tool-call'), title: copy.addToolCall },
              `+ ${copy.toolCallBlock}`,
            ),
          ),
        ),
        blocks.length === 0 ? h('div', { style: styles.metaLine }, copy.noBlocks) : null,
        blocks.map((block, blockIndex) =>
          h(BlockEditor, {
            key: block?._key ?? `${blockIndex}`,
            block,
            index: blockIndex,
            count: blocks.length,
            copy,
            onChange: (next) => {
              const list = blocks.slice()
              list[blockIndex] = next
              replaceBlocks(list)
            },
            onMove: moveBlock,
            onRemove: (at) => replaceBlocks(blocks.filter((_item, i) => i !== at)),
            onUpload,
            onUploadStart,
            onUploadEnd,
          }),
        ),
        missingTool ? h('div', { style: styles.warn }, format(copy.stepNeedsTool, { pair: pairIndex + 1, step: stepIndex + 1 })) : null,
      )
    }

    /** One pair: user text + user images, followed by editable assistant steps. */
    function PairCard(props) {
      const { pair, index, copy, onReplace, onRemove, onUpload, onUploadStart, onUploadEnd } = props
      const userImages = Array.isArray(pair.userImages) ? pair.userImages : []
      const steps = Array.isArray(pair.steps) ? pair.steps : []
      const update = (change) => onReplace({ ...pair, ...change })
      const replaceSteps = (next) => update({ steps: next })
      return h(
        'div',
        { style: styles.nestedCard },
        h(
          'div',
          { style: styles.blockHeader },
          h('span', { style: styles.blockTitle }, format(copy.genPairAt, { n: index + 1 })),
          h('button', { type: 'button', style: styles.smallButton, onClick: () => onRemove(index) }, copy.removePair),
        ),
        h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, copy.user),
          h('textarea', {
            style: styles.textarea,
            value: pair.user,
            spellCheck: false,
            onChange: (event) => update({ user: event.target.value }),
          }),
        ),
        h(
          'div',
          { style: styles.field },
          h('span', { style: styles.label }, copy.userImages),
          userImages.length === 0 ? null : userImages.map((ref, at) =>
            h(
              'div',
              { key: `${hasAttachmentRef(ref) ? ref.attachmentId : 'invalid'}:${at}`, style: styles.blockHeader },
              h(AssetThumb, { attachment: ref, copy, small: true }),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.smallButton,
                  onClick: () => update({ userImages: userImages.filter((_image, i) => i !== at) }),
                },
                copy.removeImage,
              ),
            ),
          ),
          h(ImageUploadButton, {
            copy,
            label: copy.addImage,
            onUploaded: (ref) => onUpload({ kind: 'userImage', pairKey: pair._key }, ref),
            onStart: onUploadStart,
            onEnd: onUploadEnd,
          }),
        ),
        h(
          'div',
          { style: styles.blockHeader },
          h('span', { style: styles.label }, `${copy.steps} · ${steps.length}`),
          h(
            'button',
            { type: 'button', style: styles.smallButton, onClick: () => replaceSteps([...steps, newStep()]) },
            `+ ${copy.addStep}`,
          ),
        ),
        steps.map((step, stepIndex) =>
          h(StepEditor, {
            key: step?._key ?? `${stepIndex}`,
            step,
            stepIndex,
            stepCount: steps.length,
            pairIndex: index,
            copy,
            onChange: (next) => {
              const list = steps.slice()
              list[stepIndex] = next
              replaceSteps(list)
            },
            onRemove: (at) => replaceSteps(steps.filter((_step, i) => i !== at)),
            onUpload,
            onUploadStart,
            onUploadEnd,
          }),
        ),
      )
    }

    /** Structured v2 pair editor: user text/images and assistant steps of typed blocks. */
    function PairEditor(props) {
      const { pairs, copy, onChange, onUpload, onUploadStart, onUploadEnd } = props
      const replacePair = (index, next) => {
        const list = pairs.slice()
        list[index] = next
        onChange(list)
      }
      return h(
        'div',
        { style: styles.column },
        pairs.length === 0 ? h('div', { style: styles.hint }, copy.noPairs) : null,
        pairs.map((pair, index) =>
          h(PairCard, {
            key: pair?._key ?? String(index),
            pair,
            index,
            copy,
            onReplace: (next) => replacePair(index, next),
            onRemove: (at) => onChange(pairs.filter((_entry, i) => i !== at)),
            onUpload,
            onUploadStart,
            onUploadEnd,
          }),
        ),
        h(
          'button',
          {
            type: 'button',
            style: { ...styles.button, alignSelf: 'flex-start' },
            onClick: () => onChange([...pairs, newPair()]),
          },
          copy.addPair,
        ),
      )
    }

    /** The editor for one canonical preset (new, edited, an import preview, or a generated draft). */
    function PresetEditor(props) {
      const { copy, initial, onCancel, onSaved, source } = props
      const [draft, setDraft] = React.useState(() => prepareDraft(initial))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [pendingForce, setPendingForce] = React.useState(false)
      const [pendingUploads, setPendingUploads] = React.useState(0)
      const generated = initial?.origin === 'generated'
      const checks = initial?.checks ?? null
      const hardErrors = Array.isArray(checks?.issues)
        ? checks.issues.filter((issue) => issue.severity === 'error').length
        : 0
      const counts = countPairs(draft.pairs ?? [])

      const patch = (change) => {
        // Any edit invalidates the earlier re-check, so the next save checks again.
        setPendingForce(false)
        setError('')
        setDraft((current) => ({ ...current, ...change }))
      }
      const beginUpload = () => setPendingUploads((current) => current + 1)
      const endUpload = () => setPendingUploads((current) => Math.max(0, current - 1))
      const attachUploaded = (target, ref) => {
        setPendingForce(false)
        setError('')
        setDraft((current) => applyAttachmentUpload(current, target, ref))
      }

      /** Deterministic re-check of the edited canonical draft; it never calls a model. */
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
        if (pendingUploads > 0) {
          setError(copy.uploadPending)
          return
        }
        if (typeof draft.name !== 'string' || draft.name.trim().length === 0) {
          setError(copy.invalidName)
          return
        }
        const built = buildCanonicalPairs(draft.pairs ?? [], copy)
        if (!built.ok) {
          // The message names the exact field; the editable draft stays untouched.
          setError(built.error)
          return
        }
        const pairs = built.pairs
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
        h('div', { style: styles.metaLine }, formatCountsLine(counts, copy)),
        source === 'import'
          ? h('div', { style: styles.metaLine }, draft.warnings ? draft.warnings.join(' / ') : '')
          : null,
        source === 'generate'
          ? h(
              'div',
              { style: styles.metaLine },
              `${copy.genChecks}: ${
                checks !== null && checks.ok === false ? format(copy.genChecksFailed, { n: hardErrors }) : copy.genChecksOk
              }`,
            )
          : null,
        h(PairEditor, {
          pairs: draft.pairs ?? [],
          copy,
          onChange: (pairs) => patch({ pairs }),
          onUpload: attachUploaded,
          onUploadStart: beginUpload,
          onUploadEnd: endUpload,
        }),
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
        error.length > 0 ? h('div', { role: 'alert', style: styles.error }, error) : null,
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

    /** Review a multi-preset export before writing all of it to the store. */
    function BatchImportPanel(props) {
      const { copy, presets, warnings = [], onCancel, onImported } = props
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const commit = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await api('/presets', { method: 'POST', body: JSON.stringify({ presets }) })
          onImported()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : copy.failed)
          setBusy(false)
        }
      }
      return h(
        'div',
        { style: styles.card },
        h('div', { style: styles.label }, format(copy.batchTitle, { n: presets.length })),
        h('div', { style: styles.hint }, copy.batchHint),
        presets.map((preset, index) => {
          const counts = countPairs(Array.isArray(preset?.pairs) ? preset.pairs : [])
          const mode = typeof preset.handoffUser === 'string' && preset.handoffUser.length > 0 ? copy.openMode : copy.closedMode
          return h(
            'div',
            { key: `${preset.id ?? 'preset'}-${index}`, style: styles.row },
            h(
              'div',
              { style: styles.rowMain },
              h('span', { style: styles.rowTitle }, preset.name),
              h('span', { style: styles.rowMeta }, `${formatCountsLine(counts, copy)} · ${mode}`),
            ),
          )
        }),
        warnings.length > 0 ? h('div', { style: styles.hint }, `${copy.warnings}: ${warnings.join(' / ')}`) : null,
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
        h(
          'div',
          { style: { ...styles.toolbar, justifyContent: 'flex-end' } },
          h('button', { type: 'button', style: styles.button, onClick: onCancel, disabled: busy }, copy.cancel),
          h(
            'button',
            { type: 'button', style: styles.primary, disabled: busy, onClick: () => void commit() },
            busy ? copy.importing : copy.importAll,
          ),
        ),
      )
    }

    /** Import panel: choose a file or paste JSON/plain text, preview, then edit/save. */
    function ImportPanel(props) {
      const { copy, onCancel, onResult } = props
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
          h(
            'label',
            { style: { ...styles.button, cursor: busy ? 'default' : 'pointer' } },
            copy.pickFile,
            h('input', {
              type: 'file',
              accept: '.json,application/json',
              disabled: busy,
              style: { display: 'none' },
              onChange: async (event) => {
                const input = event.target
                const file = input.files && input.files[0]
                if (!file) return
                try {
                  const text = await file.text()
                  setFormat('json')
                  setContent(text)
                  setError('')
                } catch (failure) {
                  setError(failure instanceof Error ? failure.message : copy.failed)
                }
                input.value = ''
              },
            }),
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
          placeholder:
            format === 'json'
              ? '{"name": "…", "pairs": [{"user": "…", "userImages": [], "steps": [{"blocks": [{"type": "reasoning", "text": "…"}, {"type": "text", "text": "…"}]}]}]}'
              : '用户: …\n助手: …',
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
                  onResult(body)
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

    /** Read-only canonical block preview for a generation draft. */
    function ReadonlyBlock(props) {
      const { block, index, copy } = props
      const value = block !== null && typeof block === 'object' ? block : {}
      const type = value.type
      if (type === 'reasoning' || type === 'text') {
        return h(
          'div',
          { style: styles.pairBox },
          h('span', { style: styles.label }, `${index + 1} · ${type === 'reasoning' ? copy.reasoningBlock : copy.textBlock}`),
          h('div', { style: styles.readonlyBlock }, typeof value.text === 'string' ? value.text : ''),
        )
      }
      if (type === 'image') {
        return h(
          'div',
          { style: styles.pairBox },
          h('span', { style: styles.label }, `${index + 1} · ${copy.imageBlock}`),
          h(AssetThumb, { attachment: value.attachment, copy, small: true }),
        )
      }
      if (type === 'tool-call') {
        const result = value.result !== null && typeof value.result === 'object' ? value.result : {}
        const content = Array.isArray(result.content) ? result.content : []
        return h(
          'div',
          { style: styles.blockCard },
          h('span', { style: styles.blockTitle }, `${index + 1} · ${copy.toolCallBlock} · ${typeof value.name === 'string' ? value.name : ''}`),
          h('div', { style: styles.metaLine }, `id: ${typeof value.id === 'string' ? value.id : ''}`),
          h('span', { style: styles.label }, copy.toolArguments),
          h('div', { style: styles.readonlyBlock }, typeof value.arguments === 'string' ? value.arguments : ''),
          h('span', { style: styles.label }, `${copy.toolResult} · isError: ${result.isError === true ? 'true' : 'false'}`),
          content.length === 0 ? h('div', { style: styles.metaLine }, copy.resultContentEmpty) : null,
          content.map((item, at) => {
            const current = item !== null && typeof item === 'object' ? item : {}
            return h(
              'div',
              { key: `${at}`, style: styles.pairBox },
              h('span', { style: styles.metaLine }, `${at + 1} · ${current.type === 'image' ? copy.imageBlock : copy.textBlock}`),
              current.type === 'image'
                ? h(AssetThumb, { attachment: current.attachment, copy, small: true })
                : h('div', { style: styles.readonlyBlock }, typeof current.text === 'string' ? current.text : ''),
            )
          }),
          Object.prototype.hasOwnProperty.call(result, 'meta')
            ? h('div', { style: styles.metaLine }, copy.toolResultMeta)
            : null,
        )
      }
      return h('div', { style: styles.warn }, format(copy.invalidBlockType, { type: String(type) }))
    }

    /** Result of one generation: read-only canonical draft, machine checks, card notes, adopt. */
    function GenerateResult(props) {
      const { copy, result, onAdopt } = props
      const [pending, setPending] = React.useState(false)
      const checks = result.checks ?? {}
      const pairs = Array.isArray(result.draft?.pairs) ? result.draft.pairs : []
      const counts = countPairs(pairs)
      const issues = Array.isArray(checks.issues) ? checks.issues : []
      const blocked = checks.ok === false
      const hardErrors = issues.filter((issue) => issue.severity === 'error').length
      const cardWarnings = Array.isArray(result.cardWarnings) ? result.cardWarnings : []
      const handoff = typeof result.draft?.handoffUser === 'string' ? result.draft.handoffUser : ''
      const pairBadge = typeof checks.pairCount === 'number' ? checks.pairCount : counts.pairCount
      const totalBadge = typeof checks.totalChars === 'number' ? checks.totalChars : counts.charCount
      const thinkingBadge = typeof checks.thinkingChars === 'number' ? checks.thinkingChars : 0
      return h(
        'div',
        { style: styles.card },
        h(
          'div',
          { style: styles.toolbar },
          h('span', { style: styles.label }, copy.genResultTitle),
          h('span', { style: styles.badge }, `${pairBadge} ${copy.pairsUnit}`),
          h('span', { style: styles.badge }, `${totalBadge} ${copy.charsUnit}`),
          h('span', { style: styles.badge }, `${thinkingBadge} ${copy.thinkingCharsUnit}`),
          h('span', { style: styles.badge }, format(copy.genElapsed, { ms: result.elapsedMs ?? 0 })),
          h('span', { style: styles.badge }, `${counts.stepCount} ${copy.stepsUnit}`),
          h('span', { style: styles.badge }, `${counts.reasoningCount} ${copy.reasoningUnit}`),
          h('span', { style: styles.badge }, `${counts.textBlockCount} ${copy.textBlocksUnit}`),
          h('span', { style: styles.badge }, `${counts.toolCallCount} ${copy.toolCallsUnit}`),
          h('span', { style: styles.badge }, `${counts.imageCount} ${copy.imagesUnit}`),
          h('span', { style: styles.badge }, `${counts.userImageCount} ${copy.userImagesUnit}`),
        ),
        pairs.map((pair, index) => {
          const steps = Array.isArray(pair?.steps) ? pair.steps : []
          const userImages = Array.isArray(pair?.userImages) ? pair.userImages : []
          return h(
            'div',
            { key: String(index), style: styles.pairBox },
            h('span', { style: styles.label }, `${index + 1} · ${copy.user}`),
            h('div', { style: styles.readonlyBlock }, typeof pair?.user === 'string' ? pair.user : ''),
            userImages.length === 0 ? null : h('span', { style: styles.label }, copy.userImages),
            userImages.map((ref, at) => h(AssetThumb, { key: `user-image:${at}`, attachment: ref, copy, small: true })),
            steps.map((step, stepIndex) => {
              const blocks = Array.isArray(step?.blocks) ? step.blocks : []
              return h(
                'div',
                { key: `step:${stepIndex}`, style: styles.stepCard },
                h('span', { style: styles.label }, `${copy.step} ${stepIndex + 1}`),
                blocks.length === 0 ? h('div', { style: styles.metaLine }, copy.noBlocks) : null,
                blocks.map((block, blockIndex) =>
                  h(ReadonlyBlock, { key: `${stepIndex}:${blockIndex}`, block, index: blockIndex, copy }),
                ),
              )
            }),
          )
        }),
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
          const body = await api(`/presets?id=${encodeURIComponent(preset.id)}`)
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

      const exportOne = async (preset) => {
        try {
          const body = await api(`/export?id=${encodeURIComponent(preset.id)}`)
          downloadJson(exportFileName(body.name), body)
        } catch (failure) {
          setState((current) => ({ ...current, error: failure instanceof Error ? failure.message : copy.failed }))
        }
      }

      const exportAll = async () => {
        try {
          const body = await api('/export')
          downloadJson('ai-voice-presets.json', body)
        } catch (failure) {
          setState((current) => ({ ...current, error: failure instanceof Error ? failure.message : copy.failed }))
        }
      }

      if (view.kind === 'batch-preview') {
        return h(BatchImportPanel, {
          copy,
          presets: view.presets,
          warnings: view.warnings,
          onCancel: () => setView({ kind: 'list' }),
          onImported: async () => {
            setView({ kind: 'list' })
            await refresh()
          },
        })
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
                setView({
                  kind: 'edit',
                  preset: { name: '', origin: 'manual', userVoice: 'generic', pairs: [newPair()], handoffUser: '' },
                }),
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
                  onExport: (target) => void exportOne(target),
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
              onResult: (result) => {
                const missing =
                  result === null || typeof result !== 'object' || !Array.isArray(result.presets) || result.presets.length === 0
                if (missing) {
                  setView({ kind: 'list' })
                  setState((current) => ({ ...current, error: copy.failed }))
                  return
                }
                const warnings = Array.isArray(result.warnings) ? result.warnings : []
                if (result.presets.length === 1) {
                  setView({ kind: 'import-preview', preset: { ...result.presets[0], warnings } })
                  return
                }
                setView({ kind: 'batch-preview', presets: result.presets, warnings })
              },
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
