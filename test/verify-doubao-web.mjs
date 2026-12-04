/**
 * 豆包（网页版）provider —— 离线守卫。
 *
 * 这条链路有几处是**实测踩出来的**，每一条都曾经让功能静默失效：
 *
 *   1. 自己 `fetch` 发请求 → 缺 `a_bogus` / `msToken` 签名
 *      → 上游 710020202 common invalid param。必须用应用自己的 SSE 打开器。
 *   2. 不处理 `CHUNK_DELTA` 事件 → 正文只剩前两个字（实测 7391 收到 73）。
 *   3. `conversation_init_option` 写成 JSON 字符串 → 同样 710020202，
 *      抓包对比才发现它必须是**对象**。
 *   4. `local_conversation_id` 位数不对（抓包是 local_ + 16 位数字）。
 *   5. 页内运行时没版本校验 → 插件升级后页面里还跑旧逻辑，改代码毫无反应。
 *
 * 这些都是"测试全绿但功能不动"的类型，所以这里用静态守卫钉死。
 * 在线部分（真的连浏览器）不在默认套件里，属于人工验证。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  loopbackOrigin,
  isDoubaoPage,
  connectCDP,
  portOpen,
} from '../src/doubao-cdp.js'
import { DOUBAO_MODELS, DOUBAO_PAGE_SOURCE, DOUBAO_PAGE_VERSION, DEFAULT_BOT_ID } from '../src/doubao-page.js'
import { createDoubaoProvider, sessionKeyFor } from '../src/doubao-provider.js'

let bad = 0
function check(name, ok, detail = '') {
  if (!ok) bad += 1
  console.log(ok ? `  ok   ${name}` : `  FAIL ${name}${detail ? '：' + detail : ''}`)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const pageSrc = fs.readFileSync(path.join(here, '..', 'src', 'doubao-page.js'), 'utf8')
const providerSrc = fs.readFileSync(path.join(here, '..', 'src', 'doubao-provider.js'), 'utf8')

/** 去掉注释再匹配，避免注释里的字样造成假绿（这个坑踩过一次）。 */
const strip = (t) => t
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/\s\/\/.*$/gm, '')

console.log('— CDP 只能走回环 —')
{
  check('端口 9333 生成回环源', loopbackOrigin(9333) === 'http://127.0.0.1:9333')
  for (const badPort of [0, -1, 70000, 'abc', null]) {
    let threw = false
    try { loopbackOrigin(badPort) } catch { threw = true }
    check(`非法端口 ${JSON.stringify(badPort)} 被拒`, threw)
  }

  // 非回环的 ws 一律拒绝：这是安全边界，不能被"方便"掉
  let rejected = false
  try { await connectCDP('ws://evil.example.com:9222/devtools/page/x') } catch { rejected = true }
  check('拒绝非回环 CDP 地址', rejected)

  let rejected2 = false
  try { await connectCDP('http://127.0.0.1:9222/x') } catch { rejected2 = true }
  check('拒绝非 ws 协议', rejected2)

  check('只认 doubao.com 的 page',
    isDoubaoPage({ type: 'page', url: 'https://www.doubao.com/chat/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/A' }) === true)
  check('拒绝扩展后台页',
    isDoubaoPage({ type: 'background_page', url: 'https://www.doubao.com/chat/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/A' }) === false)
  check('拒绝别的主站',
    isDoubaoPage({ type: 'page', url: 'https://evil.com/doubao.com', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/A' }) === false)
  check('拒绝远端 ws',
    isDoubaoPage({ type: 'page', url: 'https://www.doubao.com/chat/', webSocketDebuggerUrl: 'ws://10.0.0.5:9333/devtools/page/A' }) === false)

  // 端口探测：本机随便挑一个几乎不可能占用的端口
  const closed = await portOpen(59217, 300)
  check('未监听端口返回 false', closed === false)
}

console.log('— 模型表 —')
{
  check('两个模型入口', DOUBAO_MODELS.length === 2, String(DOUBAO_MODELS.length))
  check('快速 = key 0', DOUBAO_MODELS[0].key === '0' && DOUBAO_MODELS[0].id === 'doubao-fast')
  check('专家 = key 3', DOUBAO_MODELS[1].key === '3' && DOUBAO_MODELS[1].id === 'doubao-expert')

  const provider = createDoubaoProvider({ cfg: { doubaoWeb: { port: 9333, autoLaunch: false } } })
  const a = provider.adapter
  const info = a.providerInfo()
  check('provider id = doubao-web', info.id === 'doubao-web', info.id)
  const list = await a.listModels()
  check('listModels 返回 2 个', list.length === 2, String(list.length))
  check('只声明文本输入（不谎报图片）',
    list.every((m) => Array.isArray(m.inputModalities) && m.inputModalities.length === 1 && m.inputModalities[0] === 'text'))
  const resolved = await a.resolveModel('doubao-web', 'doubao-expert')
  check('resolveModel 认专家 key', resolved.id === 'doubao-expert', resolved.id)
  check('resolveModel 有上下文窗口', resolved.context && resolved.context.contextWindow > 0)
  check('未知 model 回落到第一个', (await a.resolveModel('doubao-web', 'nope')).id === 'doubao-fast')
  provider.dispose()
}

console.log('— 会话指纹 —')
{
  const first = { role: 'user', content: [{ type: 'text', text: '记住 7391' }] }
  const k1 = sessionKeyFor([first])
  const k2 = sessionKeyFor([first, { role: 'assistant', content: [{ type: 'text', text: '好的' }] }, { role: 'user', content: [{ type: 'text', text: '几？' }] }])
  check('同一会话不同轮次 → 同一个指纹', k1 === k2, k1 + ' vs ' + k2)
  const k3 = sessionKeyFor([{ role: 'user', content: [{ type: 'text', text: '别的问题' }] }])
  check('不同首条消息 → 不同指纹', k1 !== k3)
}

console.log('— 页内运行时守卫（抓过的坑，逐条钉死） —')
{
  const code = strip(pageSrc)

  check('用应用自己的打开器（不是裸 fetch 发请求）',
    /mods\.opener\s*\(/.test(code) && !/await fetch\(\s*url/.test(code))
  check('处理 CHUNK_DELTA（漏了正文会被截成两个字）',
    /'CHUNK_DELTA'/.test(code))
  check('conversation_init_option 是对象，不是 JSON 字符串',
    /conversation_init_option\s*=\s*\{\s*need_ack_conversation/.test(code))
  check('conversation_init_ext 是对象，不是 JSON 字符串',
    /conversation_init_ext\s*=\s*\{\s*model_item_key/.test(code))
  check('local_conversation_id 按 16 位数字生成（位数错会 invalid param）',
    /for\s*\(\s*let i\s*=\s*0;\s*i\s*<\s*16/.test(code))
  check('结束判定只认 finish_reason_chat（认 is_finish 会截断正文）',
    /finish_reason_chat/.test(code) && !/ext\.is_finish\s*===\s*'1'\s*\)\s*return finishOnce/.test(code))
  check('require 用随机 chunk id（用 0 会撞号失败）',
    /Math\.random\(\)\s*\*\s*1e9/.test(code))
  check('按源码特征找模块，不写死模块 id',
    /findIds\(|findModuleIds|includes\(needle\)/.test(code))
  check('genral 任务参数只发 server_do_compare（多字段会被判非法）',
    /general_task_param:\s*\{\s*server_do_compare:\s*true\s*\}/.test(code))

  check('注入了版本号并导出', typeof DOUBAO_PAGE_VERSION === 'number' && DOUBAO_PAGE_VERSION > 0)
  check('页内对象带同一个版本号', new RegExp(`window\\.__dshDoubao\\s*=\\s*\\{\\s*version:\\s*${DOUBAO_PAGE_VERSION}`).test(code))
  check('注入源码是一个立即执行的函数表达式', /^\(function |^\(\s*\(\s*\)/.test(DOUBAO_PAGE_SOURCE.trim()) || DOUBAO_PAGE_SOURCE.trim().startsWith('(function'))
  check('注入源码能通过语法解析', (() => {
    try { new Function('return ' + DOUBAO_PAGE_SOURCE) } catch { return false } // eslint-disable-line no-new-func
    return true
  })())
}

console.log('— 通道守卫 —')
{
  const code = strip(providerSrc)
  check('按版本号判断是否需要重新注入（否则升级后跑旧逻辑）',
    /DOUBAO_PAGE_VERSION/.test(code) && /__dshDoubao\.version/.test(code))
  check('浏览器没开时给出可执行的启动命令', /launchCommand\(\)/.test(code))
  check('DEFAULT_BOT_ID 有值', /^\d+$/.test(String(DEFAULT_BOT_ID)))
}

console.log(bad === 0 ? '\nPASS 豆包（网页版）provider' : `\n${bad} 项未通过`)
process.exit(bad ? 1 : 0)
