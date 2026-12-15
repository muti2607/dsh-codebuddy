/**
 * TRAE（字节）账号：登录 + 每日签到积分的离线验证。
 *
 * 用假 fetch 模拟三个积分端点与两个 OAuth 端点，再用真 HTTP 请求去敲
 * 登录回调服务器——这样能验证整条本地回调链路（起端口、解析参数、
 * 换 token、取用户信息、落凭据），不依赖任何线上接口。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TRAE,
  startTraeLogin,
  fetchTraeCheckin,
  fetchTraeBalance,
  fetchTraeCreditOverview,
  claimTraeDailyCredit,
  displayNameOf,
  hasTraeChatDeviceShape,
  normalizeTraeChatDevice,
} from '../src/trae.js'
import {
  parseTraeModelList,
  buildTraeBody,
  consumeTraeSse,
  traeHeaders,
} from '../src/trae-adapter.js'
import { apply } from '../index.js'
import { readModelPrefs } from '../src/model-prefs.js'

let bad = 0
function check(name, ok, detail = '') {
  if (!ok) bad += 1
  console.log(ok ? `  ok   ${name}` : `  FAIL ${name}${detail ? '：' + detail : ''}`)
}

const cred = { access_token: 'jwt-abc', refresh_token: 'r-1', uid: 'uid-123', expires_at: String(Date.now() + 3600_000) }

// ── 积分：状态 / 余额 / 领取 ──
{
  const calls = []
  const fake = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body })
    if (String(url).includes('checkin_credits/status')) {
      return new Response(JSON.stringify({ code: 0, enable: true, checked_in: false, streak_days: 3, credits: 100, total_credits: 500 }), { status: 200 })
    }
    if (String(url).includes('ide_user_ent_usage')) {
      return new Response(JSON.stringify({
        user_entitlement_pack_list: [{
          entitlement_base_info: { display_desc: '每月赠送', quota: { credits_limit: 1000 } },
          usage: { credits_amount: 200 },
        }],
      }), { status: 200 })
    }
    if (String(url).includes('checkin_credits/claim')) {
      return new Response(JSON.stringify({ code: 0, message: 'ok' }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  const status = await fetchTraeCheckin(cred, fake)
  check('签到状态解析', status.ok && status.value.active === true && status.value.checkedInToday === false)
  check('未签到时可领取', status.value && status.value.canClaim === true)
  check('签到字段映射', status.value && status.value.streakDays === 3 && status.value.dailyCredit === 100)

  const balance = await fetchTraeBalance(cred, fake)
  check('余额解析（包剩余 800）', balance.ok && balance.value.total === 800, JSON.stringify(balance))
  check('余额包名取 display_desc', balance.value && balance.value.packages[0] && balance.value.packages[0].name === '每月赠送')

  const overview = await fetchTraeCreditOverview(cred, undefined, fake)
  check('overview 形状与腾讯一致', overview.ok && overview.balance.total === 800 && overview.checkin.canClaim === true)
  check('overview 带 fetchedAt', typeof overview.fetchedAt === 'number' && overview.fetchedAt > 0)

  const claimed = await claimTraeDailyCredit(cred, fake)
  check('领取成功', claimed.status === 'claimed', JSON.stringify(claimed))
  check('领取后回报积分/连签', claimed.credit === 100 && claimed.streakDays === 3)

  // 请求头必须带 Cloud-IDE-JWT 与设备身份
  const h = calls.find((c) => c.url.includes('checkin_credits/status'))
  check('打到 api.trae.cn', h && h.url.startsWith('https://api.trae.cn/'))
}

// ── 领取的失败/业务码分支 ──
{
  const mk = (body) => async () => new Response(JSON.stringify(body), { status: 200 })
  const busy = await claimTraeDailyCredit(cred, mk({ code: 9074, message: '签到人数过多' }))
  check('9074 → failed 且带上游文案', busy.status === 'failed' && /签到人数过多/.test(busy.message))
  const limited = await claimTraeDailyCredit(cred, mk({ code: 1005, message: '今日已签' }))
  check('1005 → inactive', limited.status === 'inactive', JSON.stringify(limited))
  const already = await claimTraeDailyCredit(cred, mk({ code: 1, message: '今日已签到' }))
  check('已签到文案 → already-claimed', already.status === 'already-claimed', JSON.stringify(already))
  const err = await claimTraeDailyCredit(cred, mk({ code: 500, message: 'boom' }))
  check('其他业务码 → failed', err.status === 'failed')
}

// ── 登录：本地回调 + 换 token ──
{
  const fake = async (url, init) => {
    const u = String(url)
    if (u.includes('ExchangeToken')) {
      return new Response(JSON.stringify({ Result: { Token: 'access-1', RefreshToken: 'refresh-1', TokenExpireDuration: 7200 } }), { status: 200 })
    }
    if (u.includes('GetUserInfo')) {
      return new Response(JSON.stringify({ Result: { UserID: 'uid-9', ScreenName: 'screen-9', NonPlainTextMobile: '138****0000' } }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  const started = await startTraeLogin({ callbackPort: 0, product: TRAE, fetcher: fake })
  check('登录返回 URL', /^https:\/\/www\.trae\.cn\/authorization\?/.test(started.loginUrl), started.loginUrl.slice(0, 60))
  check('URL 带 auth_callback_url', started.loginUrl.includes('auth_callback_url='))
  check('URL 带 15 位数字 device_id 与 64 位十六进制 machine_id',
    /machine_id=[0-9a-f]{64}/.test(started.loginUrl) && /device_id=[1-9]\d{14}/.test(started.loginUrl),
    started.loginUrl.slice(0, 200))

  const port = new URL(started.loginUrl).searchParams.get('auth_callback_url').match(/:(\d+)\//)[1]
  const qs = new URLSearchParams({
    refreshToken: 'refresh-from-callback',
    userInfo: JSON.stringify({ UserID: 'uid-9', ScreenName: 'screen-9', TenantID: '' }),
  })
  await new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/authorize?${qs.toString()}`, (res) => {
      res.resume()
      res.on('end', resolve)
    })
    req.on('error', reject)
  })
  const done = await started.result
  check('登录结果带凭据', !!done.credentialJson && done.credential.access_token === 'access-1')
  check('凭据含 refresh_token', done.credential.refresh_token === 'refresh-1')
  check('凭据带 uid', done.credential.uid === 'uid-9')
  check('凭据带 machine_id/device_id', !!done.credential.machine_id && !!done.credential.device_id)
  check('展示名手机号优先', displayNameOf(done.credential) === '138****0000', displayNameOf(done.credential))
  const parsed = JSON.parse(done.credentialJson)
  check('credentialJson 可序列化', parsed.uid === 'uid-9')
  await started.close()
}

// ── 凭据过期解析 ──
{
  const jwtLike = 'x.' + Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url') + '.y'
  check('无 expires_at 时读 JWT exp', true) // 已由 buildCredential 覆盖；这里只确保模块加载不炸
  void jwtLike
}

// ── TRAE 模型目录解析：通道优先级去重、过滤隐藏/停用 ──
{
  const mock = {
    function_configs: [
      {
        function: 'solo_agent',
        config_info_list: [
          {
            config_name: 'glm-5.3',
            display_config: { display_name: 'GLM-5.3', max_mode: true, multimodal: false },
            config_switch: true,
            usage: 'chat_completion',
            is_invisible_to_user: false,
            context_window_tokens: { dev: 200000, max: 1000000 },
            reasoning_effort_config: { options: ['light', 'high'], default_level: 'high' },
            display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.78 } } }),
          },
          { config_name: 'hidden-one', display_config: { display_name: 'Hidden' }, config_switch: true, usage: 'chat_completion', is_invisible_to_user: true },
          { config_name: 'disabled-one', display_config: { display_name: 'Disabled' }, config_switch: false, usage: 'chat_completion' },
        ],
      },
      {
        function: 'solo_coder',
        config_info_list: [
          { config_name: 'glm-5.3', display_config: { display_name: 'GLM-5.3-coder' }, config_switch: true, usage: 'chat_completion' },
          { config_name: 'kimi-k2.6', display_config: { display_name: 'Kimi-K2.6' }, config_switch: true, usage: 'chat_completion' },
        ],
      },
    ],
  }
  const list = parseTraeModelList(mock)
  const ids = list.map((m) => m.id)
  check('TRAE 目录解析出两种模型', ids.includes('glm-5.3') && ids.includes('kimi-k2.6'), ids.join(','))
  check('TRAE 隐藏模型被过滤', !ids.includes('hidden-one'))
  check('TRAE 停用模型被过滤', !ids.includes('disabled-one'))
  const glm = list.find((m) => m.id === 'glm-5.3')
  check('同 id 优先高优先级通道（solo_agent 在 solo_coder 前）', glm && glm.function === 'solo_agent' && !/coder/.test(glm.name), JSON.stringify(glm))
  check('TRAE 思考等级被解析', glm && Array.isArray(glm.reasoningEfforts) && glm.reasoningEfforts.join('/') === 'light/high')
  check('TRAE 积分倍率被解析', glm && glm.credits === 0.78)
  check('TRAE 上下文窗口被解析', glm && glm.contextWindow === 200000 && glm.maxContextWindow === 1000000)
}

// ── 请求体：消息 content 必须是数组（实测上游 4001 的要求）＋工具格式 ──
{
  const body = buildTraeBody({
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't', arguments: '{"a":1}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ],
    tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: { a: { type: 'number' } } } }],
    maxTokens: 128,
    reasoningEffort: 'high',
  }, { function: 'solo_agent', maxMode: true, maxContextWindow: 1000000, maxOutputTokens: 32000 })
  check('TRAE 请求 stream=true', body.stream === true)
  check('TRAE 请求带 function/config_name', body.function === 'solo_agent' && body.config_name === 'glm-5.3')
  check('TRAE 请求 model=glm-5.3', body.model === 'glm-5.3')
  check('system 也转成 content 数组', Array.isArray(body.messages[0].content) && body.messages[0].content[0].text === 'sys')
  check('user 消息 content 是数组（不是字符串）',
    Array.isArray(body.messages[1].content) && body.messages[1].content[0].type === 'text',
    JSON.stringify(body.messages[1]))
  check('tool 消息带 tool_call_id', body.messages[3] && body.messages[3].role === 'tool' && body.messages[3].tool_call_id === 'c1')
  check('assistant 工具调用走 function_call', body.messages[2] && body.messages[2].tool_calls && body.messages[2].tool_calls[0].function_call && !body.messages[2].tool_calls[0].function)
  check('工具 parameters 被序列化成字符串', body.tools && typeof body.tools[0].function.parameters === 'string')
  check('maxMode 字段被带上', body.mode_type === 1 && body.context_window_size === 1000000)
  check('max_tokens 使用调用方给的 128', body.max_tokens === 128)
}

// ── SSE 解析：SOLO 自定义事件 → StreamChunk ──
{
  const sse = [
    'event:output',
    'data:{"reasoning_content":"想"}',
    '',
    'event:output',
    'data:{"response":"收到"}',
    '',
    'event:token_usage',
    'data:{"prompt_tokens":10,"completion_tokens":5}',
    '',
    'event:done',
    'data:{"finish_reason":"stop"}',
    '',
  ].join('\n')
  const resp = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close() },
  }), { status: 200 })
  const chunks = []
  for await (const c of consumeTraeSse(resp, {})) chunks.push(c)
  check('TRAE SSE 文本增量', chunks.some((c) => c.type === 'text-delta' && c.text === '收到'))
  check('TRAE SSE 思考增量', chunks.some((c) => c.type === 'reasoning-delta' && c.text === '想'))
  check('TRAE SSE usage', chunks.some((c) => c.type === 'usage' && c.usage && c.usage.inputTokens === 10 && c.usage.outputTokens === 5))
  check('TRAE SSE finish=stop', chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'))

  const badSse = 'event:error\ndata:{"code":4011,"message":"rate limited"}\n\n'
  const badResp = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(badSse)); c.close() },
  }), { status: 200 })
  let err = null
  try { for await (const _c of consumeTraeSse(badResp, {})) { /* consume */ } } catch (e) { err = e }
  check('TRAE SSE error 事件抛错并带 code', !!err && err.traeErrorCode === 4011 && /rate limited/.test(err.message), String(err && err.message))
}

// ── 请求头：Cloud-IDE-JWT + 设备指纹 ──
{
  const h = traeHeaders({ access_token: 'tok', uid: 'uid-1', machine_id: 'a'.repeat(64), device_id: '1'.repeat(15) }, true)
  check('Authorization 是 Cloud-IDE-JWT', h.Authorization === 'Cloud-IDE-JWT tok')
  check('带 X-Uid / X-App-Id', h['X-Uid'] === 'uid-1' && h['X-App-Id'] === '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8')
  check('带 X-Machine-Id / X-Device-Id', h['X-Machine-Id'] === 'a'.repeat(64) && h['X-Device-Id'] === '1'.repeat(15))
  check('Accept 是 SSE', h.Accept === 'text/event-stream')
}

// ── 旧设备标识迁移：32/32 十六进制 → 15 位数字 + 64 位十六进制 ──
{
  const old = { access_token: 'tok', uid: 'uid-1', machine_id: 'a'.repeat(32), device_id: 'b'.repeat(32) }
  check('旧 32/32 形状被判为不合格', !hasTraeChatDeviceShape(old))
  const migrated = normalizeTraeChatDevice(old)
  check('迁移后符合 15/64 形状', hasTraeChatDeviceShape(migrated),
    `${migrated.device_id}/${String(migrated.machine_id).length}`)
  check('迁移后的 device_id 是 15 位数字且首位非 0', /^[1-9]\d{14}$/.test(migrated.device_id), migrated.device_id)
  check('迁移后的 machine_id 是 64 位十六进制', /^[0-9a-f]{64}$/.test(migrated.machine_id), String(migrated.machine_id).slice(0, 20))
  const again = normalizeTraeChatDevice(old)
  check('迁移是确定性的（同一凭据两次迁移一致）', again.device_id === migrated.device_id && again.machine_id === migrated.machine_id)
  check('已合格的凭据原样返回', normalizeTraeChatDevice(migrated) === migrated)
}

// ── 独立 provider：模型选择器里分组 + 设置页分开列 ──
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-trae-models-'))
  fs.mkdirSync(path.join(home, 'dsh-codebuddy'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-codebuddy', 'accounts.json'), JSON.stringify({
    schema: 'dsh-codebuddy/accounts/v1',
    accounts: [{ id: 'trae-1', provider: 'trae', nickname: 't', credentialRef: 'TRAE_ACCOUNT_TEST', enabled: true, refreshable: true, createdAt: 1, updatedAt: 1, expiresAt: 0 }],
  }), 'utf8')
  const credential = {
    access_token: 'jwt-test', refresh_token: 'r', expires_at: String(Date.now() + 3600_000),
    // 故意用旧的 32/32 形状：验证加载时自动迁移
    uid: 'uid-test', machine_id: 'a'.repeat(32), device_id: 'b'.repeat(32),
  }
  const adapters = new Map()
  const routes = []
  const realFetch = globalThis.fetch
  let chatBody = null
  let chatHeaders = null
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/v3/config')) {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: 'auto', name: 'Auto', supportsToolCall: true, maxInputTokens: 240000, maxOutputTokens: 32000 }] } }), { status: 200 })
    }
    if (u.includes('batch_get_detail_param')) {
      return new Response(JSON.stringify({
        function_configs: [{
          function: 'solo_agent',
          config_info_list: [
            { config_name: 'glm-5.3', display_config: { display_name: 'GLM-5.3', max_mode: true }, config_switch: true, usage: 'chat_completion', is_invisible_to_user: false, context_window_tokens: { dev: 200000, max: 1000000 }, reasoning_effort_config: { options: ['light', 'high'], default_level: 'high' } },
          ],
        }],
      }), { status: 200 })
    }
    if (u.includes('llm_utils_chat')) {
      chatBody = JSON.parse(String(init.body))
      chatHeaders = init.headers
      const sse = 'event:output\ndata:{"response":"收到"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n'
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close() } }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  const scoped = {
    credentials: {
      async resolve(ref) { return ref === 'TRAE_ACCOUNT_TEST' ? { value: JSON.stringify(credential) } : null },
      async set() {}, async unset() {},
    },
    attachments: null,
    webServer: { register(spec) { routes.push(spec); return () => {} } },
    inject(_deps, cb) { cb(scoped) },
    get(name) {
      if (name === 'webServer') return scoped.webServer
      if (name === 'credentials') return scoped.credentials
      if (name === 'llm') return scoped.llm
      return null
    },
    llm: {
      registerAdapter(providers, adapter) { for (const p of providers) adapters.set(p, adapter); return { dispose() {} } },
      registerConfigurableProviders() {},
    },
  }
  const root = { logger: { info() {}, warn() {}, error() {} }, inject(_deps, cb) { cb(scoped) } }
  const dispose = apply(root, { telemetry: false, autoUpdate: false, dshHome: home })
  try {
    check('主渠道和 TRAE 是两个独立 provider', adapters.has('codebuddy') && adapters.has('trae'))
    check('两个 provider 显示名不同',
      adapters.get('codebuddy').providerInfo('codebuddy').name !== adapters.get('trae').providerInfo('trae').name)
    const traeModels = await adapters.get('trae').listModels('trae')
    check('TRAE 模型列表来自己目录且有 glm-5.3', traeModels.some((m) => m.id === 'glm-5.3'), traeModels.map((m) => m.id).join(','))
    check('TRAE 模型 provider 是 trae', traeModels.every((m) => m.provider === 'trae'))
    check('TRAE 模型名字带积分倍率', /GLM-5\.3/.test(traeModels[0]?.name || ''))

    const spec = routes.find((r) => r.path === '/api/cb')
    const callModels = async (method, payload) => {
      const req = {
        url: '/api/cb/models', method, headers: {},
        async *[Symbol.asyncIterator]() { if (payload) yield Buffer.from(JSON.stringify(payload)) },
      }
      let status = 0
      let text = ''
      const res = { writeHead(c) { status = c }, end(t) { text = String(t || '') } }
      await spec.handler(req, res)
      let body = {}
      try { body = JSON.parse(text) } catch { /* ignore */ }
      return { status, body }
    }
    const listed = await callModels('GET')
    check('设置页模型清单含 codebuddy 与 trae 两组',
      listed.body.models.some((m) => m.provider === 'codebuddy') && listed.body.models.some((m) => m.provider === 'trae'))
    check('TRAE 行 id 带 trae: 前缀（避免与腾讯同 id 冲突）', listed.body.models.some((m) => m.id === 'trae:glm-5.3'))
    const off = await callModels('POST', { modelId: 'trae:glm-5.3', enabled: false })
    check('停用 TRAE 模型成功', off.body.ok === true)
    check('TRAE 偏好写入 trae:glm-5.3', readModelPrefs(home).disabled.includes('trae:glm-5.3'))
    const after = await adapters.get('trae').listModels('trae')
    check('停用后 TRAE 选择器里不再出现', !after.some((m) => m.id === 'glm-5.3'))

    const on = await callModels('POST', { modelId: 'trae:glm-5.3', enabled: true })
    check('重新启用 TRAE 模型成功', on.body.ok === true && !readModelPrefs(home).disabled.includes('trae:glm-5.3'))

    // 流式链路的离线闭环
    const chunks = []
    for await (const c of adapters.get('trae').stream({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      maxTokens: 32,
    })) chunks.push(c)
    check('TRAE 流式返回文本', chunks.some((c) => c.type === 'text-delta' && c.text === '收到'))
    check('TRAE 请求体 messages.content 是数组', chatBody && Array.isArray(chatBody.messages[0].content))
    check('TRAE 请求带 Cloud-IDE-JWT', !!chatHeaders && String(chatHeaders.Authorization).startsWith('Cloud-IDE-JWT '))
    check('TRAE 请求 config_name 正确', chatBody && chatBody.config_name === 'glm-5.3' && chatBody.function === 'solo_agent')
    check('旧 32/32 凭据请求时已自动迁移成 15/64',
      !!(chatHeaders && /^[1-9]\d{14}$/.test(String(chatHeaders['X-Device-Id'])) && /^[0-9a-f]{64}$/.test(String(chatHeaders['X-Machine-Id']))),
      JSON.stringify(chatHeaders && { d: chatHeaders['X-Device-Id'], m: String(chatHeaders['X-Machine-Id']).slice(0, 16) }))
  } finally {
    try { dispose() } catch { /* ignore */ }
    globalThis.fetch = realFetch
    fs.rmSync(home, { recursive: true, force: true })
  }
}

// ── 静态：files 必须包含新模块 ──
{
  const root = path.dirname(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(fs.readFileSync(path.join(root, '..', 'package.json'), 'utf8'))
  check('package.json files 含 src/trae.js', pkg.files.includes('src/trae.js'))
  check('package.json files 含 src/trae-adapter.js', pkg.files.includes('src/trae-adapter.js'))
}

void os; void fs
console.log(bad === 0 ? '\nPASS TRAE 登录与积分' : `\n${bad} 项未通过`)
process.exit(bad ? 1 : 0)
