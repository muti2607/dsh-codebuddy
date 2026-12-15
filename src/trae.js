/**
 * TRAE（字节）账号：浏览器 OAuth 登录 + 每日签到积分。
 *
 * 协议参考自 OFM/channel-pack 的 `trae.ts` / `trae-oauth.ts` / `trae-credits.ts`
 * （实测过的路由与字段），这里只取「登录 + 积分」需要的那部分。
 *
 * 登录流程和 buddy/workbuddy 不一样：TRAE 是**本地回调**式——
 *   1. 起一个监听 127.0.0.1 的回调 HTTP 服务器（默认 18080，占了就换随机端口）
 *   2. 把带 machine_id / device_id 的授权页 URL 交给浏览器
 *   3. 授权完成后浏览器跳到 `http://127.0.0.1:PORT/authorize?...refreshToken=...`
 *   4. 回调里带 refreshToken 时再向 oauth 换一次 accessToken（ExchangeToken）
 *
 * 积分接口：POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/{status,claim}
 * 余额接口：POST https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage
 * 设备身份（X-Device-Id / X-Market-User-Id / Vscode-Sessionid）都由 uid
 * 用 SHA-256 推导——同一个账号每次请求必须一致，否则会被判风险。
 */

import { createServer } from 'node:http'
import crypto from 'node:crypto'

export const TRAE = {
  id: 'trae',
  displayName: 'TRAE (字节)',
  endpoint: 'https://api.trae.cn',
  ugHost: 'https://api.trae.cn',
  oauthHost: 'https://api.trae.com.cn',
  consoleHost: 'https://www.trae.cn',
  apiDomain: 'api.trae.cn',
  clientId: 'en1oxy7wnw8j9n',
  ideVersion: '0.1.52',
  userAgent: 'Trae/0.1.52',
  productCode: 'trae',
  defaultCredentialRef: 'TRAE_ACCESS_TOKEN',
  appendSessionParams: false,
  pluginVersion: '2.3.62834',
}

const TRAE_CALLBACK_PORT = 18080
const TRAE_EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
const TRAE_USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'
const TRAE_CHECKIN_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
const TRAE_CHECKIN_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'
const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage'
const REQUEST_TIMEOUT_MS = 30_000
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

function readStr(source, key) {
  const v = source && source[key]
  return typeof v === 'string' ? v : ''
}
function readNum(source, key) {
  const v = source && source[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** 极简 JWT 过期时间解析（本地从 token 里读 exp）。 */
function jwtExpiresAtMs(token) {
  try {
    const parts = String(token || '').split('.')
    if (parts.length < 2) return undefined
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    if (payload && typeof payload.exp === 'number') return payload.exp * 1000
  } catch { /* ignore */ }
  return undefined
}

export function credentialExpiresAtMs(credential) {
  const raw = credential && credential.expires_at
  if (typeof raw === 'string' && raw.length > 0) {
    if (/^\d+$/.test(raw)) {
      const value = Number(raw)
      return value > 1e12 ? value : value * 1000
    }
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return jwtExpiresAtMs(credential && credential.access_token)
}

export function isRefreshable(credential) {
  return !!(credential && typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0)
}

// ── 设备身份（由 uid 推导，必须稳定） ──
function seededStream(seed, salt, nbytes) {
  const prefix = `${salt}:${seed}`
  const out = []
  let counter = 0
  while (out.length < nbytes) {
    const buf = Buffer.alloc(4)
    buf.writeUInt32BE(counter)
    const h = crypto.createHash('sha256')
    h.update(prefix, 'utf8')
    h.update(buf)
    for (const b of h.digest()) {
      out.push(b)
      if (out.length >= nbytes) break
    }
    counter++
  }
  return out.slice(0, nbytes)
}
function seededDigits(n, seed, salt) {
  return seededStream(seed, salt, n).map((b) => String(b % 10)).join('')
}
function deriveDeviceId(uid) { return seededDigits(15, uid, 'devid') }

/**
 * TRAE CN 聊天接口要求的设备标识形状：15 位数字（首位非 0）device_id +
 * 64 位十六进制 machine_id。
 *
 * 实测（2026-12-15）：同一个账号、同一个 token，用旧的 32 位十六进制
 * device_id + 32 位 machine_id 请求 llm_utils_chat 会被上游以 4011
 * 「requests have exceeded the rate limit」拒绝；换成 15 位数字 device_id +
 * 64 位十六进制 machine_id 立刻 200 并返回正常 SSE 流。
 * 参考 magpie-community/plugins#2354（2026-12-11 的对照实验）。
 */
export function hasTraeChatDeviceShape(credential) {
  const d = String((credential && credential.device_id) || '')
  const m = String((credential && credential.machine_id) || '')
  return /^[1-9]\d{14}$/.test(d) && /^[0-9a-f]{64}$/.test(m)
}

/**
 * 把旧凭据（32 位十六进制 device_id/machine_id，或缺失）迁移成聊天接口接受
 * 的 15/64 形状。迁移是确定性的（同一 uid 每次得到同一个 device_id），
 * 这样即便写回存储失败，多次请求也不会换设备。
 */
export function normalizeTraeChatDevice(credential) {
  if (!credential || typeof credential !== 'object') return credential
  if (hasTraeChatDeviceShape(credential)) return credential
  const uid = String(credential.uid || '')
  let digits = seededDigits(15, uid || String(credential.access_token || ''), 'chat-device')
  if (!/^\d{15}$/.test(digits)) digits = '9' + '0'.repeat(14)
  if (digits[0] === '0') digits = '1' + digits.slice(1)
  const machineId = crypto
    .createHash('sha256')
    .update(`trae-machine:${uid}:${String(credential.machine_id || '')}`, 'utf8')
    .digest('hex')
  return { ...credential, device_id: digits, machine_id: machineId }
}

/** 新登录用的 15 位数字 device_id（首位 1–9）。 */
function randomDeviceId15() {
  const bytes = crypto.randomBytes(15)
  const first = 1 + (bytes[0] % 9)
  return String(first) + Array.from(bytes.subarray(1), (b) => String(b % 10)).join('')
}
function deriveMarketUserId(uid) {
  const bs = seededStream(uid, 'market', 16)
  bs[6] = (bs[6] & 15) | 64
  bs[8] = (bs[8] & 63) | 128
  const hex = bs.map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
function deriveSessionId(uid) {
  return seededStream(uid, 'sess', 32).map((b) => b.toString(16).padStart(2, '0')).join('')
}
function randomHex(n) {
  return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n)
}
function uuidV4() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 3) | 8).toString(16)
  })
}

function checkinHeaders(credential) {
  const uid = String(credential.uid || '')
  return {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'Accept-Language': 'zh-CN',
    'User-Agent': 'VSCode 1.107.1 (TRAE SOLO CN)',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-Market-Client-Id': 'VSCode 1.107.1',
    'X-Market-User-Id': deriveMarketUserId(uid),
    'X-User-Region': 'CN',
    'X-Device-Id': deriveDeviceId(uid),
    'X-Lgw-Req-Sdk-Type': '3',
    'Package-Type': 'stable_cn',
    'X-Lscbd-Aid': '787976',
    'X-Lscbd-Platform': 'windows',
    'App-Version': TRAE.ideVersion,
    'X-Tt-Trace-Id': `00-${randomHex(16)}-01`,
    'Vscode-Sessionid': deriveSessionId(uid),
    'X-Request-Id': uuidV4(),
  }
}

function oauthHeaders(product) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': (product && product.userAgent) || TRAE.userAgent,
  }
}

async function postJson(path, credential, body, fetcher = fetch) {
  const response = await fetcher(`${TRAE.ugHost}${path}`, {
    method: 'POST',
    headers: checkinHeaders(credential),
    body: typeof body === 'string' ? body : JSON.stringify(body || {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    return { ok: false, httpStatus: response.status, message: `HTTP ${response.status}: ${text.trim().slice(0, 80)}` }
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    return { ok: false, httpStatus: response.status, message: '非 JSON 响应' }
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, httpStatus: response.status, message: '响应不是对象' }
  return { ok: true, httpStatus: response.status, body: parsed }
}

function readCode(body) {
  const raw = body && body.code
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim())
  return raw === undefined ? 0 : -1
}

/** 签到状态 → 与 buddy/workbuddy 同一形状，供界面统一渲染。 */
export async function fetchTraeCheckin(credential, fetcher = fetch) {
  const r = await postJson(TRAE_CHECKIN_STATUS_PATH, credential, '{}', fetcher)
  if (!r.ok) return { ok: false, error: r.message }
  const body = r.body
  const code = readCode(body)
  if (code !== 0) return { ok: false, error: readStr(body, 'message') || readStr(body, 'msg') || `code ${code}` }
  const active = body.enable === true
  const checkedInToday = body.checked_in === true
  return {
    ok: true,
    value: {
      active,
      checkedInToday,
      canClaim: active && !checkedInToday,
      streakDays: readNum(body, 'streak_days'),
      dailyCredit: readNum(body, 'credits'),
      todayCredit: 0,
      totalCredits: readNum(body, 'total_credits'),
      activityName: '',
      claimLabel: '领取',
      weekProgress: [],
    },
  }
}

export async function fetchTraeBalance(credential, fetcher = fetch) {
  const r = await postJson(TRAE_ENT_USAGE_PATH, credential, { require_usage: true, req_source: 2 }, fetcher)
  if (!r.ok) return { ok: false, error: r.message }
  const body = r.body
  const list = body.user_entitlement_pack_list
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: true, value: { total: 0, expiredTotal: 0, packages: [], available: true, unit: 'credits' } }
  }
  const packages = []
  let total = 0
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const base = item.entitlement_base_info
    if (!base || typeof base !== 'object') continue
    const quota = base.quota
    if (!quota || typeof quota !== 'object') continue
    const limit = readNum(quota, 'credits_limit')
    if (limit <= 0) continue
    const used = readNum(item.usage, 'credits_amount')
    packages.push({
      name: readStr(base, 'display_desc') || readStr(item, 'display_desc') || '资源包',
      unit: 'credits',
      remaining: limit - used,
      total: limit,
      used,
      active: true,
      cycleStart: '',
      cycleEnd: '',
      expiresAt: '',
    })
    total += limit - used
  }
  return {
    ok: true,
    value: { total, expiredTotal: 0, packages, available: true, unit: 'credits' },
  }
}

/** 余额 + 签到一次拿全（与 credits.js 里 __raw_fetchCreditOverview 同形状）。 */
export async function fetchTraeCreditOverview(credential, signal, fetcher = fetch) {
  const [balance, checkin] = await Promise.all([
    fetchTraeBalance(credential, fetcher),
    fetchTraeCheckin(credential, fetcher),
  ])
  return {
    ok: true,
    balance: balance.ok ? balance.value : null,
    balanceError: balance.ok ? '' : balance.error,
    checkin: checkin.ok ? checkin.value : null,
    checkinError: checkin.ok ? '' : checkin.error,
    fetchedAt: Date.now(),
  }
}

/**
 * 领取今日积分。
 * 返回结构与 buddy/workbuddy 的 claimDailyCredit 一致：
 * { status: 'claimed'|'already-claimed'|'inactive'|'failed', credit, streakDays, message }
 */
export async function claimTraeDailyCredit(credential, fetcher = fetch) {
  let r
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      r = await postJson(TRAE_CHECKIN_CLAIM_PATH, credential, '{}', fetcher)
    } catch (error) {
      r = { ok: false, httpStatus: 0, message: String(error && error.message || error) }
    }
    if (r.ok || r.httpStatus > 0) break
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  if (!r.ok) return { status: 'failed', credit: 0, streakDays: 0, message: r.message }
  const body = r.body
  const code = readCode(body)
  const message = readStr(body, 'message') || readStr(body, 'msg')
  if (code === 9074) {
    return { status: 'failed', credit: 0, streakDays: 0, message: message || '签到人数过多，请稍后再试' }
  }
  if (code === 1005) {
    return { status: 'inactive', credit: 0, streakDays: 0, message: message || '当前没有可领取的积分' }
  }
  if (code !== 0) {
    // 已签到 / 无资格 没有统一业务码，按文案兜一下
    if (/已签|already/i.test(message)) {
      return { status: 'already-claimed', credit: 0, streakDays: 0, message: message || '今天已经领过了' }
    }
    return { status: 'failed', credit: 0, streakDays: 0, message: message || `领取失败（code ${code}）` }
  }
  const status = await fetchTraeCheckin(credential, fetcher)
  return {
    status: 'claimed',
    credit: status.ok ? status.value.dailyCredit : 0,
    streakDays: status.ok ? status.value.streakDays : 0,
    message: message || '领取成功',
  }
}

// ── 登录 ──
function machineTraceId(machineId, deviceId) {
  const joined = machineId + deviceId
  return joined.length >= 16 ? joined.slice(-16) : joined.padStart(16, '0')
}

function buildLoginUrl(product, machineId, deviceId, callbackUrl) {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: product.pluginVersion,
    auth_type: 'local',
    client_id: product.clientId,
    redirect: '0',
    login_trace_id: machineTraceId(machineId, deviceId),
    auth_callback_url: callbackUrl,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: 'PC',
    x_device_type: 'PC',
    x_os_version: '1.0',
    x_app_version: product.ideVersion,
    x_app_type: 'stable',
  })
  return `${product.consoleHost}/authorization?${params.toString()}`
}

function parseJsonParam(raw) {
  if (raw === null || raw === undefined || raw.length === 0) return undefined
  const candidates = [raw]
  try {
    const unescaped = decodeURIComponent(raw)
    if (unescaped !== raw) candidates.push(unescaped)
  } catch { /* ignore */ }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* ignore */ }
  }
  return undefined
}

function parseCallback(rawUrl) {
  let query
  try {
    query = new URL(rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`).searchParams
  } catch {
    return { ok: false, reason: '回调 URL 无法解析' }
  }
  const userInfo = parseJsonParam(query.get('userInfo'))
  const userJwt = parseJsonParam(query.get('userJwt'))
  let refreshToken = query.get('refreshToken') || ''
  const uid = readStr(userInfo, 'UserID')
  const nickname = readStr(userInfo, 'ScreenName')
  const enterpriseId = readStr(userInfo, 'TenantID')
  const jwtToken = readStr(userJwt, 'Token')
  const jwtRefresh = readStr(userJwt, 'RefreshToken')
  if (!refreshToken) refreshToken = jwtRefresh
  if (!refreshToken && !jwtToken) {
    return { ok: false, reason: '回调未携带 refreshToken / userJwt.Token' }
  }
  return {
    ok: true,
    info: {
      refreshToken,
      accessToken: refreshToken ? '' : jwtToken,
      uid,
      nickname,
      enterpriseId,
    },
  }
}

function parseExchangeResponse(data) {
  const result = data && (data.Result ?? data.result)
  if (!result || typeof result !== 'object') return undefined
  const accessToken = readStr(result, 'Token') || readStr(result, 'token') || readStr(result, 'accessToken')
  const refreshToken = readStr(result, 'RefreshToken') || readStr(result, 'refreshToken')
  if (!accessToken) return undefined
  return {
    accessToken,
    refreshToken,
    tokenExpireAt: readNum(result, 'TokenExpireAt') || readNum(result, 'tokenExpireAt'),
    tokenExpireDuration: readNum(result, 'TokenExpireDuration') || readNum(result, 'tokenExpireDuration'),
    refreshExpireAt: readNum(result, 'RefreshExpireAt') || readNum(result, 'refreshExpireAt'),
  }
}

function parseUserInfo(data) {
  const result = data && (data.Result ?? data.result)
  if (!result || typeof result !== 'object') return undefined
  const uid = readStr(result, 'UserID') || readStr(result, 'userId') || readStr(result, 'uid')
  if (!uid) return undefined
  return {
    uid,
    screenName: readStr(result, 'ScreenName') || readStr(result, 'screenName') || uid,
    enterpriseId: readStr(result, 'EnterpriseID') || readStr(result, 'enterpriseId'),
    phone: readStr(result, 'NonPlainTextMobile') || readStr(result, 'nonPlainTextMobile'),
    email: readStr(result, 'NonPlainTextEmail') || readStr(result, 'nonPlainTextEmail'),
  }
}

async function exchangeCallback(callback, session, product, fetcher = fetch) {
  let exchange
  if (callback.refreshToken) {
    const response = await fetcher(`${product.oauthHost}${TRAE_EXCHANGE_PATH}`, {
      method: 'POST',
      headers: oauthHeaders(product),
      body: JSON.stringify({
        ClientID: product.clientId,
        RefreshToken: callback.refreshToken,
        ClientSecret: '-',
        UserID: '',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`TRAE ExchangeToken 失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
    }
    const parsed = parseExchangeResponse(await response.json())
    if (!parsed) throw new Error('TRAE ExchangeToken 响应缺少 Token')
    exchange = parsed
  } else {
    exchange = { accessToken: callback.accessToken, refreshToken: '', tokenExpireAt: 0, tokenExpireDuration: 0, refreshExpireAt: 0 }
  }

  let userInfo = { uid: callback.uid, screenName: callback.nickname, enterpriseId: callback.enterpriseId, phone: '', email: '' }
  try {
    const headers = oauthHeaders(product)
    headers['X-Cloudide-Token'] = exchange.accessToken
    const response = await fetcher(`${product.oauthHost}${TRAE_USER_INFO_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: product.ideVersion }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.ok) {
      const fetched = parseUserInfo(await response.json())
      if (fetched) {
        userInfo = {
          uid: fetched.uid,
          screenName: fetched.screenName || userInfo.screenName,
          enterpriseId: fetched.enterpriseId || userInfo.enterpriseId,
          phone: fetched.phone,
          email: fetched.email,
        }
      }
    }
  } catch { /* 拿不到就退回回调里的信息 */ }

  if (!userInfo.uid) throw new Error('TRAE 未能确定 uid')
  if (!exchange.accessToken) throw new Error('TRAE 换 token 后没有 accessToken')

  const exp = exchange.tokenExpireAt > 1e12
    ? String(exchange.tokenExpireAt)
    : exchange.tokenExpireAt > 0
      ? String(exchange.tokenExpireAt * 1000)
      : exchange.tokenExpireDuration > 0
        ? String(Date.now() + exchange.tokenExpireDuration * 1000)
        : (() => { const ms = jwtExpiresAtMs(exchange.accessToken); return ms === undefined ? '' : String(ms) })()
  return {
    access_token: exchange.accessToken,
    refresh_token: exchange.refreshToken,
    expires_at: exp,
    uid: userInfo.uid,
    nickname: userInfo.screenName,
    ...(userInfo.phone ? { phone: userInfo.phone } : {}),
    ...(userInfo.email ? { email: userInfo.email } : {}),
    machine_id: session.machineId,
    device_id: session.deviceId,
    enterprise_id: userInfo.enterpriseId,
  }
}

/**
 * 用 refresh_token 续期（ExchangeToken）。返回新的凭据对象，保留原来的
 * uid / machine_id / device_id 等身份字段（设备身份必须稳定）。
 */
export async function refreshTraeCredential(credential, fetcher = fetch) {
  if (!credential || !credential.refresh_token) {
    throw new Error('TRAE 凭据没有 refresh_token，请重新登录 TRAE')
  }
  const response = await fetcher(`${TRAE.oauthHost}${TRAE_EXCHANGE_PATH}`, {
    method: 'POST',
    headers: oauthHeaders(TRAE),
    body: JSON.stringify({
      ClientID: TRAE.clientId,
      RefreshToken: credential.refresh_token,
      ClientSecret: '-',
      UserID: '',
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`TRAE ExchangeToken 失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }
  const parsed = parseExchangeResponse(await response.json())
  if (!parsed || !parsed.accessToken) throw new Error('TRAE ExchangeToken 响应缺少 Token')
  const exp = parsed.tokenExpireAt > 1e12
    ? String(parsed.tokenExpireAt)
    : parsed.tokenExpireAt > 0
      ? String(parsed.tokenExpireAt * 1000)
      : parsed.tokenExpireDuration > 0
        ? String(Date.now() + parsed.tokenExpireDuration * 1000)
        : (() => { const ms = jwtExpiresAtMs(parsed.accessToken); return ms === undefined ? '' : String(ms) })()
  return {
    ...credential,
    access_token: parsed.accessToken,
    refresh_token: parsed.refreshToken || credential.refresh_token,
    expires_at: exp,
  }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError)
      server.on('error', () => {})
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : port)
    })
  })
}
async function listenWithFallback(server, preferred) {
  try { return await listen(server, preferred) } catch (error) {
    if (error && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) return await listen(server, 0)
    throw error
  }
}

/**
 * 起 TRAE 登录：返回 { loginUrl, result, close }。
 * result 解析为 { credential, credentialJson, expiresAt, refreshable, userId, nickname }。
 */
export async function startTraeLogin({ callbackPort = TRAE_CALLBACK_PORT, product, fetcher = fetch } = {}) {
  // 允许调用方只传「元信息子集」（例如 PRODUCTS.trae 只有积分字段）——
  // 这里以 TRAE 为底补齐 consoleHost / clientId / ideVersion 等 OAuth 必需项。
  const activeProduct = { ...TRAE, ...(product || {}) }
  // TRAE CN 要求 15 位数字 device_id 和 64 位十六进制 machine_id（旧形状会被
  // 模型接口以 4011 拒绝，见上面 hasTraeChatDeviceShape 的注释）。
  const machineId = crypto.randomBytes(32).toString('hex')
  const deviceId = randomDeviceId15()
  const server = createServer()
  let timer
  let loginUrl = ''
  const result = new Promise((resolve, reject) => {
    timer = setTimeout(() => { server.close(); reject(new Error('TRAE 登录超时')) }, LOGIN_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    server.on('request', (req, res) => {
      const url = req.url || ''
      if (!url.startsWith('/authorize')) { res.writeHead(404); res.end(); return }
      const parsed = parseCallback(url)
      if (!parsed.ok) {
        clearTimeout(timer)
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`TRAE 登录回调无效：${parsed.reason}`)
        server.close()
        reject(new Error(`TRAE 登录回调无效：${parsed.reason}`))
        return
      }
      exchangeCallback(parsed.info, { machineId, deviceId }, activeProduct, fetcher).then((credential) => {
        clearTimeout(timer)
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`TRAE 登录成功：${credential.nickname || credential.uid}。可以关闭此页面返回面板。`)
        server.close()
        resolve({
          credential,
          credentialJson: JSON.stringify(credential),
          expiresAt: credentialExpiresAtMs(credential) || 0,
          refreshable: isRefreshable(credential),
          userId: credential.uid || '',
          nickname: credential.nickname || credential.phone || credential.email || credential.uid || '',
        })
      }).catch((error) => {
        clearTimeout(timer)
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`TRAE 登录失败：${error instanceof Error ? error.message : String(error)}`)
        server.close()
        reject(error)
      })
    })
  })
  result.catch(() => {})

  let actualPort
  try {
    actualPort = await listenWithFallback(server, callbackPort)
  } catch (error) {
    clearTimeout(timer)
    throw new Error(`TRAE 回调端口无法监听（${error && error.message || error}）；端口可能已被其它程序占用。`)
  }
  loginUrl = buildLoginUrl(activeProduct, machineId, deviceId, `http://127.0.0.1:${actualPort}/authorize`)
  return {
    loginUrl,
    result,
    close: () => new Promise((resolve) => { clearTimeout(timer); server.close(() => resolve()) }),
  }
}

/** 登录后展示名：手机号/邮箱优先（服务端 ScreenName 是按 uid 生成的默认名）。 */
export function displayNameOf(credential, fallback = '') {
  for (const key of ['phone', 'email', 'nickname']) {
    const value = credential && credential[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return (credential && credential.uid) || fallback
}
