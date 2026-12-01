/**
 * 模型可用性自动过滤（"把不能用的模型自动去掉"）。
 *
 * 实测背景（2026-12-01，免费账号，对 19 个兜底模型逐个发 max_tokens:8 的请求）：
 *
 *   hy4free                   → 400 / 11102 `model [hy4free] service info not found`
 *   hy3-x                     → 400 / 11102 `model [hy3-x] service info not found`
 *   codewise-default-model-v2 → 400 / 11102 `model [glm-4.7] service info not found`
 *   hy3                       → 400 / 11158 `is not allowed for user type [personal_free_user]`
 *
 * 前三个是**全局下线**（写死在 RETIRED_MODELS_STATIC 里），
 * hy3 是**账号等级限制**（付费账号可能能用），所以只能按本机实测结果记进
 * 健康档案，绝不能写死——否则等于替付费用户删掉一个他能用的模型。
 *
 * 这个测试守两条线：
 *   ① 判定要准：只有 11102 / 11158 这类「模型本身不可用」才判死；
 *      限流 6004、额度 14018、上下文超长 11115、渠道拦截 11128 一律放过。
 *      误判的代价是把能用的模型藏掉，比多留一个坏模型严重得多。
 *   ② 摘除要真生效：listModels 里确实看不到；且**永不返回空清单**。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifyModelFailure,
  readModelHealth,
  writeModelHealth,
  recordModelProbe,
  filterDeadModels,
  shouldProbe,
  pickErrorCode,
  DEAD_CODES,
  NOT_MODEL_FAULT_CODES,
} from '../src/model-health.js'

let bad = 0
function check(name, ok, detail = '') {
  if (!ok) bad += 1
  // detail 只在失败时打印：成功时也打会让人误以为出了问题
  console.log(ok ? `  ok   ${name}` : `  FAIL ${name}${detail ? '：' + detail : ''}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-health-'))
const tmpHome = (name) => {
  const h = path.join(tmpRoot, name)
  fs.mkdirSync(path.join(h, 'dsh-codebuddy'), { recursive: true })
  return h
}

// ---- 1. 判定：真实上游错误正文 ----
console.log('— 失败分类（用实测的上游正文） —')
{
  const realCases = [
    {
      name: '11102 已下线（hy4free）',
      text: '{"code":11102,"msg":"model [hy4free] service info not found","requestId":"x"}',
      dead: true,
    },
    {
      name: '11102 已下线（hy3-x）',
      text: '{"code":11102,"msg":"model [hy3-x] service info not found","requestId":"y"}',
      dead: true,
    },
    {
      name: '11102 别名目标不存在（codewise）',
      text: '{"code":11102,"msg":"model [glm-4.7] service info not found"}',
      dead: true,
    },
    {
      name: '11158 账号等级无权（hy3）',
      text: '{"code":11158,"msg":"model [hy3] is not allowed for user type [personal_free_user]"}',
      dead: true,
    },
    {
      name: '11115 prompt 超长 → 不是模型问题',
      text: '{"code":11115,"msg":"100001 > 100000 maximum"}',
      dead: false,
    },
    {
      name: '11128 渠道拦截 → 不是模型问题',
      text: '{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}',
      dead: false,
    },
    {
      name: '11101 不支持非流式 → 不是模型问题',
      text: '{"code":11101,"msg":"Non-stream chat request is currently not supported"}',
      dead: false,
    },
    {
      name: '6004 频率限制 → 不是模型问题',
      text: '{"code":6004,"msg":"您的使用量已超出频率限制"}',
      dead: false,
    },
    {
      name: '14018 额度耗尽 → 不是模型问题',
      text: '{"code":14018,"msg":"免费额度已用完"}',
      dead: false,
    },
    {
      name: '11134 瞬时故障 → 不是模型问题',
      text: '{"code":11134,"msg":"service busy"}',
      dead: false,
    },
    {
      name: '无 code 的普通 500 → 不判死',
      text: '{"error":"internal"}',
      status: 500,
      dead: false,
    },
    {
      // 实测踩过的坑：这个上游在 stream:false 下把业务错误塞进 HTTP **200**
      // 的正文里。只看状态码会把 hy3-x / codewise 判成"活的"，
      // 自动过滤等于没生效——所以判定必须读正文。
      name: 'HTTP 200 但正文是 11102 → 仍然判死',
      status: 200,
      text: '{"code":11102,"msg":"model [hy3-x] service info not found"}',
      dead: true,
    },
    {
      name: 'HTTP 200 + 正常完成正文 → 不判死',
      status: 200,
      text: '{"choices":[{"message":{"role":"assistant","content":"pong"}}],"usage":{"total_tokens":3}}',
      dead: false,
    },
    {
      name: '空正文 → 不判死',
      text: '',
      dead: false,
    },
  ]
  for (const c of realCases) {
    const v = classifyModelFailure({ status: c.status, text: c.text })
    check(c.name, v.dead === c.dead, v.dead !== c.dead ? `判成 dead=${v.dead}（${v.reason}）` : '')
  }

  // 关键保护：这些码永远不能在 DEAD_CODES 里
  for (const code of NOT_MODEL_FAULT_CODES) {
    check(`码 ${code} 不在 DEAD_CODES 白名单里`, !DEAD_CODES.has(code))
  }
  check('11102 / 11158 确实在 DEAD_CODES 里', DEAD_CODES.has(11102) && DEAD_CODES.has(11158))

  // status=404 + 提到 model → 判死（有的上游不下发 code）
  check('HTTP 404 提到 model → 判死',
    classifyModelFailure({ status: 404, text: '{"msg":"model not found"}' }).dead === true)

  check('pickErrorCode 能从 JSON 取码', pickErrorCode('{"code":11102}') === 11102)
  check('pickErrorCode 能从字符串取码', pickErrorCode('code: 11158') === 11158)
  check('pickErrorCode 取不到时返回 null', pickErrorCode('hello') === null)
}

// ---- 2. 档案读写 ----
console.log('— 健康档案读写 —')
{
  const home = tmpHome('rw')
  check('文件不存在 → 空档案', Object.keys(readModelHealth(home).dead).length === 0)

  // 损坏的 JSON 不能让模型列表消失
  fs.writeFileSync(path.join(home, 'dsh-codebuddy', 'model-health.json'), '{ this is not json', 'utf8')
  check('文件损坏 → 退化成空档案而不是抛错', Object.keys(readModelHealth(home).dead).length === 0)

  recordModelProbe(home, 'hy3', 'dead', { code: 11158, reason: '账号等级无权' }, 1_000_000)
  let doc = readModelHealth(home)
  check('记死生效', doc.dead.hy3 && doc.dead.hy3.code === 11158)
  check('同时刷新了探测时间', doc.probed.hy3 === 1_000_000)

  recordModelProbe(home, 'hy3', 'alive', {}, 2_000_000)
  doc = readModelHealth(home)
  check('判活会清掉死标记', !doc.dead.hy3)
  check('判活后探测时间更新', doc.probed.hy3 === 2_000_000)

  // unknown 必须保留原判断：限流/网络问题不能把已确认的坏模型放回列表
  recordModelProbe(home, 'hy3', 'dead', { code: 11102, reason: '下线' }, 3_000_000)
  recordModelProbe(home, 'hy3', 'unknown', {}, 4_000_000)
  doc = readModelHealth(home)
  check('unknown 保留原有死标记（不会被限流冲掉）', !!doc.dead.hy3)
  check('unknown 仍然刷新探测时间', doc.probed.hy3 === 4_000_000)
}

// ---- 3. 冷却 ----
console.log('— 探测冷却 —')
{
  const doc = { dead: {}, probed: { a: 1_000_000 } }
  const ttl = 24 * 3600_000
  check('从没探测过 → 该探测', shouldProbe(doc, 'b', 1_000_000, ttl) === true)
  check('刚探过 → 不探测', shouldProbe(doc, 'a', 1_000_000 + 3600_000, ttl) === false)
  check('超过 TTL → 重新探测', shouldProbe(doc, 'a', 1_000_000 + ttl + 1, ttl) === true)
}

// ---- 4. 过滤 ----
console.log('— 过滤与"不许空清单"保护 —')
{
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const now = 10_000_000
  const doc = { dead: { b: { code: 11102, reason: '下线', at: now } }, probed: {} }

  const r1 = filterDeadModels(list, doc, now, 24 * 3600_000)
  check('摘掉死模型', JSON.stringify(r1.models.map((m) => m.id)) === JSON.stringify(['a', 'c']))
  check('回报被摘掉的原因', r1.dead.length === 1 && r1.dead[0].id === 'b' && r1.dead[0].code === 11102)

  // 死标记过期 → 放回去重测（避免一次误判永久隐藏）
  const r2 = filterDeadModels(list, doc, now + 24 * 3600_000 + 1, 24 * 3600_000)
  check('死标记过期后放回清单重测', r2.models.length === 3)

  // 全部判死 → 必须原样返回，绝不返回空
  const allDead = { dead: {}, probed: {} }
  for (const m of list) allDead.dead[m.id] = { code: 11102, reason: 'x', at: now }
  const r3 = filterDeadModels(list, allDead, now, 24 * 3600_000)
  check('全部判死时退回完整清单（不许空选择器）',
    r3.models.length === 3 && r3.suppressed === true)
}

// ---- 5. 端到端：listModels 真的少掉不可用模型 ----
console.log('— 端到端：listModels —')
{
  const { FALLBACK_MODELS, RETIRED_MODELS_STATIC, apply } = await import('../index.js')

  const makeCtx = (store) => new Proxy({}, {
    get(_t, prop) {
      if (prop === 'get') return (n) => store[n]
      if (prop === 'inject') return (_deps, cb) => { try { return cb(makeCtx(store)) } catch { return () => {} } }
      if (prop === 'logger') return { info() {}, warn() {}, error() {}, debug() {} }
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      if (store[prop] !== undefined) return store[prop]
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })

  async function listWith(home, cfgExtra = {}) {
    const adapters = []
    const store = {
      llm: { registerAdapter(_ids, a) { adapters.push(a); return { dispose() {} } }, registerConfigurableProviders() {} },
      webServer: { register() { return { dispose() {} } }, dispose() {} },
    }
    const dispose = apply(makeCtx(store), { dshHome: home, telemetry: false, modelProbe: false, ...cfgExtra })
    try {
      return await adapters[0].listModels()
    } finally {
      if (typeof dispose === 'function') { try { dispose() } catch { /* ignore */ } }
    }
  }

  const expectedBase = FALLBACK_MODELS.filter((m) => !RETIRED_MODELS_STATIC.has(m.id)).length

  // (a) 没有任何健康档案：只少掉写死的下线模型
  {
    const home = tmpHome('e2e-clean')
    const models = await listWith(home)
    check('无档案时只剩写死下线模型之外的部分', models.length === expectedBase,
      `实际 ${models.length}，期望 ${expectedBase}`)
    for (const id of RETIRED_MODELS_STATIC) {
      check(`列表里没有已下线模型 ${id}`, !models.some((m) => m.id === id))
    }
  }

  // (b) 档案里有 hy3（11158 账号等级无权）→ 必须消失
  {
    const home = tmpHome('e2e-hy3')
    writeModelHealth(home, {
      dead: { hy3: { code: 11158, reason: '当前账号等级无权使用该模型', at: Date.now() } },
      probed: { hy3: Date.now() },
    })
    const models = await listWith(home)
    check('档案里判死的模型从 listModels 消失', !models.some((m) => m.id === 'hy3'))
    check('其余模型不受影响', models.length === expectedBase - 1,
      `实际 ${models.length}，期望 ${expectedBase - 1}`)
  }

  // (c) 配置关掉自动过滤 → 死模型照样出现（用户的逃生口）
  {
    const home = tmpHome('e2e-off')
    writeModelHealth(home, {
      dead: { hy3: { code: 11158, reason: 'x', at: Date.now() } },
      probed: {},
    })
    const models = await listWith(home, { modelAutoFilter: false })
    check('modelAutoFilter:false 时不做过滤', models.some((m) => m.id === 'hy3'))
  }

  // (d) 把剩下的模型全判死 → 不许返回空清单
  {
    const home = tmpHome('e2e-all')
    const dead = {}
    for (const m of FALLBACK_MODELS) dead[m.id] = { code: 11102, reason: 'x', at: Date.now() }
    writeModelHealth(home, { dead, probed: {} })
    const models = await listWith(home)
    check('全部判死时 listModels 仍非空', models.length > 0, `实际 ${models.length}`)
  }
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }

// ---- 6. 静态守卫：探针必须发流式请求 ----
//
// 实测（2026-12-01）：这个上游不支持非流式，`stream:false` 时**任何**模型都返回
// `11101 Non-stream chat request is currently not supported`。探针一旦发 false，
// 就永远问不出"模型是否存在"，全部落成 unknown，自动过滤彻底失效
// ——而且测试照样全绿（因为它不报错）。这是最难发现的那种失效。
console.log('— 静态守卫：探测请求的形态 —')
{
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')
  const probeBlock = src.match(/async function runModelProbe\(\)[\s\S]*?\n  \}/)
  check('找得到 runModelProbe 实现', !!probeBlock)
  if (probeBlock) {
    // ⚠️ 必须先剥掉注释再匹配：注释里写着"必须 stream: true"，
    // 不剥的话即使代码改回 false 也会匹配上——假绿（实测踩过）。
    const code = probeBlock[0]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\s\/\/.*$/gm, '')
    check('探测请求使用 stream: true（上游不支持非流式）',
      /stream:\s*true/.test(code), /stream:\s*false/.test(code) ? '仍是 stream: false' : '没写到 stream')
    check('探测请求带 max_tokens（控制探测成本）', /max_tokens:\s*\d+/.test(code))
    check('探测结果过 classifyModelFailure（不能只看状态码）', /classifyModelFailure\(/.test(code))
    check('探测前检查临时目录（测试不许联网）', /isTempHome\(/.test(code))
    check('遇到限流就提前收工', /NOT_MODEL_FAULT_CODES/.test(code))
  }
}

console.log(bad === 0 ? '\nPASS 模型可用性自动过滤' : `\n${bad} 项未通过`)
process.exit(bad ? 1 : 0)
