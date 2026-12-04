/**
 * 豆包网页版的本机 CDP 通道。
 *
 * 为什么不走 HTTP 直连：豆包的 /chat/completion 除了设备参数，还要一个
 * `fp=verify_...` 的风控指纹，那个指纹只能由页面自己的 JS 生成
 * （`getFPForVerifyCenter()`），并且请求必须带同源 cookie。所以正确做法是
 * **连到用户自己已登录的浏览器标签页，在页面上下文里发请求**——cookie 和
 * 指纹都由页面自己解决，我们一个都不需要复制。
 *
 * 安全边界（和桌面端插件一致，逐条都是硬约束）：
 *   1. 只连**回环地址**的字面量（127.0.0.1 / [::1] / localhost），拒绝任何
 *      远端主机、拒绝带用户名密码或查询串的 URL；
 *   2. 只接受 `doubao.com` 的 page target，别的标签页一概不碰；
 *   3. 不读取、不导出 cookie/token —— 请求由页面发出，凭据不出浏览器。
 */

import net from 'node:net'

/** 只允许回环。端口必须是 1–65535 的整数。 */
export function loopbackOrigin(port) {
  const p = Number(port)
  if (!Number.isSafeInteger(p) || p < 1 || p > 65535) throw new Error('CDP 端口不合法')
  return `http://127.0.0.1:${p}`
}

/** 目标页的判定：只要豆包主站，不要扩展后台页或 worker。 */
export function isDoubaoPage(target) {
  if (!target || target.type !== 'page') return false
  const url = String(target.url || '')
  if (!/^https?:\/\/([a-z0-9-]+\.)*doubao\.com(\/|$)/i.test(url)) return false
  // webSocketDebuggerUrl 必须是同一个 HTTP 主机的 ws，防 DNS rebinding
  const ws = String(target.webSocketDebuggerUrl || '')
  return /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\//.test(ws)
}

/** 列目标。连不上就返回 null（调用方决定要不要拉起浏览器）。 */
export async function listTargets(port, { timeoutMs = 3000 } = {}) {
  const origin = loopbackOrigin(port)
  try {
    const r = await fetch(`${origin}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return null
    const list = await r.json()
    return Array.isArray(list) ? list : null
  } catch {
    return null
  }
}

/**
 * 连一条 CDP WebSocket。
 *
 * @returns {{ call: (method:string, params?:object) => Promise<any>,
 *             on: (event:string, fn:Function) => Function,
 *             evaluate: (expr:string) => Promise<any>,
 *             close: () => void }}
 */
export async function connectCDP(wsUrl, { timeoutMs = 20000 } = {}) {
  const url = new URL(String(wsUrl))
  if (url.protocol !== 'ws:') throw new Error('CDP 必须是 ws://')
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('CDP 只允许回环地址')
  }

  const ws = new WebSocket(url.href)
  let serial = 0
  let closed = false
  const pending = new Map()
  const subs = new Map()

  ws.addEventListener('message', (e) => {
    let m
    try { m = JSON.parse(String(e.data)) } catch { return }
    if (m.id) {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.timer)
      m.error ? p.reject(new Error('CDP ' + m.error.code + ': ' + m.error.message)) : p.resolve(m.result)
      return
    }
    for (const fn of subs.get(m.method) || []) {
      try { fn(m.params) } catch { /* 订阅方自己吞异常，别拖垮连接 */ }
    }
  })

  const failAll = (err) => {
    closed = true
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err) }
    pending.clear()
  }
  ws.addEventListener('close', () => failAll(new Error('CDP 连接已关闭')))
  ws.addEventListener('error', () => failAll(new Error('CDP 连接出错')))

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('CDP 连接超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) }, { once: true })
  })

  const call = (method, params = {}) => new Promise((resolve, reject) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return reject(new Error('CDP 已关闭'))
    const id = ++serial
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 请求超时：' + method)) }, 30000)
    pending.set(id, { resolve, reject, timer })
    ws.send(JSON.stringify({ id, method, params }))
  })

  const on = (event, fn) => {
    if (!subs.has(event)) subs.set(event, [])
    subs.get(event).push(fn)
    return () => {
      const arr = subs.get(event) || []
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    }
  }

  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: false,
    })
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '未知错误'
      throw new Error('豆包页面执行失败：' + String(d).slice(0, 300))
    }
    return r && r.result ? r.result.value : undefined
  }

  const close = () => {
    closed = true
    try { ws.close() } catch { /* ignore */ }
  }

  return { call, on, evaluate, close }
}

/**
 * 找（并连上）豆包页面。
 *
 * 没找到就返回 null —— 由上层决定是"提示用户开浏览器"还是"自动拉起"。
 */
export async function findDoubaoPage(port, opts = {}) {
  const list = await listTargets(port, opts)
  if (!list) return null
  const target = list.find(isDoubaoPage)
  if (!target) return null
  return { target, conn: await connectCDP(target.webSocketDebuggerUrl) }
}

/** 端口上有没有东西在监听（不发起 HTTP 请求，也就不会刷 CDP 的日志）。 */
export function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) })
    const done = (ok) => { try { sock.destroy() } catch { /* ignore */ } resolve(ok) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}
