// Client half 静态检查：模块格式、注册点、路由分组、无令牌持久化。
import fs from 'node:fs'
const src = fs.readFileSync('client.js', 'utf8')
const checks = {
  'window.__ModuleLoader__.load': src.includes('window.__ModuleLoader__.load('),
  "模块 id = dsh-codebuddy": /id:\s*'dsh-codebuddy'/.test(src),
  'inject 含 slots 与 locale': /inject:\s*\[[^\]]*'slots'[^\]]*'locale'/.test(src),
  '注册 settings.section': src.includes("ctx.slots.inject('settings.section'"),
  '注册 locale': src.includes('ctx.locale.register(NS, DICT)'),
  '起登录 /login?provider=': src.includes('/login?provider='),
  // 用户要求删掉账号区的「添加 WorkBuddy」按钮（后端仍保留 workbuddy 支持）
  '设置页没有「添加 WorkBuddy」按钮': !src.includes("startLogin('workbuddy')") && !src.includes('addWork'),
  '轮询 /login?accountId=': src.includes('/login?accountId='),
  '账号接口 /accounts': src.includes("'/accounts'"),
  '更新走 apiMain/update': src.includes("apiMain('/update"),
  '版本走 apiMain/version': src.includes("apiMain('/version'"),
  '拼接错误路径不存在': !src.includes('/api/cb/codebuddy'),
  '不落盘令牌': !/localStorage|sessionStorage/.test(src),
  '提供停用与删除': src.includes("'setEnabled'") && src.includes("'delete'"),
  '有等待授权文案': src.includes('waiting'),
  '清理轮询定时器': src.includes('clearInterval'),
  // 取消登录必须通知 host：只 setLogin(null) 会让 TRAE 的回调服务器
  // 一直占着端口直到 10 分钟超时（自测发现的真实 bug）。
  '取消登录会调 DELETE': /cancelLogin[\s\S]{0,400}method:\s*'DELETE'/.test(src),
  '取消按钮调 cancelLogin': /cancelLogin\(login\.accountId\)/.test(src),
  // 模型必须按 provider 分组：TRAE 的模型集合与 CodeBuddy/WorkBuddy 完全不同。
  '模型按 provider 分组': src.includes('cb_modgrouphead') && src.includes("m.provider || 'codebuddy'"),
  'TRAE 分组有独立标题': src.includes('modelsGroupTrae'),
  // ── 积分 ──
  '积分查询走 /credits': src.includes("api('/credits'"),
  '领取走 /credits/claim': src.includes("api('/credits/claim'"),
  // 领取后必须**带 fresh** 重查：不带 fresh 会命中磁盘快照，界面显示旧余额
  // （实测：点完领取积分数字不变，就是这个原因）。
  '领取后带 fresh 重查余额': /claimCredits[\s\S]{0,1200}loadCredits\(false,\s*true\)/.test(src),
  '不落盘积分': !/localStorage/.test(src),
  // ── 自更新 ──
  '只有可更新时才给「立即更新」按钮': /update && update\.available && update\.updatable\s*\?/.test(src),
  '本地安装时给出重装说明': src.includes('updateLocalHint'),
  '重装说明含官方命令': src.includes('dsh plugin --profile desktop add github:'),
}
let bad = 0
for (const [k, v] of Object.entries(checks)) {
  console.log((v ? 'OK   ' : 'FAIL ') + k)
  if (!v) bad += 1
}
console.log(bad === 0 ? '\nclient.js 静态检查全部通过' : `\n${bad} 项未通过`)
process.exit(bad ? 1 : 0)
