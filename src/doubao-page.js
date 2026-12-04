/**
 * 注入豆包页面执行的脚本。
 *
 * 为什么必须"在页面里发"：`/chat/completion` 的查询串带 **`a_bogus`** 和
 * **`msToken`** 两个签名参数（实测抓包确认）。它们是混淆模块在运行时算出来的，
 * 没有全局出口（`byted_acrawler` 之类的全局都不存在），在 Node 里无法复刻。
 *
 * 解法不是自己签名，而是**复用应用自己的 SSE 打开器**：页面里那个
 * `(0,w.a)(url, options)` —— 它内部会加签名、带 cookie、解析 SSE。
 * 实测直接调它拿 URL + body，返回 HTTP 200 并推完整事件流。
 *
 * 怎么找到这个打开器：豆包用 rspack 打包，模块表挂在
 * `window.rspackChunkapp_flow_chat` 上。往数组里 push 一个**随机 id** 的假
 * chunk 就能换出 `require`（用 `0` 会撞号失败，实测踩过）。然后按**源码特征**
 * 找模块，不写死 id——id 每次构建都变。
 *
 * 通信：事件通过 CDP `Runtime.addBinding('__dshPush')` 逐条推回 Node。
 */

/** 网页版实测只有这两个对话入口。 */
export const DOUBAO_MODELS = [
  { key: '0', id: 'doubao-fast', name: '豆包 · 快速', effort: 5 },
  { key: '3', id: 'doubao-expert', name: '豆包 · 专家', effort: 4 },
]

/** 豆包主 bot。实测稳定；作为兜底，调用方可以覆盖。 */
const DEFAULT_BOT_ID = '7338286299411103781'

/** 页内运行时的版本号：插件升级后靠它强制重新注入（页面上下文不会自己刷新）。 */
export const DOUBAO_PAGE_VERSION = 4

/**
 * 整段注入页面，**不能引用外部变量**。
 */
export function doubaoPageRuntime() {
  const ENDPOINT = '/chat/completion'
  /** callId → { cancel() } */
  const running = new Map()
  let cached = null

  function push(payload) {
    try { window.__dshPush(JSON.stringify(payload)) } catch { /* 宿主断开就丢弃 */ }
  }

  function getRequire() {
    if (typeof window.__req === 'function') return window.__req
    const chunks = window.rspackChunkapp_flow_chat
    if (!Array.isArray(chunks)) {
      throw new Error('豆包页面还没加载完（找不到打包运行时），请刷新豆包页面后重试')
    }
    let req = null
    // 随机 id：0 会和已有 chunk 撞号，runtime 不会回调我们。
    chunks.push([[Math.floor(Math.random() * 1e9)], {}, function (r) { req = r }])
    if (typeof req !== 'function') throw new Error('无法取得豆包模块加载器')
    window.__req = req
    return req
  }

  /** 按源码特征收集候选模块 id。 */
  function findIds(needle) {
    const out = []
    for (const chunk of window.rspackChunkapp_flow_chat) {
      if (!Array.isArray(chunk) || !chunk[1] || typeof chunk[1] !== 'object') continue
      for (const [id, factory] of Object.entries(chunk[1])) {
        let src = ''
        try { src = String(factory) } catch { continue }
        if (src.includes(needle)) out.push(id)
      }
    }
    return out
  }

  function pickExport(ids, exportName) {
    const req = getRequire()
    for (const id of ids) {
      try {
        const mod = req(id)
        if (mod && typeof mod[exportName] === 'function') return mod
      } catch { /* 有的模块 require 会抛，跳过 */ }
    }
    return null
  }

  /**
   * 找应用自己的 SSE 打开器：形如 `(url, options) => { cancel }`。
   * 判据是源码里有 openInterceptor + onMessage，且某个导出是 2 参函数。
   */
  function findOpener() {
    const req = getRequire()
    const ids = findIds('openInterceptor')
    const candidates = []
    for (const id of ids) {
      let mod
      try { mod = req(id) } catch { continue }
      if (!mod || typeof mod !== 'object') continue
      for (const key of Object.keys(mod)) {
        const fn = mod[key]
        if (typeof fn === 'function' && fn.length === 2) candidates.push({ id, key, fn })
      }
    }
    if (candidates.length === 0) return null
    // 优先选源码里同时带 onMessage 和 cancel 的那个（真正的 SSE 打开器）
    for (const c of candidates) {
      let src = ''
      try { src = String(c.fn) } catch { /* ignore */ }
      if (src.includes('onMessage') && src.includes('cancel')) return c.fn
    }
    return candidates[0].fn
  }

  async function getModules() {
    if (cached) return cached
    const req = getRequire()

    let meta = pickExport(findIds('buildSSERequestMeta'), 'buildSSERequestMeta')
    if (!meta) {
      try { meta = await req.e(382).then(req.bind(req, 'NOr')) } catch { meta = null }
    }
    if (!meta) throw new Error('豆包页面结构已变化：找不到请求元信息构造函数（需要更新插件）')

    let fpMod = pickExport(findIds('getFPForVerifyCenter'), 'getFPForVerifyCenter')
    if (!fpMod) {
      try {
        const fm = await Promise.all([req.e('ct9'), req.e('5n'), req.e('gwc')]).then(req.bind(req, 'Ffm'))
        if (fm && typeof fm.getFPForVerifyCenter === 'function') fpMod = fm
      } catch { fpMod = null }
    }

    const opener = findOpener()
    if (!opener) throw new Error('豆包页面结构已变化：找不到请求打开器（需要更新插件）')

    cached = { meta, fp: fpMod, opener }
    return cached
  }

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2))

  function buildBody(opts) {
    const effort = String(opts.effort == null ? 5 : opts.effort)
    const modelKey = String(opts.modelKey == null ? '0' : opts.modelKey)
    const continuation = opts.conversationId && String(opts.conversationId).trim()

    const clientMeta = {
      bot_id: String(opts.botId || ''),
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 3 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 3 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 3 },
      ],
    }
    if (continuation) {
      clientMeta.conversation_id = String(opts.conversationId)
      clientMeta.last_section_id = String(opts.sectionId || '')
      clientMeta.last_message_index = Number.isSafeInteger(opts.lastMessageIndex) ? opts.lastMessageIndex : null
    } else {
      // 新建会话：这几个字段缺一不可，少了就是 710020202 common invalid param。
      // local_conversation_id 形态也要对：抓包是 local_ + **16 位数字**。
      let digits = ''
      for (let i = 0; i < 16; i += 1) digits += String(Math.floor(Math.random() * 10))
      clientMeta.local_conversation_id = 'local_' + digits
      clientMeta.conversation_id = ''
      clientMeta.last_section_id = ''
      clientMeta.last_message_index = null
    }

    const option = {
      send_message_scene: '', create_time_ms: Date.now(), collect_id: '',
      is_audio: false, answer_with_suggest: false, agent_mode: 2, tts_switch: false,
      need_deep_think: 0, click_clear_context: false, from_suggest: false,
      is_regen: false, is_replace: false, is_from_click_option: false,
      is_from_click_softlink: false, disable_sse_cache: false, select_text_action: '',
      is_select_text: false, resend_for_regen: false, scene_type: 0, unique_key: uuid(),
      start_seq: 0, need_create_conversation: !continuation,
      regen_query_id: [], edit_query_id: [], regen_instruction: '',
      no_replace_for_regen: false, message_from: 0, shared_app_name: '', shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true, is_ai_playground: false, is_old_user: true,
      // 和真实请求逐字段对齐过（多一个 runtime_type 都可能被判 invalid param）
      general_task_param: { server_do_compare: true },
      queue_client_state: { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 },
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [],
      model_config: { model_item_key: modelKey, model_extra_params: {}, reasoning_effort: Number(effort) },
      aggregate_params: {
        mention_skill_list: '[]', mention_plugin_list: '[]', mention_ext: '[{}]',
        conversation_mode: '1', mode_id: '1', model_item_key: modelKey,
        agent_mode: '2', reasoning_effort: effort, provider_id: '',
      },
    }

    if (!continuation) {
      option.conversation_mode = 1
      // 必须是**对象**，不是 JSON 字符串（早先按字符串发过，服务端直接 710020202）
      option.conversation_init_option = { need_ack_conversation: true }
      option.conversation_init_ext = { model_item_key: modelKey, reasoning_effort: effort, mode_id: '1' }
    }

    return {
      client_meta: clientMeta,
      messages: [{
        local_message_id: uuid(),
        message_status: 0,
        content_block: [{
          block_type: 10000,
          content: {
            text_block: { text: String(opts.text || ''), icon_url: '', icon_url_dark: '', summary: '' },
            pc_event_block: '',
          },
          block_id: uuid(), parent_id: '', meta_info: [], extra_info: {}, append_fields: [],
        }],
      }],
      option,
      user_context: [],
      ext: {
        agent_mode: '2',
        use_deep_think: '0',
        sub_conv_firstmet_type: '1',
        general_task_param: JSON.stringify({ server_do_compare: true }),
        collection_id: '',
        is_finish: '1',
        conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
        commerce_credit_config_enable: '0',
      },
    }
  }

  async function start(opts) {
    const callId = String(opts.callId || uuid())
    const echo = !!(opts && opts.echo)
    const emit = (o) => push(Object.assign({ callId }, o))
    /** 已经发射出去的正文：用来在"累积式文本块"和"增量 CHUNK_DELTA"之间去重。 */
    let emitted = ''
    const pushText = (t) => {
      if (!t) return
      emitted += t
      emit({ type: 'text', text: t })
    }

    const emitBlocks = (list) => {
      for (const block of Array.isArray(list) ? list : []) {
        if (!block) continue
        const textBlock = block.content && block.content.text_block
        const text = textBlock && typeof textBlock.text === 'string' ? textBlock.text : ''
        if (!text) continue
        // 文本块是**累积式**的（给全量），而 CHUNK_DELTA 给的是**增量**。
        // 两条通道混在一起时，用 emitted 前缀判断该补多少，避免重复。
        if (text.startsWith(emitted)) pushText(text.slice(emitted.length))
        else pushText(text)
      }
    }
    let settle = null
    let finished = false
    const done = new Promise((resolve) => { settle = resolve })
    const finishOnce = (payload) => {
      if (finished) return
      finished = true
      if (payload) emit(payload)
      if (settle) settle()
    }

    const handle = (event, data) => {
      if (echo) emit({ type: 'echo', event, preview: JSON.stringify(data).slice(0, 200) })
      if (event === 'SSE_HEARTBEAT') return
      if (event === 'CHUNK_DELTA') {
        // 实测：`support_chunk_delta: true` 时，正文的后续增量走这个事件
        // （STREAM_MSG_NOTIFY 只给第一段）。漏掉它 = 回答被截成前两个字。
        const piece = data && typeof data.text === 'string' ? data.text : ''
        if (piece) pushText(piece)
        return
      }
      if (event === 'SSE_ACK') {
        const ack = data && data.ack_client_meta || {}
        const first = Array.isArray(data && data.query_list) ? data.query_list[0] : null
        emit({
          type: 'ack',
          conversationId: ack.conversation_id || null,
          sectionId: ack.section_id || null,
          messageIndex: first && Number.isSafeInteger(first.message_index) ? first.message_index : null,
        })
        return
      }
      if (event === 'FULL_MSG_NOTIFY') {
        const msg = data && data.message || {}
        if (Number.isSafeInteger(msg.index_in_conv)) emit({ type: 'index', index: msg.index_in_conv })
        return
      }
      if (event === 'STREAM_MSG_NOTIFY') {
        emitBlocks(data && data.content && data.content.content_block)
        const meta = data && data.meta
        if (meta && Number.isSafeInteger(meta.index_in_conv)) emit({ type: 'index', index: meta.index_in_conv })
        return
      }
      if (event === 'STREAM_CHUNK') {
        for (const op of Array.isArray(data && data.patch_op) ? data.patch_op : []) {
          const patchValue = op && op.patch_value || {}
          emitBlocks(patchValue.content_block)
          const ext = patchValue.ext || {}
          // 只认 finish_reason_chat 作为"内容结束"。
          // 早先也认 ext.is_finish==='1'，结果正文还在流的时候就被判完成，
          // 用户看到的是被截断的半句话（实测：期望 7391，收到 73）。
          if (ext.finish_reason_chat) return finishOnce({ type: 'done', reason: String(ext.finish_reason_chat) })
        }
        return
      }
      if (event === 'STREAM_ERROR') {
        finishOnce({
          type: 'error',
          code: String(data && data.error_code != null ? data.error_code : 'STREAM_ERROR'),
          message: String(data && data.error_msg || '豆包返回错误'),
        })
      }
    }

    try {
      const mods = await getModules()
      let fp = null
      try { if (mods.fp) fp = await mods.fp.getFPForVerifyCenter() } catch { fp = null }

      const meta = await mods.meta.buildSSERequestMeta(fp ? { scene: 'chatsse', fp } : { scene: 'chatsse' })
      const params = new URLSearchParams(Object.assign({}, meta.params || {}, {
        tz_name: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      }))
      const url = new URL(ENDPOINT + '?' + params.toString(), location.origin).href

      // 关键：用应用自己的打开器，签名（a_bogus / msToken）由它加。
      // 自己 fetch 会因为缺签名被上游判 710020202 common invalid param。
      const instance = mods.opener(url, {
        method: 'POST',
        headers: [['content-type', 'application/json'], ['Agw-Js-Conv', 'str']],
        body: JSON.stringify(buildBody(opts)),
        credentials: 'same-origin',
        openInterceptor: (response) => {
          if (!response || !response.ok) {
            finishOnce({
              type: 'error',
              code: 'HTTP_' + (response && response.status),
              message: '豆包返回 HTTP ' + (response && response.status),
            })
          }
        },
        onMessage: (message) => {
          if (finished || !message) return
          let data = null
          try { data = message.data ? JSON.parse(message.data) : null } catch { data = null }
          handle(message.event, data)
        },
        onError: (error) => {
          finishOnce({ type: 'error', code: 'SSE_ERROR', message: String(error && error.message || error).slice(0, 200) })
        },
        onClose: () => { finishOnce({ type: 'done', reason: 'closed' }) },
      })

      running.set(callId, {
        cancel() {
          try { if (instance && typeof instance.cancel === 'function') instance.cancel() } catch { /* ignore */ }
          finishOnce({ type: 'done', reason: 'cancelled' })
        },
      })

      await done
    } catch (error) {
      finishOnce({ type: 'error', code: 'PAGE_ERROR', message: String(error && error.message || error).slice(0, 300) })
    } finally {
      running.delete(callId)
    }
    return callId
  }

  window.__dshDoubao = {
    version: 4,
    start,
    cancel(callId) {
      const runner = running.get(String(callId))
      if (!runner) return false
      runner.cancel()
      return true
    },
    async probe() {
      const mods = await getModules()
      let fp = null
      try { if (mods.fp) fp = await mods.fp.getFPForVerifyCenter() } catch { /* 取不到不算致命 */ }
      const meta = await mods.meta.buildSSERequestMeta(fp ? { scene: 'chatsse', fp } : { scene: 'chatsse' })
      return { hasFp: !!fp, hasOpener: typeof mods.opener === 'function', aid: (meta.params || {}).aid || null, url: location.href }
    },
    /** 诊断用：导出将要发送的请求体，便于和真实抓包逐字段对拍。 */
    debugBody(opts) { return buildBody(opts || {}) },
  }

  return true
}

export const DOUBAO_PAGE_SOURCE = '(' + doubaoPageRuntime.toString() + ')()'

export { DEFAULT_BOT_ID }
