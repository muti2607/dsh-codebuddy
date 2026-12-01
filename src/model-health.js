/**
 * 模型健康档案：哪些模型在这台机器 / 这个账号上**用不了**，以及为什么。
 *
 * 存在的理由很直接：目录里会一直躺着已经下线的模型（`11102 service info
 * not found`），或者这个账号等级用不了的模型（`11158 is not allowed for user
 * type [personal_free_user]`）。用户在选择器里点到它们，就是一次必然失败
 * 的请求——报错、浪费时间，还不容易看懂。
 *
 * 这个文件只做一件事：把「实测失败的模型」记下来，让 listModels 把它们
 * 摘掉。它**不猜**：
 *
 *   · 只有拿到明确的「这个模型本身不可用」信号才记死（见 DEAD_CODES）；
 *   · 上下文超长（11115）、渠道拦截（11128）、限流（6004）、额度耗尽（14018）
 *     都是**请求层面**的问题，换任何模型都可能遇到，绝不能因此判模型死
 *     ——误删一个能用的模型，比多留一个坏的更糟。
 *
 * 存放：`$DSH_HOME/dsh-codebuddy/model-health.json`
 *
 *   {
 *     "schema": "dsh-codebuddy/model-health/v1",
 *     "dead":   { "hy4free": { "code": 11102, "reason": "...", "at": 1764... } },
 *     "probed": { "auto": 1764... }
 *   }
 *
 * `probed` 记的是「上次探测时间」，用来做冷却：没有它，每次启动都会把
 * 19 个模型全打一遍，白白烧额度。
 */

import fs from 'node:fs'
import path from 'node:path'

export const MODEL_HEALTH_SCHEMA = 'dsh-codebuddy/model-health/v1'

/**
 * 判定「这个模型本身不可用」的错误码。
 *
 * 11102  model [x] service info not found   —— 模型已下线（全局）
 * 11158  model [x] is not allowed for user type [...] —— 账号等级无权使用
 *        （**不是全局下线**：付费用户可能能用，所以只记在本机档案里，
 *         并且要允许它过期重测）
 */
export const DEAD_CODES = new Set([11102, 11158])

/**
 * 明确「不是模型问题」的错误码。
 *
 * 列出来是为了让判定显式：遇到这些一律不算死，哪怕正文里同时带了别的东西。
 *   11101 不支持非流式请求        —— 请求形态问题（实测：任何模型都返回它）
 *   11115 prompt 超过模型上限      —— 换长上下文模型即可
 *   11128 渠道校验拦截            —— 整个渠道的问题，与模型无关
 *   11134 上游瞬时故障（可重试）
 *   6004  频率限制
 *   14018 免费额度耗尽
 */
export const NOT_MODEL_FAULT_CODES = new Set([11101, 11115, 11128, 11134, 6004, 14018])

/** 从错误正文里尽力取出上游的错误码。 */
export function pickErrorCode(text) {
  const s = String(text || '')
  if (!s) return null
  // 先试 JSON（绝大多数上游错误是 JSON）
  try {
    const doc = JSON.parse(s)
    for (const node of [doc, doc && doc.error, doc && doc.error && doc.error.data]) {
      if (node && typeof node === 'object' && node.code !== undefined && node.code !== null) {
        const n = Number(node.code)
        if (Number.isFinite(n)) return n
      }
    }
  } catch { /* 不是 JSON，继续用正则 */ }
  // 不一定都拿到严格 JSON（有的层会把正文前缀拼上），退一步按 key: value 扫。
  // 引号可有可无：`{"code":11102}` 和 `code: 11158` 都要能认出来。
  const m = s.match(/\bcode\b"?\s*[:=]\s*"?(\d{3,6})/)
  if (m) {
    const n = Number(m[1])
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * 判断一次失败是不是「这个模型不可用」。
 *
 * @param {{ status?: number, code?: number|string|null, text?: string }} failure
 * @returns {{ dead: boolean, code: number|null, reason: string }}
 */
export function classifyModelFailure(failure) {
  const status = Number(failure && failure.status)
  const text = String((failure && failure.text) || '')
  const explicit = failure && failure.code !== undefined && failure.code !== null
    ? Number(failure.code)
    : pickErrorCode(text)
  const code = Number.isFinite(explicit) ? explicit : null

  // 先排除「明确不是模型的锅」：这类比什么都优先，避免文案里顺带提到
  // "not found" 就被误判（例如长 prompt 的错误正文里出现别的字样）。
  if (code !== null && NOT_MODEL_FAULT_CODES.has(code)) {
    return { dead: false, code, reason: '请求层面问题，与模型无关' }
  }
  if (code !== null && DEAD_CODES.has(code)) {
    if (code === 11158) return { dead: true, code, reason: '当前账号等级无权使用该模型' }
    return { dead: true, code, reason: '模型已下线（上游查不到该模型）' }
  }

  // 没有可识别错误码时退到文案匹配。只认非常明确的说法。
  if (/service\s+info\s+not\s+found/i.test(text)) {
    return { dead: true, code, reason: '模型已下线（service info not found）' }
  }
  if (/is\s+not\s+allowed\s+for\s+user\s+type/i.test(text)) {
    return { dead: true, code, reason: '当前账号等级无权使用该模型' }
  }
  if (/model\s*\[[^\]]{0,80}\]\s*(?:service\s+info\s+)?not\s+found/i.test(text)) {
    return { dead: true, code, reason: '模型已下线（model not found）' }
  }
  if (status === 404 && /model/i.test(text)) {
    return { dead: true, code, reason: '模型不存在（HTTP 404）' }
  }
  return { dead: false, code, reason: '' }
}

function healthPath(home) {
  return path.join(String(home || ''), 'dsh-codebuddy', 'model-health.json')
}

function emptyDoc() {
  return { schema: MODEL_HEALTH_SCHEMA, dead: {}, probed: {} }
}

/** 读档案。文件缺失/损坏一律当成空档案——绝不能因为一个缓存文件让模型列表消失。 */
export function readModelHealth(home) {
  try {
    const doc = JSON.parse(fs.readFileSync(healthPath(home), 'utf8'))
    const dead = {}
    const probed = {}
    const srcDead = (doc && doc.dead) || {}
    const srcProbed = (doc && doc.probed) || {}
    for (const [k, v] of Object.entries(srcDead)) {
      if (!v || typeof v !== 'object') continue
      dead[String(k)] = {
        code: Number.isFinite(Number(v.code)) ? Number(v.code) : null,
        reason: String(v.reason || ''),
        at: Number.isFinite(Number(v.at)) ? Number(v.at) : 0,
      }
    }
    for (const [k, v] of Object.entries(srcProbed)) {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) probed[String(k)] = n
    }
    return { schema: MODEL_HEALTH_SCHEMA, dead, probed }
  } catch {
    return emptyDoc()
  }
}

/** 原子写：先写临时文件再 rename，避免半截 JSON。 */
export function writeModelHealth(home, doc) {
  const file = healthPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const out = {
    schema: MODEL_HEALTH_SCHEMA,
    dead: (doc && doc.dead) || {},
    probed: (doc && doc.probed) || {},
  }
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return out
}

/**
 * 记一次探测/请求结果。
 *
 * @param {'alive'|'dead'|'unknown'} result
 *   alive   确认能用 → 清掉死标记
 *   dead    确认不能用自己的判断 → 写入死标记
 *   unknown 说不清（限流、额度、网络）→ **保留原有判断**，只更新冷却时间
 */
export function recordModelProbe(home, modelId, result, info = {}, now = Date.now()) {
  const id = String(modelId == null ? '' : modelId).trim()
  if (!id) return readModelHealth(home)
  const doc = readModelHealth(home)
  doc.probed[id] = now
  if (result === 'alive') {
    delete doc.dead[id]
  } else if (result === 'dead') {
    doc.dead[id] = {
      code: Number.isFinite(Number(info.code)) ? Number(info.code) : null,
      reason: String(info.reason || ''),
      at: now,
    }
  }
  return writeModelHealth(home, doc)
}

/** 这个模型是否到了该重新探测的时候。 */
export function shouldProbe(doc, modelId, now = Date.now(), ttlMs = 24 * 3600_000) {
  const id = String(modelId == null ? '' : modelId).trim()
  if (!id) return false
  const at = doc && doc.probed && doc.probed[id]
  if (!Number.isFinite(at) || at <= 0) return true
  return now - at >= ttlMs
}

/**
 * 从清单里摘掉已判定不可用的模型。
 *
 * 一条硬保护：**如果摘完一个都不剩，就原样返回**。宁可让用户看到几个坏模型，
 * 也不能给他一个空的模型选择器——那是彻底不可用。
 */
export function filterDeadModels(models, doc, now = Date.now(), ttlMs = 24 * 3600_000) {
  const list = Array.isArray(models) ? models : []
  const dead = (doc && doc.dead) || {}
  const kept = []
  const dropped = []
  for (const m of list) {
    const id = String(m && m.id)
    const entry = dead[id]
    if (entry) {
      // 死标记过期后先放回去，让下一次探测重新裁决；否则一个上次误判的
      // 模型会被永久藏起来。
      const at = Number(entry.at) || 0
      if (ttlMs > 0 && at > 0 && now - at >= ttlMs) { kept.push(m); continue }
      dropped.push({ id, code: entry.code, reason: entry.reason, at })
      continue
    }
    kept.push(m)
  }
  if (kept.length === 0 && list.length > 0) {
    return { models: list, dead: [], suppressed: true }
  }
  return { models: kept, dead: dropped, suppressed: false }
}
