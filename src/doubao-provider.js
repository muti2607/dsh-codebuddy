/**
 * 豆包（网页版）→ DSH 模型供应商。
 *
 * 这是同一个插件里的**第二个 provider**（`doubao-web`），和 `codebuddy`
 * 并列，互不影响：CodeBuddy 渠道注册失败不会连累它，反过来也一样。
 *
 * 取数链路：DSH → 本模块 → CDP → 用户已登录的豆包页面 → /chat/completion
 * 凭据不出浏览器：我们不读 cookie、不存 token，请求由页面自己发出。
 *
 * 会话续接：豆包是"一条消息 + conversation_id"的模型，不像 OpenAI 那样
 * 每次重发全量历史。所以这里按「会话指纹 → 豆包会话」建映射：
 * 指纹取 system 提示词 + 第一条 user 消息（DSH 同一会话里这两样是稳定的）。
 * 拿不到 conversation_id 时退化成每轮新建会话——会失忆，但不会报错。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

import { findDoubaoPage, portOpen } from './doubao-cdp.js'
import { DOUBAO_PAGE_SOURCE, DOUBAO_MODELS, DEFAULT_BOT_ID, DOUBAO_PAGE_VERSION } from './doubao-page.js'

const PROVIDER = 'doubao-web'
const DISPLAY_NAME = '豆包（网页版）'
const PUSH_BINDING = '__dshPush'

/** 从 DSH 消息里取出纯文本。 */
function textOf(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  const blocks = Array.isArray(message.content) ? message.content : []
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
}

/** 最后一条 user 消息 = 这一轮要发出去的话。 */
function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] && list[i].role === 'user') return textOf(list[i])
  }
  return ''
}

/**
 * 会话指纹。
 *
 * 用 system + 第一条 user 消息，而不是"最后一条"——最后一条每轮都在变，
 * 那样永远匹配不到同一个豆包会话。
 */
export function sessionKeyFor(messages) {  const list = Array.isArray(messages) ? messages : []
  const system = list.filter((m) => m && (m.role === 'system' || m.role === 'developer')).map(textOf).join('\n')
  const firstUser = list.find((m) => m && m.role === 'user')
  const basis = system + '\u0000' + textOf(firstUser)
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24)
}

/** 极简异步队列：把 CDP 推来的事件按顺序交给 generator。 */
function createQueue() {
  const items = []
  let waiter = null
  let ended = false
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w() } }
  return {
    push(value) { items.push(value); wake() },
    end() { ended = true; wake() },
    async next() {
      while (items.length === 0) {
        if (ended) return null
        await new Promise((resolve) => { waiter = resolve })
      }
      return items.shift()
    },
  }
}

/** 找一个能带调试端口的 Chromium 浏览器。 */
function findBrowserExecutable() {
  const candidates = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ]
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p } catch { /* ignore */ }
  }
  return null
}

export function createDoubaoProvider({ cfg = {}, logger } = {}) {
  const options = cfg && typeof cfg === 'object' ? cfg : {}
  const raw = options.doubaoWeb && typeof options.doubaoWeb === 'object' ? options.doubaoWeb : {}
  const port = Number(raw.port) > 0 ? Number(raw.port) : 9333
  const profileDir = String(raw.profile || '').trim()
    || path.join(os.homedir(), '.dsh', 'dsh-doubao-web', 'profile')
  const autoLaunch = raw.autoLaunch !== false

  /** 当前 CDP 连接（复用，断了再重连）。 */
  let conn = null
  /** 会话指纹 → 豆包会话状态。 */
  const sessions = new Map()

  const log = (msg) => logger?.warn?.(`[doubao-web] ${msg}`)

  function launchCommand() {
    const exe = findBrowserExecutable() || '<浏览器路径>'
    return `${exe} --remote-debugging-port=${port} --user-data-dir="${profileDir}" https://www.doubao.com/chat/`
  }

  async function launchBrowser() {
    const exe = findBrowserExecutable()
    if (!exe) return false
    try { fs.mkdirSync(profileDir, { recursive: true }) } catch { /* ignore */ }
    try {
      const child = spawn(exe, [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        'https://www.doubao.com/chat/',
      ], { detached: true, stdio: 'ignore', windowsHide: false })
      child.unref()
      return true
    } catch {
      return false
    }
  }

  /**
   * 确保拿到一个已注入运行时的豆包页面。
   *
   * 注意「页面在但注入丢了」是常态：用户一刷新，页面上下文就重置了。
   * 所以每次调用都检查 `window.__dshDoubao` 是否还在，不在就重新注入。
   */
  async function ensurePage() {
    if (conn) {
      try {
        const alive = await conn.evaluate('1+1')
        if (alive === 2) return await ensureInjected(conn)
      } catch {
        try { conn.close() } catch { /* ignore */ }
        conn = null
      }
    }

    let found = await findDoubaoPage(port)
    if (!found && autoLaunch) {
      const opened = await launchBrowser()
      if (opened) {
        // 浏览器冷启动 + 登录态恢复 + 页面渲染，20 秒是实测比较稳的上限
        for (let i = 0; i < 20 && !found; i += 1) {
          await new Promise((r) => setTimeout(r, 1000))
          found = await findDoubaoPage(port)
        }
      }
    }
    if (!found) {
      const open = await portOpen(port)
      throw new Error(
        '豆包（网页版）通道没连上：' + (open
          ? `端口 ${port} 开着，但没有豆包标签页。请在该窗口打开 https://www.doubao.com/chat/ 并登录。`
          : `浏览器没带调试端口运行。请先执行：\n${launchCommand()}`),
      )
    }

    conn = found.conn
    try { await conn.call('Runtime.enable') } catch { /* 有些版本不需要 */ }
    try { await conn.call('Runtime.addBinding', { name: PUSH_BINDING }) } catch { /* 已存在就忽略 */ }
    return await ensureInjected(conn)
  }

  async function ensureInjected(c) {
    try {
      await c.call('Runtime.addBinding', { name: PUSH_BINDING })
    } catch { /* ignore */ }
    // 版本要核对：页面上下文不会因为插件升级而失效，旧运行时会在页面里
    // 一直活着（实测踩过：改了注入脚本却仍跑旧逻辑，排错排到怀疑人生）。
    const current = await c.evaluate('(window.__dshDoubao && window.__dshDoubao.version) || 0')
    if (current !== DOUBAO_PAGE_VERSION) {
      await c.evaluate(DOUBAO_PAGE_SOURCE)
    }
    const ok = await c.evaluate('typeof window.__dshDoubao === "object" && typeof window.__dshDoubao.start === "function"')
    if (!ok) throw new Error('豆包页面注入失败（页面结构可能已变化）')
    return c
  }

  async function probe() {
    const c = await ensurePage()
    return c.evaluate('window.__dshDoubao.probe()')
  }

  /**
   * 发一轮对话，返回 DSH 的 chunk 序列。
   *
   * @param {{ messages:any[], modelId:string, signal?:AbortSignal, sessionHint?:string }} input
   */
  async function* streamChat(input) {
    const model = DOUBAO_MODELS.find((m) => m.id === input.modelId) || DOUBAO_MODELS[0]
    const text = lastUserText(input.messages)
    if (!text) throw new Error('豆包（网页版）：这一轮没有可发送的文本内容')

    const key = sessionKeyFor(input.messages)
    let state = sessions.get(key) || null

    const c = await ensurePage()
    const attempt = async function* (cont) {
      yield* runOnce(c, {
        text, model,
        conversation: cont ? state : null,
        signal: input.signal,
        onSession(st) {
          if (!st || !st.conversationId) return
          sessions.set(key, st)
          // 防止长期运行无限增长：超了就丢最早的一批
          if (sessions.size > 50) {
            const oldest = sessions.keys().next().value
            if (oldest !== undefined) sessions.delete(oldest)
          }
        },
      })
    }

    try {
      yield* attempt(!!state)
    } catch (error) {
      // 会话失效（豆包那边删了/过期了）：丢掉映射，用新会话重来一次。
      // 只重试这一次，而且只在"确实有旧会话"时才重试。
      if (state && error && (error.doubaoRetryable === true)) {
        log('旧会话不可用，改用新会话重试一次：' + String(error.message).slice(0, 120))
        sessions.delete(key)
        state = null
        yield* attempt(false)
        return
      }
      throw error
    }
  }

  async function* runOnce(c, { text, model, conversation, signal, onSession }) {
    const callId = crypto.randomUUID()
    const queue = createQueue()
    const off = c.on('Runtime.bindingCalled', (params) => {
      if (!params || params.name !== PUSH_BINDING) return
      let payload
      try { payload = JSON.parse(String(params.payload)) } catch { return }
      if (!payload || payload.callId !== callId) return
      queue.push(payload)
    })

    const onAbort = () => {
      try { c.evaluate(`window.__dshDoubao.cancel(${JSON.stringify(callId)})`) } catch { /* ignore */ }
      queue.push({ callId, type: 'done', reason: 'cancelled' })
    }
    if (signal) {
      if (signal.aborted) { off(); throw new Error('豆包（网页版）：请求已取消') }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const payload = {
      callId,
      text,
      modelKey: model.key,
      effort: model.effort,
      botId: DEFAULT_BOT_ID,
      echo: !!raw.echo,
      conversationId: conversation && conversation.conversationId ? conversation.conversationId : '',
      sectionId: conversation && conversation.sectionId ? conversation.sectionId : '',
      lastMessageIndex: conversation && Number.isSafeInteger(conversation.lastMessageIndex)
        ? conversation.lastMessageIndex : null,
    }

    try {
      // 关键：awaitPromise 必须是 false。start() 要等整条流结束才 resolve，
      // 在这里 await 就等于把流式变成一次性返回。
      await c.call('Runtime.evaluate', {
        expression: `window.__dshDoubao.start(${JSON.stringify(payload)})`,
        awaitPromise: false,
        returnByValue: false,
      })

      let index = 0
      let opened = false
      let answer = ''
      /** 会话里见过的最大消息序号：下一轮的 last_message_index 用它。 */
      let maxIndex = null
      const noteIndex = (v) => {
        if (Number.isSafeInteger(v) && (maxIndex === null || v > maxIndex)) maxIndex = v
      }
      let conversationId = payload.conversationId || null
      let sectionId = payload.sectionId || null

      while (true) {
        const evt = await queue.next()
        if (!evt) break
        if (evt.type === 'echo') {
          log(`echo ${evt.event} ${String(evt.preview || '').slice(0, 160)}`)
          continue
        }
        if (evt.type === 'ack') {
          if (evt.conversationId) conversationId = evt.conversationId
          if (evt.sectionId) sectionId = evt.sectionId
          noteIndex(evt.messageIndex)
          continue
        }
        if (evt.type === 'index') {
          noteIndex(evt.index)
          continue
        }
        if (evt.type === 'text') {
          if (!opened) {
            opened = true
            yield { type: 'block-start', index, blockType: 'text' }
          }
          answer += evt.text
          yield { type: 'text-delta', index, text: evt.text }
          continue
        }
        if (evt.type === 'error') {
          const err = new Error(`豆包（网页版）：${evt.message || '上游返回错误'}（code=${evt.code}）`)
          // 会话过期类错误 → 允许上层用新会话重试一次
          if (/710020202|conversation|invalid/i.test(String(evt.message) + String(evt.code))) {
            err.doubaoRetryable = true
          }
          throw err
        }
        if (evt.type === 'done') {
          if (opened) {
            yield { type: 'block-end', index, block: { type: 'text', text: answer } }
          } else {
            // 上游一个字都没给：也要给出一个合法的空块，否则宿主拿不到任何内容
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'block-end', index, block: { type: 'text', text: '' } }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          // 记下这一轮的会话锚点，下一轮用它续接（多轮上下文靠它）。
          if (typeof onSession === 'function') {
            onSession({
              conversationId,
              sectionId,
              lastMessageIndex: Number.isSafeInteger(maxIndex) ? maxIndex : null,
            })
          }
          return
        }
      }
      throw new Error('豆包（网页版）：响应流未给出结束标记就中断了')
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
      off()
    }
  }

  const adapter = {
    providerInfo(provider) {
      const pid = provider || PROVIDER
      return { id: pid, name: pid === PROVIDER ? DISPLAY_NAME : `${DISPLAY_NAME} · ${pid}` }
    },

    providerRetryPolicy() {
      return Object.freeze({
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
        initialDelayMs: 800,
        maxDelayMs: 8000,
        jitterRatio: 0.2,
      })
    },

    imageRequestPricing() { return undefined },

    async listModels(provider) {
      const pid = provider || PROVIDER
      return DOUBAO_MODELS.map((m) => ({
        provider: pid,
        id: m.id,
        name: m.name,
        // 网页版没有可核实的图片输入通道，不谎报
        inputModalities: ['text'],
      }))
    },

    async resolveModel(provider, model) {
      const meta = DOUBAO_MODELS.find((m) => m.id === model) || DOUBAO_MODELS[0]
      return {
        provider: provider || PROVIDER,
        id: meta.id,
        name: meta.name,
        inputModalities: ['text'],
        context: { contextWindow: 256_000 },
        defaultMaxTokens: 8_192,
      }
    },

    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model, signal)
      return { model: resolved, stream: (opts) => streamChat({ ...opts, modelId: resolved.id }) }
    },

    async *stream(options) {
      yield* streamChat({ messages: options.messages, modelId: options.model, signal: options.signal })
    },
  }

  return {
    providerId: PROVIDER,
    displayName: DISPLAY_NAME,
    adapter,
    probe,
    launchCommand,
    /** 诊断用：看某组消息当前对应哪个豆包会话（只读）。 */
    peekSession(messages) { return sessions.get(sessionKeyFor(messages)) || null },
    dispose() {
      try { if (conn) conn.close() } catch { /* ignore */ }
      conn = null
      sessions.clear()
    },
  }
}
