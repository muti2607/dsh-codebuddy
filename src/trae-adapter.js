/**
 * TRAE（字节）模型适配器：模型目录 + 对话（SOLO 协议）。
 *
 * 与 CodeBuddy 那套腾讯协议完全不同，因此单独一个模块、单独一个 provider：
 *
 *   模型目录：POST https://trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param
 *   对话：    POST https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat
 *
 * 请求头里的 Authorization 是 `Cloud-IDE-JWT <access_token>`（不是 Bearer），
 * 还带一串设备指纹（X-Machine-Id / X-Device-Id / X-App-Id…）。
 *
 * 响应是**自定义 SSE**（不是 OpenAI 的 choices/delta）：
 *
 *   event:output
 *   data:{"response":"<正文增量>","reasoning_content":"<思考增量>","tool_calls":null|[...]}
 *
 *   event:token_usage
 *   data:{"prompt_tokens":21,"completion_tokens":142,...}
 *
 *   event:done
 *   data:{"finish_reason":"stop"}
 *
 *   event:error
 *   data:{"code":1005,"message":"quota exceeded"}
 *
 * 协议细节来自 OFM/channel-pack 的 trae.ts / trae-adapter.ts（已实测过的路由与字段）。
 */

import { createHash } from 'node:crypto'

export const TRAE_PROVIDER = 'trae'
export const TRAE_DISPLAY_NAME = 'TRAE (字节免费)'

const AGENT_HOST = 'https://trae-api-cn.mchost.guru'
const BATCH_MODELS_PATH = '/api/ide/v1/batch_get_detail_param'
const CHAT_PATH = '/api/agent/v3/llm_utils_chat'

export const TRAE_AGENT_HOST = AGENT_HOST
export const TRAE_CHAT_PATH = CHAT_PATH

const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const IDE_VERSION = '0.1.52'
const IDE_VERSION_CODE = '20260811'
const USER_AGENT = 'Trae/0.1.52'

/** 通道优先级：通用通道在前，专用通道在后（与 OFM 一致）。 */
const CHANNEL_PRIORITY = [
  'solo_agent',
  'solo_work_lite',
  'solo_agent_remote',
  'solo_work_remote',
  'solo_agent_lite',
  'chat_v3',
  'builder_v3',
  'solo_coder',
  'solo_design_lite',
  'solo_design_remote',
  'git_ai',
  'code_reviewer',
  'code_review_summary',
  'multimodal',
  'system_diagnosis',
]
const rankOf = (channel) => {
  const i = CHANNEL_PRIORITY.indexOf(channel)
  return i < 0 ? 999 : i
}

/** 目录里列出、但实测不一定都能用的兜底表（远端目录拿不到时用）。 */
const FALLBACK_MODELS = [
  { id: 'glm-5.3', name: 'GLM-5.3', channel: 'solo_agent', contextWindow: 200_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high', 'extra_high'], defaultReasoningEffort: 'high' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', channel: 'solo_agent', contextWindow: 200_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high', 'extra_high'], defaultReasoningEffort: 'high' },
  { id: 'DeepSeek-V4-Pro-Official', name: 'DeepSeek-V4-Pro', channel: 'solo_agent', contextWindow: 200_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high', 'extra_high'], defaultReasoningEffort: 'high' },
  { id: 'kimi-k3', name: 'Kimi-K3', channel: 'solo_agent', contextWindow: 200_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high', 'extra_high'], defaultReasoningEffort: 'high' },
  { id: 'Doubao-Seed-2.1-Pro', name: 'Seed-2.1-Pro-0915', channel: 'solo_agent', contextWindow: 256_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high'], defaultReasoningEffort: 'high' },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', channel: 'solo_agent', contextWindow: 200_000, maxContextWindow: 1_000_000, maxMode: true, reasoningEfforts: ['light', 'high', 'extra_high'], defaultReasoningEffort: 'high' },
]

/** 与 OFM 一致的 Max 模式常量：开启后上下文用 max 档（1M）。 */
const TRAE_MAX_CONTEXT_TOKENS = 1_000_000
const TRAE_MAX_PROMPT_TOKENS = 936_000
const TRAE_MAX_OUTPUT_TOKENS = 64_000
const TRAE_MAX_MODE_TYPE = 1

function readStr(source, key) {
  const v = source && source[key]
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}
function readNum(source, key) {
  const v = source && source[key]
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim())
  return undefined
}
function readBool(source, key) {
  const v = source && source[key]
  if (typeof v === 'boolean') return v
  if (v === 1 || v === 'true') return true
  if (v === 0 || v === 'false') return false
  return undefined
}
function parseJsonObject(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch { return undefined }
}

// ── 请求头（SOLO 协议 + 设备指纹） ──
function deriveRotatingMachineId(baseMachineId, generation) {
  if (!Number.isFinite(generation) || generation <= 0) return baseMachineId
  return createHash('sha256').update(`${baseMachineId}#machine${Math.floor(generation)}`, 'utf8').digest('hex').slice(0, 32)
}

export function traeHeaders(credential, stream, machineIdGeneration = 0) {
  const token = String(credential && credential.access_token || '')
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'X-Ide-Token': token,
    'X-Uid': String(credential && credential.uid || ''),
    'X-App-Id': APP_ID,
    'X-App-Version': 'default',
    'X-Ide-Version': IDE_VERSION,
    'X-Ide-Version-Code': IDE_VERSION_CODE,
    'X-App-Version-Code': IDE_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'macos',
    'X-OS-Version': 'macOS 15.7.4',
    'X-Device-Brand': 'Apple',
    'Request-Traffic-Type': 'prod',
  }
  if (credential && typeof credential.machine_id === 'string' && credential.machine_id.length > 0) {
    headers['X-Machine-Id'] = deriveRotatingMachineId(credential.machine_id, machineIdGeneration)
  }
  if (credential && typeof credential.device_id === 'string' && credential.device_id.length > 0) {
    headers['X-Device-Id'] = credential.device_id
  }
  return headers
}

// ── 模型目录 ──
function parseConfigEntry(entry, channel) {
  const id = readStr(entry, 'config_name') || readStr(entry, 'ConfigName')
  if (!id) return undefined
  const display = entry.display_config ?? entry.DisplayConfig
  const displayRecord = display && typeof display === 'object' ? display : undefined
  const name = displayRecord ? (readStr(displayRecord, 'display_name') || id) : id
  const isCustomModel = displayRecord ? readBool(displayRecord, 'is_custom_model') : undefined
  const isHidden = readBool(entry, 'is_invisible_to_user')
  const isEnabled = readBool(entry, 'config_switch')
  const usage = readStr(entry, 'usage')
  const cw = entry.context_window_tokens ?? entry.ContextWindowTokens
  const ctxDev = cw && typeof cw === 'object' ? (readNum(cw, 'dev') ?? readNum(cw, 'max')) : undefined
  const ctxMax = cw && typeof cw === 'object' ? readNum(cw, 'max') : undefined
  // model_detail_list 里有每个模型的 max_tokens（输出上限）；没有的话不写。
  let maxOutputTokens
  const details = entry.model_detail_list ?? entry.ModelDetailList
  if (Array.isArray(details) && details.length > 0) {
    const items = details.filter((d) => d && typeof d === 'object')
    const preferred = items.find((d) => readStr(d, 'model_name').endsWith('__max'))
    const chosen = preferred || items[0]
    if (chosen) {
      const val = readNum(chosen, 'max_tokens') ?? readNum(chosen, 'MaxTokens')
      if (val !== undefined && val > 0) maxOutputTokens = Math.trunc(val)
    }
  }
  const maxMode = displayRecord ? readBool(displayRecord, 'max_mode') : undefined
  const multimodal = displayRecord ? readBool(displayRecord, 'multimodal') : undefined
  // reasoning_effort_config：options 可能是字符串数组，也可能是对象数组
  const rc = entry.reasoning_effort_config ?? entry.ReasoningEffortConfig
  let reasoningEfforts = []
  let defaultReasoningEffort = ''
  if (rc && typeof rc === 'object') {
    const rawOptions = rc.options ?? rc.Options
    if (Array.isArray(rawOptions)) {
      for (const item of rawOptions) {
        if (typeof item === 'string' && item.trim()) reasoningEfforts.push(item.trim())
        else if (item && typeof item === 'object') {
          const wire = readStr(item, 'openclawLevel') || readStr(item, 'level') || readStr(item, 'Level')
          if (wire.trim()) reasoningEfforts.push(wire.trim())
        }
      }
    }
    defaultReasoningEffort = readStr(rc, 'default_level') || readStr(rc, 'DefaultLevel')
  }
  const creditsRate = readConsumptionRate(entry)

  const out = {
    id,
    name,
    function: channel,
    ...(isCustomModel === undefined ? {} : { isCustomModel }),
    ...(isHidden === undefined ? {} : { isHidden }),
    ...(isEnabled === undefined ? {} : { isEnabled }),
    ...(usage ? { usage } : {}),
    ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(maxMode === undefined ? {} : { maxMode }),
    ...(multimodal === undefined ? {} : { multimodal }),
  }
  if (ctxDev !== undefined && ctxDev > 0) out.contextWindow = Math.trunc(ctxDev)
  if (ctxMax !== undefined && ctxMax > 0) out.maxContextWindow = Math.trunc(ctxMax)
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens
  if (creditsRate !== undefined) out.credits = creditsRate
  return out
}

function readConsumptionRate(entry) {
  const raw = entry.display_contact_config ?? entry.DisplayContactConfig
  const config = parseJsonObject(raw)
  if (!config) return undefined
  const rate = config.consumption_rate ?? config.ConsumptionRate
  if (!rate || typeof rate !== 'object') return undefined
  if (readBool(rate, 'enable') === false) return undefined
  const data = rate.data ?? rate.Data
  if (!data || typeof data !== 'object') return undefined
  const value = readNum(data, 'rate')
  return value !== undefined && value >= 0 ? value : undefined
}

/**
 * 解析 batch_get_detail_param 的响应 → 去重后的模型列表。
 * 同一模型出现在多个通道时优先「通用通道」；两边都能调思考档位时优先带档位的。
 */
export function parseTraeModelList(body) {
  const groups = body && (body.function_configs ?? body.FunctionConfigs)
  if (!Array.isArray(groups)) return []
  const byId = new Map()
  const chosenRank = new Map()
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const channel = readStr(group, 'function') || readStr(group, 'Function')
    if (!channel || rankOf(channel) >= 999) continue
    const list = group.config_info_list ?? group.ConfigInfoList
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const model = parseConfigEntry(item, channel)
      if (!model) continue
      // 只收对话模型（非 chat_completion 的多半是补全/嵌入之类）
      if (model.usage && model.usage !== 'chat_completion') continue
      if (model.isEnabled === false) continue
      if (model.isHidden === true) continue
      if (model.isCustomModel === true) continue
      const incumbent = byId.get(model.id)
      if (!incumbent) {
        byId.set(model.id, model)
        chosenRank.set(model.id, rankOf(channel))
        continue
      }
      const incumbentEffort = incidentEfforts(incumbent)
      const candidateEffort = incidentEfforts(model)
      if (incumbentEffort && !candidateEffort) continue
      if (incumbentEffort && candidateEffort && rankOf(channel) >= (chosenRank.get(model.id) ?? 0)) continue
      byId.set(model.id, model)
      chosenRank.set(model.id, rankOf(channel))
    }
  }
  // 排序：通用通道在前，通道内保持原顺序（稳定）
  return [...byId.values()].sort((a, b) => rankOf(a.function) - rankOf(b.function))
}

function incidentEfforts(m) {
  return Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length > 0
}

/** 目录拉取：返回模型列表（失败返回 []）。 */
export async function fetchTraeModels(credential, fetcher = fetch) {
  if (!credential || !credential.access_token) return []
  const body = {
    functions: [
      'ui_builder_v2', 'solo_coder', 'chat_v3', 'solo_builder', 'builder_v3', 'builder',
      'chat', 'inline_chat', 'git_ai', 'custom_agent_generation', 'utils',
      'code_reviewer', 'code_review_summary', 'solo_agent', 'solo_agent_remote',
      'solo_work_remote', 'solo_agent_lite', 'solo_work_lite', 'solo_design_lite',
      'solo_design_remote', 'multimodal', 'system_diagnosis',
    ],
    agent_type: '',
    current_config_info: { config_name: '', is_custom_model: false },
    mode_type: 0,
    access_type: 0,
    ab_force_vids: '',
    ab_autotest_advanced_mode: 0,
    show_custom_model: true,
  }
  try {
    const response = await fetcher(`${AGENT_HOST}${BATCH_MODELS_PATH}`, {
      method: 'POST',
      headers: traeHeaders(credential, false),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return []
    const text = await response.text()
    try {
      return parseTraeModelList(JSON.parse(text))
    } catch { return [] }
  } catch {
    return []
  }
}

// ── 消息序列化（与 adapter 的 serializeTraeMessages 等价） ──
function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
}

function normalizeToolArguments(args) {
  if (typeof args !== 'string') return JSON.stringify(args ?? {})
  const trimmed = args.trim()
  if (!trimmed) return '{}'
  try {
    JSON.parse(trimmed)
    return trimmed
  } catch {
    return '{}'
  }
}

/**
 * 把 Harness 的消息数组转成 TRAE/OpenAI 兼容的 wire 格式。
 *
 * 与腾讯渠道的 serializeMessages 不同：TRAE 要求每个 tool-call 都有配对的
 * tool-result，否则上游会报错——所以这里要过滤掉没有配对的调用/结果。
 */
export function serializeTraeMessages(messages, imageUrls = new Map()) {
  const wire = []
  // 先把所有 tool-call id / tool-result id 收集起来做配对
  const callIds = new Set()
  const resultIds = new Set()
  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (message.role === 'assistant' && b.type === 'tool-call' && b.id) callIds.add(String(b.id))
      if (message.role === 'tool' && b.type === 'tool-result' && b.toolCallId) resultIds.add(String(b.toolCallId))
      if (message.role === 'user' && b.type === 'tool-result' && b.toolCallId) resultIds.add(String(b.toolCallId))
    }
    // 有些宿主把 tool 结果放在 message.toolCallId
    if (message.role === 'tool' && message.toolCallId) resultIds.add(String(message.toolCallId))
  }
  const keepCallIds = new Set([...callIds].filter((id) => resultIds.has(id)))
  const keepResultIds = new Set([...resultIds].filter((id) => callIds.has(id)))

  let pendingToolImages = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    wire.push({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, ...pendingToolImages] })
    pendingToolImages = []
  }

  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue
    const blocks = Array.isArray(message.content) ? message.content : []

    if (message.role === 'assistant') {
      const toolCalls = blocks
        .filter((b) => b && typeof b === 'object' && b.type === 'tool-call' && keepCallIds.has(String(b.id)))
        .map((b) => ({
          id: String(b.id),
          type: 'function',
          function: {
            name: String(b.name),
            arguments: normalizeToolArguments(b.arguments),
          },
        }))
      const text = contentToText(blocks)
      if (text.trim().length === 0 && toolCalls.length === 0) continue
      flushToolImages()
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    if (message.role === 'system' || message.role === 'developer') {
      const text = contentToText(blocks)
      if (!text.trim()) continue
      flushToolImages()
      wire.push({ role: 'system', content: text })
      continue
    }

    // 注意：TRAE 的 tool-result 是 message.role === 'tool'，结果块在 message.content
    const toolResults = message.role === 'tool'
      ? blocks.filter((b) => b && typeof b === 'object')
      : blocks.filter((b) => b && typeof b === 'object' && b.type === 'tool-result')

    if (message.role === 'tool') {
      const id = String(message.toolCallId || (blocks[0] && blocks[0].toolCallId) || '')
      if (!keepResultIds.has(id)) continue
      flushToolImages()
      wire.push({
        role: 'tool',
        tool_call_id: id,
        content: contentToText(blocks.length > 0 ? blocks : [message.content]),
      })
      continue
    }

    // user
    const parts = []
    let hasImage = false
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) parts.push({ type: 'text', text: b.text })
      else if (b.type === 'image') {
        hasImage = true
        const id = b.attachment && b.attachment.attachmentId
        const url = id === undefined ? undefined : imageUrls.get(String(id))
        parts.push(url === undefined ? { type: 'text', text: '[image unavailable]' } : { type: 'image_url', image_url: { url } })
      }
    }
    const text = contentToText(blocks)
    if (message.role === 'user' && parts.length > 0) {
      flushToolImages()
      wire.push(hasImage ? { role: 'user', content: parts } : { role: 'user', content: text })
    } else if (text.trim().length > 0) {
      flushToolImages()
      wire.push({ role: 'user', content: text })
    }
  }
  flushToolImages()
  return wire
}

// ── 请求体组装（SOLO） ──
function normalizeTools(body) {
  const raw = body.tools
  if (!Array.isArray(raw) || raw.length === 0) return
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const fn = item.function
    if (!fn) continue
    if (fn.parameters && typeof fn.parameters === 'object') fn.parameters = JSON.stringify(fn.parameters)
    out.push(item)
  }
  if (out.length > 0) body.tools = out
  else delete body.tools
}

function normalizeToolChoice(body) {
  const tc = body.tool_choice
  if (tc === undefined) return
  const suppress = () => { delete body.tools; delete body.functions }
  if (typeof tc === 'string') {
    if (tc.toLowerCase().trim() === 'none') {
      delete body.tool_choice
      suppress()
    }
    return
  }
  if (tc && typeof tc === 'object') {
    const typ = typeof tc.type === 'string' ? tc.type.toLowerCase().trim() : ''
    switch (typ) {
      case 'none':
        delete body.tool_choice
        suppress()
        break
      case 'auto':
      case 'required':
        body.tool_choice = typ
        break
      case 'function': {
        const fn = tc.function
        let name = typeof fn?.name === 'string' ? fn.name : ''
        if (!name && typeof tc.name === 'string') name = tc.name
        body.tool_choice = name.trim() || 'auto'
        break
      }
      default:
        delete body.tool_choice
    }
    return
  }
  delete body.tool_choice
}

function traeMaxModeFields(maxContext, outputMax) {
  const context = maxContext > 0 ? maxContext : TRAE_MAX_CONTEXT_TOKENS
  return {
    model_auto_selection: { strategy: 'max', fallback_to_advance_model: null, entitlement_id: null },
    model_selection_strategy: 'max',
    mode_type: TRAE_MAX_MODE_TYPE,
    context_window_size: context,
    prompt_max_tokens: TRAE_MAX_PROMPT_TOKENS,
    max_tokens: outputMax !== undefined && outputMax > 0 ? outputMax : TRAE_MAX_OUTPUT_TOKENS,
  }
}

/**
 * 组装发往 llm_utils_chat 的 body。
 * @param {object} options   适配器收到的选项（model/messages/tools/…）
 * @param {object} meta      当前模型元数据（含 function 通道、maxMode、maxContextWindow…）
 */
export function buildTraeBody(options, meta, imageUrls = new Map()) {
  const body = {
    model: options.model,
    messages: serializeTraeMessages(options.messages, imageUrls).map(transformTraeMessage),
    stream: true,
  }
  // 宿主有时把系统提示单独放在 options.system 里，而不是塞进 messages。
  // TRAE 的请求体里 system 必须作为 messages 的第一条。
  if (typeof options.system === 'string' && options.system.length > 0) {
    body.messages = [{ role: 'system', content: [{ type: 'text', text: options.system }] }, ...body.messages]
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.parameters || {} },
    }))
  }
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.maxTokens) body.max_tokens = options.maxTokens
  if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop
  if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort
  if (meta && meta.maxMode) {
    const outputMax = options.maxTokens && options.maxTokens > 0
      ? options.maxTokens
      : (meta.maxOutputTokens || undefined)
    Object.assign(body, traeMaxModeFields(meta.maxContextWindow || 0, outputMax))
  }
  // 通道由模型元数据决定（同一个模型在不同通道表现不同）
  const channel = meta && meta.function ? meta.function : 'solo_work_lite'
  body.config_name = options.model
  body.function = channel
  normalizeToolChoice(body)
  normalizeTools(body)
  return body
}

/**
 * SOLO 的 LLM 接口要求 messages[].content 必须是**对象数组**，字符串会直接被
 * 拒绝（实测 2026-12-15：`code 4001 bad request: json: cannot unmarshal string
 * into Go struct field LLMRawMessage.messages.content of type
 * []*idecopilot.LLMRawMessageContent`）。同时 assistant 的 tool_calls 用的是
 * `function_call` 而不是 `function`。这两处都要在这里改掉。
 */
function transformTraeMessage(msg) {
  const out = { ...msg }
  if (out.role === 'assistant') {
    const tcs = out.tool_calls
    if (Array.isArray(tcs)) {
      const kept = []
      for (const tc of tcs) {
        if (!tc || typeof tc !== 'object') continue
        const t = { ...tc }
        if (t.function && typeof t.function === 'object') {
          t.function_call = t.function
          delete t.function
        }
        const fc = t.function_call
        if (!fc || typeof fc.name !== 'string' || fc.name.trim().length === 0) continue
        kept.push(t)
      }
      if (kept.length > 0) out.tool_calls = kept
      else delete out.tool_calls
    }
  }
  const content = out.content
  if (typeof content === 'string') {
    out.content = [{ type: 'text', text: content }]
  }
  return out
}

// ── SSE 解析（自定义事件） ──
function normalizeTraeToolCalls(calls) {
  const out = []
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue
    const c = { ...call }
    if (c.function_call && typeof c.function_call === 'object') {
      c.function = { ...c.function_call }
      delete c.function_call
    }
    if (c.function && typeof c.function === 'object') {
      delete c.function.namespace
      delete c.function.partial_arguments
    }
    out.push(c)
  }
  return out
}

export function parseTraeSseEvent(eventName, dataLine) {
  const event = String(eventName || '').trim()
  if (!dataLine) return { event }
  let raw
  try { raw = JSON.parse(dataLine) } catch { return { event } }
  if (raw === null) return { event }
  const ev = { event }
  switch (event) {
    case 'output':
      if (typeof raw.response === 'string') ev.response = raw.response
      if (typeof raw.reasoning_content === 'string') ev.reasoningContent = raw.reasoning_content
      if (raw.tool_calls !== null && raw.tool_calls !== undefined) {
        if (Array.isArray(raw.tool_calls)) ev.toolCalls = normalizeTraeToolCalls(raw.tool_calls)
      }
      break
    case 'token_usage':
      ev.usage = raw
      break
    case 'done':
      if (typeof raw.finish_reason === 'string') ev.finishReason = raw.finish_reason
      break
    case 'error':
      if (typeof raw.code === 'number') ev.errorCode = raw.code
      if (typeof raw.message === 'string') ev.errorMessage = raw.message
      break
  }
  return ev
}

/** 把 SOLO 的 SSE 流转成 Harness 的 StreamChunk 序列。 */
export async function* consumeTraeSse(response, options, startIndex = 0) {
  if (!response.body) throw new Error('trae: 空响应体')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent = ''
  let currentData = ''
  let finishReason = ''
  let streamEnded = false
  let nextIndex = startIndex
  let prose = null            // { kind, index, text }
  const toolBlocks = new Map() // wireIndex → { index, id, name, text, announced }
  const toolOrder = []

  const closeProse = () => {
    if (!prose) return null
    const block = prose
    prose = null
    return {
      type: 'block-end',
      index: block.index,
      block: block.kind === 'reasoning'
        ? { type: 'reasoning', text: block.text }
        : { type: 'text', text: block.text },
    }
  }
  const openProse = (kind) => {
    if (prose && prose.kind === kind) return { block: prose, flush: [] }
    const flush = []
    const closing = closeProse()
    if (closing) flush.push(closing)
    const block = { kind, index: nextIndex++, text: '' }
    prose = block
    flush.push({ type: 'block-start', index: block.index, blockType: kind })
    return { block, flush }
  }

  // 处理一个完整事件
  function* handleEvent(eventName, dataLine) {
    const ev = parseTraeSseEvent(eventName, dataLine)
    if (!ev.event) return
    if (ev.event === 'output') {
      if (ev.reasoningContent) {
        const opened = openProse('reasoning')
        for (const c of opened.flush) yield c
        opened.block.text += ev.reasoningContent
        yield { type: 'reasoning-delta', index: opened.block.index, text: ev.reasoningContent }
      }
      if (ev.response) {
        const opened = openProse('text')
        for (const c of opened.flush) yield c
        opened.block.text += ev.response
        yield { type: 'text-delta', index: opened.block.index, text: ev.response }
      }
      if (Array.isArray(ev.toolCalls)) {
        for (const call of ev.toolCalls) {
          const wireIndex = typeof call.index === 'number' ? call.index : 0
          if (typeof call.id === 'string' && call.id.length > 0) {
            const existing = toolBlocks.get(wireIndex)
            if (existing) existing.id = call.id
          }
          let block = toolBlocks.get(wireIndex)
          if (!block) {
            block = { index: nextIndex++, wireIndex, id: call.id || '', name: '', text: '', announced: false }
            toolBlocks.set(wireIndex, block)
          }
          if (call.id) block.id = String(call.id)
          const fn = call.function || call.function_call || {}
          if (typeof fn.name === 'string' && fn.name.length > 0) block.name = fn.name
          const fragment = typeof fn.arguments === 'string' ? fn.arguments : ''
          block.text += fragment
          // 与腾讯那边一致：参数完整才下发工具块（避免截断的坏 JSON 被执行）
          if (!block.announced && block.name && isCompleteArgs(block.text)) {
            const closing = closeProse()
            if (closing) yield closing
            block.announced = true
            toolOrder.push(block)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: block.id || `call_${wireIndex}`,
              name: block.name,
              argumentsDelta: block.text,
            }
          }
        }
      }
      return
    }
    if (ev.event === 'token_usage') {
      const u = ev.usage || {}
      const promptTokens = Number(u.prompt_tokens) || 0
      const completionTokens = Number(u.completion_tokens) || 0
      const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens) || 0
      const reasoning = Number(u.reasoning_tokens) || 0
      yield {
        type: 'usage',
        usage: {
          inputTokens: Math.max(0, promptTokens - cached),
          outputTokens: completionTokens,
          totalTokens: promptTokens + completionTokens,
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
          ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
        },
      }
      return
    }
    if (ev.event === 'done') {
      if (typeof ev.finishReason === 'string' && ev.finishReason) finishReason = ev.finishReason
      streamEnded = true
      return
    }
    if (ev.event === 'error') {
      if (ev.errorCode !== undefined && ev.errorMessage) {
        const err = new Error(`trae: ${ev.errorMessage}（code ${ev.errorCode}）`)
        err.traeErrorCode = ev.errorCode
        throw err
      }
      return
    }
  }

  try {
    for (;;) {
      if (streamEnded) break
      let result
      try {
        result = await reader.read()
      } catch (error) {
        if (error && (error.name === 'AbortError' || (options && options.signal && options.signal.aborted))) throw error
        // 与腾讯渠道一致：流被掐断时把已经打开的 prose 块闭合，但**不闭合**未完成工具块
        const tail = closeProse()
        if (tail) yield tail
        const err = new Error('trae: 响应流被上游中途断开')
        err.traeInterrupted = true
        err.cause = error
        throw err
      }
      if (result.done) {
        buffer += decoder.decode()
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(result.value, { stream: true })
      }
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (line.trim().length === 0) {
          if (currentEvent || currentData) {
            const ev = currentEvent
            const data = currentData
            currentEvent = ''
            currentData = ''
            yield* handleEvent(ev, data)
            if (streamEnded) break
          }
          continue
        }
        const trimmed = line.trim()
        if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim()
        else if (trimmed.startsWith('data:')) currentData += trimmed.slice(5)
      }
      if (result.done) break
    }
  } finally {
    // 离开流时取消并释放 reader：只在 event:done / 出错时退出而不清理，
    // 未读完的响应体会一直占着 undici 连接（长会话里会越积越多）。
    try { await reader.cancel() } catch { /* ignore */ }
    try { reader.releaseLock() } catch { /* ignore */ }
  }

  // 流结束后补发仍在缓存、参数已完整的工具块
  for (const block of toolBlocks.values()) {
    if (block.announced || !block.name) continue
    const closing = closeProse()
    if (closing) yield closing
    block.announced = true
    toolOrder.push(block)
    yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
    yield {
      type: 'tool-call-delta',
      index: block.index,
      id: block.id || `call_${block.wireIndex}`,
      name: block.name,
      argumentsDelta: block.text,
    }
  }
  for (const block of toolOrder) {
    yield {
      type: 'block-end',
      index: block.index,
      block: {
        type: 'tool-call',
        id: block.id || `call_${block.wireIndex}`,
        name: block.name,
        arguments: isCompleteArgs(block.text) ? normalizeArgsText(block.text) : block.text,
      },
    }
  }
  const closing = closeProse()
  if (closing) yield closing
  const hasTools = toolOrder.length > 0
  const truncated = [...toolBlocks.values()].some((b) => !isCompleteArgs(b.text))
  const reason = finishReason === 'length' || (hasTools && truncated)
    ? { kind: 'max-tokens' }
    : finishReason === 'tool_calls' || hasTools
      ? { kind: 'tool-calls' }
      : { kind: 'stop' }
  yield { type: 'finish', reason }
  void options
}

/** JSON 文本是否是一个完整对象（与 index.js 的 isCompleteArgs 同语义）。 */
export function isCompleteArgs(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (s[0] !== '{' && s[0] !== '[') return false
  try { JSON.parse(s); return true } catch { return false }
}

function normalizeArgsText(text) {
  try { return JSON.stringify(JSON.parse(String(text).trim())) } catch { return String(text) }
}

export { FALLBACK_MODELS as TRAE_FALLBACK_MODELS }
