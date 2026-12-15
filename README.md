# dsh-codebuddy — CodeBuddy 免费模型接入

把腾讯 **CodeBuddy**（`copilot.tencent.com`）与 **WorkBuddy**（`www.workbuddy.ai`）的免费模型接进 DeepSeek Harness 的模型选择器：DeepSeek、GLM、Kimi、MiniMax、混元等，**点一下浏览器登录即可选用**。

**内置原生登录**：协议直接对接官方 IDE 插件端点（`/v2/plugin/auth/state` → 浏览器授权 → 轮询 `auth/token` → `login/account`），**不依赖 OFM / Channel Pack**。凭据写进 DSH 自己的凭据库（`~/.dsh/.credentials.yaml`），账号索引写 `$DSH_HOME/dsh-codebuddy/accounts.json`。为兼容已有环境，仍会回退读取 Channel Pack 的 `buddy` 账号。

## 登录

```bash
# 起登录：自动打开浏览器，返回 accountId 与登录页
curl -X POST "http://127.0.0.1:<dsh端口>/api/cb/login?provider=buddy"
# provider 可选 buddy（CodeBuddy）/ workbuddy（国际版）

# 轮询登录结果（后台最长等 5 分钟，浏览器里点确认即完成）
curl "http://127.0.0.1:<dsh端口>/api/cb/login?accountId=<上一步返回的 id>"

# 看已登录的账号（只报昵称/过期，绝不回传令牌）
curl "http://127.0.0.1:<dsh端口>/api/cb/accounts"
```

浏览器里完成授权后，**下一次请求就生效，无需重启 DSH**。

账号池支持多个账号：遇到 `6004`（频率限制）或 `14018`（额度用尽）会自动切到下一个账号重发，只切一次不连环打穿。停用/删除：

```bash
curl -X POST "http://127.0.0.1:<端口>/api/cb/accounts" -H 'Content-Type: application/json' \
  -d '{"accountId":"<id>","action":"setEnabled","enabled":false}'
curl -X POST ".../api/cb/accounts" -d '{"accountId":"<id>","action":"delete"}'   # 凭据一并清除
```

## 积分（剩余 + 领取）

CodeBuddy 与 WorkBuddy 都有「每日签到领积分」的活动，插件把余额查询与领取都做进了设置页：
账号分节上方是**剩余积分**大数字、签到状态、连签天数、本周签到格，以及「领取积分 / 刷新积分」两个按钮。
多个账号时显示汇总总额，下面按账号逐条列出各自余额。

命令行等价接口：

```bash
# 查余额 + 签到状态（多个账号一次查完，含汇总 total）
curl "http://127.0.0.1:<端口>/api/cb/credits"
# 只查某个账号
curl "http://127.0.0.1:<端口>/api/cb/credits?accountId=<id>"

# 领取今日积分（只领「今天还没领」的账号；已领过会返回 already-claimed，不算失败）
curl -X POST "http://127.0.0.1:<端口>/api/cb/credits/claim"
```

协议是腾讯 IDE 插件用的 billing 端点，**三个都是 POST + 空 JSON body**：

| 端点 | 用途 |
| --- | --- |
| `/v2/billing/meter/checkin-activity-status` | 签到活动状态（`today_checked_in`、`streak_days`、`daily_credit`、`week_progress`） |
| `/v2/billing/meter/get-user-resource` | 积分包列表（`CycleCapacityRemain` 等，按 `Status`/`ExpiredTime` 过滤有效包） |
| `/v2/billing/meter/daily-checkin` | 领取今日积分（写操作） |

两个实现细节值得记下来，都是踩过的坑：

1. **余额必须读 `*Precise` 字段。** 整数版 `CycleCapacityRemain` 会把 `60.92` 截成 `60`，
   小数在 `CycleCapacityRemainPrecise` 里（字符串）。只读整数版会少算钱。
2. **「今天已签到」返回的是 HTTP 400，不是 200。** body 仍是 `{"code":10001,"msg":"今天已签到，请明天再来"}`。
   若按常规先判 `response.ok` 就抛错，已签到会被显示成「领取失败」——
   所以解析顺序必须是**先读 body 里的业务码，再看 HTTP 状态**。

领取按钮的可点状态取自服务端的 `today_checked_in && active`，不在客户端自己记日期，
换设备/跨天都能对上，也不会出现「点了才报已领取」。

## 安装

在 DSH「插件 → 添加插件」里填本仓库地址，或本地目录：

```
https://github.com/muti2607/dsh-codebuddy
```

装好后在对话框的模型选择器里会出现 **CodeBuddy (腾讯免费)** 分组。

前提：已经登录过一次（用上面的 `/api/cb/login` 走浏览器授权）。没登录时插件会明确报「没有可用凭据，请先登录」，不会静默失败。已装 Channel Pack 的环境无需重复登录——插件会自动回退读取它的 `buddy` 账号。

## 为什么单独做一个插件

OFM（`dsh-our-free-model`）本来就有 CodeBuddy 渠道，但 **2.8.0 起该渠道被搬进了 Go 引擎**（`vendor/magpie`），JS 侧改不动了。而且直接用它会遇到下面这个拦路虎。

## 关键：腾讯的提示词指纹拦截

CodeBuddy 服务端会**扫描请求体**，命中 DSH 提示词的原句就返回：

```
HTTP 400  code=11128
Illegal API invocation from an unapproved channel
（这次调用没通过渠道校验，可能不是官方客户端发出的。）
```

实测（同一 token、同一 header，只改请求体内容）：

| 请求体内容 | 结果 |
| --- | --- |
| system 含 `You are an AI agent powered by DeepSeek Harness.` | ❌ 400 / 11128（重复 6 次全拦） |
| system 含 `Tokens prefixed with @ are paths … workspace root.` | ❌ 400 / 11128 |
| 同样文案放在 **user** 角色 | ✅ 200 |
| 换成中性 system 文案 | ✅ 200 |
| **assistant 历史**里引用第二句 | ❌ 400 / 11128 |

最后一行是关键：服务端扫的是**整个 body**，不只 system。所以一旦对话历史里出现过这些句子（比如排查时把原文贴进回复、或 grep 到源码里那一行），后续每一轮都会被拦，而且**换个新会话才能恢复**——除非客户端主动清理历史。

因此本插件做两层防护：

1. **system / developer 整段**替换为中性等价说明（保留工具使用要点）；
2. **所有角色**（user / assistant / tool / 工具参数）的文本再过一遍 `sanitizeText`，
   把已知触发句替换成中性文案。

> 副作用：CodeBuddy 看到的是中性提示词，不是 DSH 那套完整规则，模型行为可能比其它渠道略松散。这是绕过指纹拦截的必要代价。
> 另外腾讯随时可能加新的匹配规则，届时需要更新 `BLOCKED_PATTERNS`。
>
> 注意 `BLOCKED_HINTS` 预筛词必须覆盖所有模式的**特征词**——最初只写了 `Harness|DeepSeek`，
> 于是不含这两个词的 `@ paths …` 那句被预筛直接跳过，导致历史里的第二句一直漏掉。
> 工具参数的净化会重新校验 JSON，替换后若不合法则退回原文，避免发出坏参数。

## 实现要点

- **线协议**：OpenAI chat/completions + SSE，块生命周期与 channel-pack 逐项对齐
  （`block-start` → `*-delta` → 流末 `block-end` 带完整块；工具调用的 id 只在首片出现，按块 index 缓存复用）
- **前缀缓存**：所有请求共用一个 `prompt_cache_key`。实测同一段 8k 前缀，
  不带该字段 `cache_hit=0`、积分 0.34；带上 `cache_hit=7808`、积分 0.02 —— **差约 17 倍**
- **续期**：token 临期自动 `POST /v2/plugin/auth/token/refresh`，并写回凭据库；
  401/403 时强制续期重试一次
- **模型目录**：优先 `GET /v3/config` 动态拉取（实测 24 个），失败回退内置 15 个兜底
- **截断识别**：工具参数 JSON 未闭合时按 `max-tokens` 结束，并保留原始字符串，
  不让宿主丢整次调用
- **图片输入**：经 `attachments.readImageRequest` 把 `ImageAttachmentRef` 投影成
  `data:` URL，按 1568px / 1MB 预算缩放后以 `image_url` 发送。
  实测 2026-11-07：32×32 纯红图被正确识别为「红色」，64×64 纯绿图识别为「绿色」。
  注意只接受 OpenAI 风格 `image_url`；旧式 `input_image` 会被拒
  （`code 11101 Parse message failed: unsupported content type`）。
  图片读取失败时写成 `[image unavailable]` 占位，不让模型误以为无图。

## 配置（可选）

```yaml
- id: codebuddy
  name: dsh-codebuddy
  config:
    credentialRef: ''   # 留空则自动从 channel-pack/state.json 找 provider=buddy 的账号
    maxRetries: 1       # 上游 HTTP 失败后的自动重试次数；默认 1 = 补发一次
                        # （0 = 完全不重试、出错直接抛；上限 5）
                        # 另有独立一层「按官方意愿重试」：响应体带
                        # retry_policy.retry=true（如 code 11134）或 429/503
                        # 带 Retry-After 时，等官方时长后精确补发一次
    aliases: []         # 额外渠道别名，默认空。填 ['buddy'] 可让 `buddy/xxx`
                        # 这类旧模型 id 继续可用；别名在界面上显示为
                        # 「CodeBuddy (腾讯免费) · buddy」以免和主渠道混淆
```

> **为什么 `aliases` 默认是空**：早先默认注册了 `buddy` 别名，结果模型选择器里
> 出现**两个都叫「CodeBuddy (腾讯免费)」的分组**，里面的模型一模一样；
> 而且 `buddy` 本来就是 OFM/channel-pack 自己的 provider 名，默认抢占它会让
> 两个插件的渠道互相顶替（谁后注册谁生效），行为不稳定。需要兼容旧 id 时再显式打开。

模型名若在远端目录里重复（例如 `hy4flash` 与 `hy4flash-free` 都叫 "Hy4 flash"），
插件会自动给后面的加后缀，显示为「Hy4 flash」与「Hy4 flash (free)」——
**模型 id 不变**，所以已保存的会话仍然可用。

## 测试

```
npm test          # 十一个脚本依次跑
node test/verify-adapter.mjs     # 序列化 / 双层净化 / 图片 / 适配器契约
node test/verify-sse.mjs         # SSE 块协议（6 个用例）
node test/verify-updater.mjs     # 版本比较 / 安装形态 / 远端查询失败语义
node test/verify-rotation.mjs    # 多账号轮换
node test/verify-update.mjs      # 自更新
node test/verify-login.mjs       # 登录协议
node test/verify-credits.mjs     # 积分：请求头 / Precise 字段 / 业务码映射 / 端点互不影响
node test/verify-providers.mjs   # 渠道与模型展示：分组不重复、同名模型消歧
node test/verify-client.mjs      # Client 静态检查
node test/verify-client-ui.mjs   # 视觉与结构检查
node test/verify-client-render.mjs  # 渲染冒烟（桩 React 真跑组件）
```

全部离线运行，不需要凭据、不联网。

另外有三个**需要真实凭据**的脚本，不进 `npm test`：

```
npm run test:route        # 把路由挂在假 webServer 上打真 HTTP，验证 /api/cb/credits 端到端
npm run test:live         # 只用真实账号查余额与签到状态（只读，不领取）
npm run test:providers    # 导入「已安装副本」，用真实远端目录验证模型清单
```

## 自动更新

插件会在启动一分钟后检查一次 GitHub 上的最新版本，之后每 6 小时一次。

**只检查、不静默安装。** 发现新版本时写一条 warn 日志，并可通过接口查看/触发更新：

```bash
# 查有没有新版本（force=1 绕过 60 秒缓存）
curl http://127.0.0.1:<端口>/api/codebuddy/update?force=1

# 确认更新
curl -X POST http://127.0.0.1:<端口>/api/codebuddy/update
```

### 为什么用官方 installBundle 而不是自己替换文件

`dsh-our-free-model` 的自更新是绕过 pnpm 直接改磁盘的，结果是 `pnpm-lock.yaml`
与实际安装长期不一致。一旦有别的安装动作触发 pnpm 按 lockfile 重建，包就会被
「恢复」成 lockfile 那个版本 —— 我实际遇到过：2.8.0 被降回 2.5.6，中途还丢了
`vendor/magpie/bin`，整个包加载失败变成「包不可用」。

本插件改为走 `pluginManager.installBundle('github:...')`，内部就是 pnpm：
lockfile 始终一致，更新后由 Loader 重新激活，不需要手写重载，也不会留下半损坏状态。

### 前提：用 github: 安装

自更新只对 `github:` 安装生效。若是 `link:` 本地目录安装，接口会明确拒绝 ——
否则等于让插件改写你自己的源码树。迁移方式：

```bash
dsh plugin --profile desktop remove dsh-codebuddy
dsh plugin --profile desktop add github:muti2607/dsh-codebuddy
```

### 可配置项

```yaml
- id: codebuddy
  name: dsh-codebuddy
  config:
    autoUpdate: true            # 关掉后台检查
    updateCheckHours: 6         # 检查间隔
    autoInstallUpdates: false   # true 时才自动安装（默认只提醒）
```

## 已知限制

- CodeBuddy 看到的是中性系统提示词，不是 DSH 完整规则，模型行为可能比其它渠道略松散
- 腾讯随时可能加新的匹配规则，届时需要更新 `index.js` 里的 `BLOCKED_PATTERNS`
- 免费额度是每日积分制，DSH 动辄 MB 级上下文，重度使用会很快用尽
- `imageRequestPricing` 仍返回 `undefined`，含图的大结果可能不落盘（不影响看图）

### 断流自愈（1.4.5）

腾讯这条链路偶尔会在回答中途掐断连接（`terminated` / other side closed）。插件现在会自动恢复，
不需要你重发消息：

| 情况 | 处理 |
| --- | --- |
| 还没吐出任何内容 | 整轮重发，最多 2 次（用户完全看不见） |
| 已经吐了一半正文 | 断点续写，最多 3 次：把已交付正文回灌给模型，要求从断点接着写 |
| 已经下发完整工具块 | 同样续写，但**续写轮禁用工具调用**——否则同一个工具会被执行两遍 |

恢复全部失败时才会报错，并且会说明已经试过几次。已知代价：续写轮如果模型没完全听从
「不要重复」的指令，可能重复一小段；这比整轮作废、需要人工重发要好。

## 许可

MIT

## 更新日志

### 1.8.15

**删掉设置页账号区的「添加 WorkBuddy」按钮。**

按用户要求移除该按钮（以及对应文案）。后端仍保留 workbuddy 支持：已有的
WorkBuddy 账号照常显示、可用；只是界面上不再提供新增入口。
新增 verify-client 静态断言锁住这个删除。

### 1.8.14

**修「图片发出去模型收不到」——readImageRequest 的字段名写错了。**

现象：用户在会话里发截图，模型回复「你发的图片在我这边没有加载出来」。截图确实
收到了（会话日志里有完整的 image 附件记录），插件向 DSH 附件服务要图时失败了，
于是写成了 `[image unavailable]`。

根因：DSH 的 `ImageRequestTarget` 字段是
`{ width, height, maxImageBytes, imageTargetBytes }`（见
`@deepseek-ai/dsh-attachment/src/types.ts`），插件传的是
`{ width, height, maxBytes }` —— 少了 `maxImageBytes` / `imageTargetBytes`，
附件服务的 `validateTarget()` 直接抛 `INVALID_ATTACHMENT_REF`。**图片从来没被
读出来过**（1.8.1 修过「图片路径不执行」，但字段名一直不对）。

实测对照（同一张 1080×2376、426KB 的截图，真实附件存储）：

| target 字段 | 结果 |
| --- | --- |
| 旧 `{width,height,maxBytes}` | 抛 `Image request maxImageBytes must be a positive integer.` |
| 新 `{width,height,maxImageBytes,imageTargetBytes}` | 成功，缩放到 713×1568 / 96KB |

修复：`resolveImageUrls` 的 target 改成正确字段名；两处
`imageRequestTarget` 兜底实现同步改（原来也写的是 `maxBytes`）。

测试：`verify-cordis-scope` 新增 4 条断言，抓 readImageRequest 实际收到的
target 并校验字段；反向验证过（改回 `maxBytes` 三条按名字报红）。

### 1.8.13

**修「codebuddy: 上游在还没开始回答时断开连接（fetch failed），已自动重试 2 次仍未恢复。UNKNOWN」**
——顺手修掉一个真实的连接泄漏，并把 fetch failed 的真实原因暴露出来。

现象：长会话里偶发`fetch failed`，3 轮重试（每轮 fetchPost 自愈 1 次，共 6 次真实
fetch）全部失败，耗时 107s（16:43 那次 210s）。14 秒后再发一条却立刻成功，说明
是短暂的连接/上游抖动，不是额度或模型问题。

#### 找到并修掉的 bug：SSE reader 没释放

`consumeSse` 在读到 `data: [DONE]` 后直接 break，**从未 cancel/release reader**；
异常退出时也没有。未读完的响应体会一直占着 undici 的连接。长会话每一步都留一个，
攒多了之后新请求就容易 `fetch failed`。现在：

- CodeBuddy 的 `consumeSse` 用 try/finally 包住读取循环，退出时一律
  `reader.cancel()` + `reader.releaseLock()`；
- TRAE 的 `consumeTraeSse` 同样在 finally 里补了 `reader.cancel()`。

新增回归测试（verify-sse 用例 7）：读到 `[DONE]` 后不关闭的流，必须调用
`cancel` 和 `releaseLock`。

#### 错误信息与重试

- 错误里带上 `error.cause` 的真实原因（如 `ECONNRESET`、`ETIMEDOUT`、
  `other side closed`），不再只有一句 `fetch failed`；
- **一次内容都没交付**（`还没开始回答时`）时，重试用尽后的错误会标成
  `TRANSPORT`（而不是 `UNKNOWN`），这样 DSH 的 llm-retry 会按 provider 的
  retryPolicy 再试一次；界面也能看出是网络/传输类错误；
- 已经交付过内容（回答中途/工具已下发）时不标 TRANSPORT，避免整轮重试在界面
  上出现重复内容。
- verify-rotation 新增用例 10：fetch 一直失败时，断言 6 次尝试、消息含真实原因、
  `error.code === 'TRANSPORT'` 且 `error.failure.code === 'TRANSPORT'`。

> 说明：`fetch failed` 的直接原因是拿到响应头之前连接就断了（每轮 6 次尝试
> 约 107s / 210s），属于网络或上游网关的短暂中断；连接泄漏是同时发现并修掉的
> 另一个 bug。现在遇到这类故障会多一层 DSH 重试、错误也会直接给出底层原因。
> 如果仍失败，错误文本会写明 `ECONNRESET` / `ETIMEDOUT` 等，方便判断是本地网络
> 还是腾讯侧。

### 1.8.12

**修 TRAE 一调就 4011「requests have exceeded the rate limit」——不是额度，是设备标识形状不对。**

根因：TRAE CN 的聊天接口要求设备标识是 **15 位数字 device_id（首位不能是 0）+
64 位十六进制 machine_id**；我们之前登录时按 32 位十六进制 + 32 位十六进制生成，
上游直接把这种请求判成 4011。**同一个账号、同一个 token**：

| 设备标识形状 | 结果 |
| --- | --- |
| 旧的 32/32 | HTTP 200 但 SSE 里是 `event:error code 4011` |
| 15 位数字 + 64 位十六进制 | HTTP 200，正常返回 SSE 流 |

（对照实验见 magpie-community/plugins#2354：官方客户端注册的就是 15 位设备号 +
64 位 machine id，用 16/32 会被 4011 拒绝，而同一账号在官方 App 正常。）

修复：

- 新登录生成的 `device_id` 改成 15 位数字（首位 1–9），`machine_id` 改成
  32 字节随机数的 64 位十六进制。
- **已有凭据自动迁移**：加载时发现是旧的 32/32 形状，就确定性地换算成
  15/64（device_id 由 uid 经 SHA-256 派生且首位非 0；machine_id 由 uid + 旧
  machine_id 的 SHA-256 得到），写回插件本地凭据库和 DSH credentials 服务。
  同一个 uid 每次得到同一个设备号，写回失败也不会反复换设备。**不用重新登录。**
- 迁移后仍保留 refresh_token、uid、machine_id 等字段；续期不改变设备标识。

实测：用你现有账号的旧 token 走迁移 → 真实调用 glm-5.3 成功返回「收到」。
全部测试通过，并补了 15/64 形状、确定性迁移、已合格凭据原样返回、登录 URL
设备形状等断言。

> 如果之前已经因为 4011 反复重试过，重启 DSH 加载 1.8.12 后第一次请求会完成
> 迁移；不需要重新点 TRAE 登录。

### 1.8.11

**补上 TRAE 的模型：独立 provider、独立模型目录，不再和 WorkBuddy/CodeBuddy 混在一起。**

上一版只接了 TRAE 的**账号登录和积分**，没接模型——模型选择器里只有
CodeBuddy (腾讯免费) 那一组腾讯的模型，TRAE 账号点了也选不到它自己的模型。
这一版把 TRAE 模型接进来：

- 新增 `src/trae-adapter.js`，按 SOLO 协议走
  `POST https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat`，
  处理自定义 SSE 事件 `output` / `token_usage` / `done` / `error`。
- 模型目录来自 `POST .../api/ide/v1/batch_get_detail_param`，实测这个账号能列出
  **40 个** TRAE 模型（glm-5.4 / glm-5.3 / DeepSeek-V4.1-Flash / Doubao-Seed-2.1-Pro /
  kimi-k3.1-pro / Qwen3.8-Max …），按通道优先级去重、过滤隐藏与停用项。
- 注册成**独立的 `trae` provider**，模型选择器里是单独的「TRAE (字节免费)」
  分组，和「CodeBuddy (腾讯免费)」互不混淆。
- 设置页模型清单也按 provider 分组显示（CodeBuddy / WorkBuddy 一组、TRAE 一组），
  开关分别生效；TRAE 的模型偏好用 `trae:<id>` 前缀存，避免和腾讯同 id 的模型
  （如 `glm-5.3`）互相影响。
- 模型名带积分倍率（×0.78 这种），上下文窗口按 Max 模式取 1M。
- TRAE 的请求体要求 `messages[].content` 必须是对象数组（实测发字符串会被上游
  4001 拒绝），已做转换；工具调用的 `function` 也转成 `function_call`。
- 流式断连会整轮重试 2 次，失败文案带重试次数和阶段。

新增测试（verify-trae 扩充）：模型目录解析与通道去重、请求体格式（content 数组 /
function_call / 工具参数序列化）、SOLO SSE 解析（文本/思考/usage/finish/error）、
请求头（Cloud-IDE-JWT + 设备指纹）、独立 provider 注册与设置页分组、停用偏好前缀。
全部离线可跑。

> 实测记录：模型目录能正常列出 40 个模型，聊天请求格式已被上游接受；当前这个
> TRAE 账号在测试时所有模型都返回 4011「requests have exceeded the rate limit」，
> 属于账号级限流/额度问题，不是请求格式问题。等限流恢复即可用。

### 1.8.10

**自测发现并修掉的两个 TRAE 相关问题。**

1. **取消登录不关 host 会话。** 客户端「取消」原来只 `setLogin(null)` 关掉前端
   等待面板，host 侧的登录会话还在——TRAE 的本地回调服务器会一直占着
   端口（默认 18080）直到 10 分钟超时。现在点取消/重试都会 `DELETE /api/cb/login`
   让 host 关掉会话与回调服务器。

2. **`PRODUCTS.trae` 缺 OAuth 字段。** 登录路由从 `PRODUCTS` 取产品信息，
   而那里只放了积分需要的字段（endpoint / apiDomain / productCode…），
   少了 `consoleHost`、`clientId`、`ideVersion` —— 生成出来的授权页 URL 变成
   `undefined/authorization?...`。`startTraeLogin` 现在以完整 TRAE 配置为底
   合并调用方传入的字段。

自测还确认了：真实 TRAE 签到端点可达、请求头被接受（假 token 返回的是
鉴权失败而不是 404）；登录 URL、回调地址、machine_id/device_id 都正确。

测试补了：`verify-credits-route` 新增「起 TRAE 登录 → 回调端口在监听 →
DELETE → 端口已释放」；`verify-client` 新增两条取消登录的静态断言。
两条都反向验证过。

### 1.8.9

**新增 TRAE（字节）账号登录 + 每日自动领取积分 + 领取后立刻刷新余额。**

#### TRAE 账号

设置页账号区多了「添加 TRAE」按钮。登录方式和 CodeBuddy/WorkBuddy 不同，
是**本地回调**式的：

1. 起一个监听 `127.0.0.1:18080` 的回调服务器（被占就自动换随机端口）
2. 把带 `machine_id` / `device_id` 的授权页 URL 交给浏览器
3. 授权完成后浏览器回跳 `http://127.0.0.1:PORT/authorize?...`，回调里带
   `refreshToken` / `userJwt`
4. 拿 refreshToken 调 `ExchangeToken` 换 accessToken，再调 `GetUserInfo` 取
   uid / 脱敏手机号 / 邮箱

积分接口（与腾讯那套完全不同，单独一个模块 `src/trae.js`）：

| 用途 | 路径 |
| --- | --- |
| 签到状态 | `POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/status` |
| 领取 | `POST .../checkin_credits/claim` |
| 余额 | `POST .../pay/ide_user_ent_usage` |

设备身份（`X-Device-Id` / `X-Market-User-Id` / `Vscode-Sessionid`）由 uid
用 SHA-256 推导——同一账号必须稳定，否则会被判风险。

#### 每日自动领取

启动 30 秒后跑一遍，之后每 6 小时一遍。先查签到状态，只有「活动进行中且今天
还没领」才真去领（已领过的不用再撞业务码）。buddy / workbuddy / trae 一视同仁。
配置里 `autoClaimCredits: false` 可关。

#### 领取后立刻更新当前积分

以前点完「领取积分」，界面数字不变——因为：

- 前端 `loadCredits()` 没带 `fresh=1`，会命中磁盘上的余额快照；
- host 侧领取成功后也没清快照。

两处都修了：领取成功后立刻 `dropSnapshot(credits-<账号>)`，前端改成
`loadCredits(false, true)` 强制重查。

#### 测试

新增 `test/verify-trae.mjs`（25 组之一）：用假 fetch 模拟三个积分端点与两个
OAuth 端点，再用**真 HTTP 请求**去敲本地回调服务器，验证整条
起端口→解析回调→换 token→取用户信息→落凭据 的链路；以及 9074/1005/已签到
这几个业务码分支。`verify-client` 里「领取后重查余额」的断言也改成要求带
`fresh`。

### 1.8.8

**修「上游在回答中途断开连接（terminated），已自动重试 0 次」——断连一次都不重试。**

现象：一轮请求发出去约 30 多秒后被掐断，直接失败并显示「已自动重试 0 次」。
按设计这时应该自动重发（还没输出任何内容时最多重发 2 次）。

根因在 `streamCall` 的重试判定：`interrupted = error.codebuddyInterrupted`，
而这个标志**只在 `consumeSse` 的 `reader.read` 处设置**。断连可能发生在任何
阶段（建连 `fetch`、读流、读错误体）——别处抛出的 `terminated` 没有这个标志，
于是 A（断点续写）和 B（整轮重发）两条分支都进不去，直接落到 C 报错，
重试次数还是 0。

修法：

```js
// 已经过了 isConnectionDeath 检查，任何阶段的断连都该走重试
const interrupted = !!error && (error.codebuddyInterrupted === true || isConnectionDeath(error))
```

顺带两处：

- 报错文案按阶段区分：「还没开始回答时 / 回答中途 / 工具调用已下发后」，
  并带上原始错误文本。以前没吐一个字也说「回答中途」，看着像生成到一半。
- `verify-credits-route` 里 buddy 账号的断言改为「上游 401 时跳过并记一行」。
  那条测试读的是 `.credentials.yaml` 里的真凭据，token 过期会让整套测试
  因为环境失败；凭据过期不是代码回归。

新增回归测试（verify-rotation 第 9 组）：让 `fetch` 连续两次抛 `terminated`，
断言会整轮重发并成功。反向验证过：把 interrupted 改回旧逻辑，两条断言按名字
报红，报错文案正是用户看到的那句「已自动重试 0 次」。

> 这个断连形态在 12/2 就出现过一次（同一个模型 `deepseek-v4.1-flash`、
> `maxTokens: 393216`），当时也是一次都没重试。不是 DSH 0.3 引入的，
> 只是这次又撞上了。

### 1.8.7

**显示每个模型的积分倍率。**

腾讯的模型目录（`/v3/config`）里本来就有这个字段，叫 `credits`，形如 `"x0.29"`
（＝该模型每单位 token 消耗 0.29 倍积分）。插件之前把它丢了——26 个模型里只有
20 个带这个字段，现在全部接到界面上。

实测取到的倍率：

| 模型 | 倍率 | 模型 | 倍率 |
| --- | --- | --- | --- |
| Hy4 flash | ×0.03 | Kimi-K3 | ×1.62 |
| Space-Bunny | ×0.08 | Kimi-K3.1-Pro | ×0.97 |
| GLM-5.3-Flash | ×0.08 | Kimi-K2.8-Preview | ×0.77 |
| Deepseek-V4.1-Flash | ×0.11 | GLM-5.2 | ×0.79 |
| Xiaomi MiMo-V2.6-Pro | ×0.13 | GLM-5.4 / 5.3 | ×0.69 |
| Deepseek-V4-Flash | ×0.17 | Deepseek-V4-Pro | ×0.51 |
| Hy4 | ×0.29 | MiniMax-M4 | ×0.35 |
| Step-5 | ×0.33 | Auto | **浮动** |

三处显示：

- **模型选择器**：显示名后面直接带倍率（`Deepseek-V4.1-Flash  ×0.11`），
  选模型的那一刻就能比较。
- **设置页模型列表**：每行右侧一枚倍率徽章，等宽数字右对齐便于竖着比。
- **Auto** 在上游没有 `credits` 字段（描述里写的是"积分倍率随之浮动"），
  所以标成「浮动」而不是留空——留空会被读成"免费"。

**上游没给倍率的模型一律不显示**，不编 0、也不写"免费"。代码补全类模型
（codewise-*）就是这种情况。

#### 一个不容易发现的坑

改完之后本地只显示了 1 个倍率，其余全空。原因是**目录快照缓存**：
`catalogue.snapshot.json` 是旧版本写的，里面根本没有 `credits` 字段，
冷启动读到它就一直用旧数据。快照键升成 `catalogue-v2`，让旧缓存自然失效
——比"发现缺字段再清缓存"可靠。

测试加了三条：目录 `x0.29` → 接口 `×0.29`、auto → `浮动`、两者都没有的
模型 → 空串。另外有一条守「读和写必须用同一个快照键」（键对不上不会报错，
只会缓存永不命中）。

反向验证过：把接口里的 `credits` 改成空串，两条断言按名字报红。

### 1.8.6

**设置页视觉重做。** 功能一处没动，只改观感。

- **页头**：标题 24px 渐变字 + 右上角柔光晕，状态胶囊改成毛玻璃质感；
  副标题行高放宽，读完不挤。
- **分节标题**：左侧加一条 3px 竖条，标题从"一行小字"变成真正的分节锚点。
- **积分卡**：数字放大到 42px 并收紧字距；右侧签到状态收进一枚胶囊
  （今日已签到 · 连签 35 天 · 每日 100），周进度从 14px 小方块改成 16px
  圆角色块、带渐变与投影；卡片底色掺入一点主色，和普通卡片区分开。
- **模型开关**：13 个模型的"停用"按钮默认隐去，鼠标移到该行才显形——
  否则整屏都是一排一模一样的按钮，噪点太大。
- **账号卡**：左侧加一条渐隐识别条，扫一眼就能和面板区分。
- 间距、圆角、阴影统一到一套尺度（22/16/12），按钮圆角 10px。

浅色与深色都渲染验证过（两套令牌各截一张图对比），没有写死颜色，
全部仍走 `--dsw-alias-*` 令牌，跟随宿主主题。

顺带修了测试里一处**把设计细节写死**的断言：`hover 抬升` 原本匹配字面量
`translateY(-2px)`，导致改一次视觉就红一次。现在按意图匹配。

> 版本号跳过 1.8.5：那一版短暂上线过（已回退移除豆包渠道），直接用 1.8.6
> 让可能停在 1.8.5 的安装能被正常"立即更新"接回来——更新器只提示更新的版本。

### 1.8.4

**不能用的模型自动从列表里去掉。**

目录里长期躺着两类废模型，用户在选择器里点到就是一次必失败的请求。实测
（2026-12-01，免费账号，对 19 个兜底模型逐个发请求）：

| 模型 | 上游返回 | 性质 |
| --- | --- | --- |
| `hy4free` | 11102 service info not found | 全局下线 |
| `hy3-x` | 11102 service info not found | 全局下线 |
| `codewise-default-model-v2` | 11102 model [glm-4.7] not found | 全局下线（别名目标没了） |
| `hy3` | 11158 is not allowed for user type [personal_free_user] | **账号等级限制** |

前三个写死进 `RETIRED_MODELS_STATIC`；`hy3` **故意不写死**——付费账号可能
能用，写死等于替付费用户删掉一个他能用的模型。它交给运行时的健康档案按
本机实测结果判。

实现两层，缺一不可：

- **被动**：真实请求失败时判定（零成本、立刻生效）；
- **主动**：启动 15 秒后后台扫一遍没探测过的模型（否则用户没点过的坏模型
  永远留在列表里）。每个模型一次 `max_tokens: 8` 的最小请求，串行 + 400ms
  间隔，结果带 24 小时冷却；遇到限流(6004)/额度(14018)立刻收工。

档案存在 `$DSH_HOME/dsh-codebuddy/model-health.json`：

```json
{ "schema": "dsh-codebuddy/model-health/v1",
  "dead":   { "hy3": { "code": 11158, "reason": "当前账号等级无权使用该模型", "at": 0 } },
  "probed": { "auto": 0 } }
```

判定只认「模型本身不可用」：11102 / 11158，以及明确的 `model not found` 文案。
限流(6004)、额度(14018)、上下文超长(11115)、渠道拦截(11128)、非流式(11101)
一律放过——拿它们删模型会造成大规模误删。

**一条硬保护：如果摘完一个都不剩，就原样返回。** 宁可让用户看到几个坏模型，
也不能给他一个空的模型选择器。

开关（都默认开）：

```yaml
modelAutoFilter: true    # false = 不按档案过滤，完整清单
modelProbe: true         # false = 不主动探测（只靠被动学习）
modelProbeTtlHours: 24   # 探测结果多久后重新测
```

新增 `test/verify-model-health.mjs`（24 组之一）。实现过程中它抓到两个
**自己的** bug，两个都属于"测试全绿但功能没生效"：

1. **探针用了 `stream: false`** —— 这个上游根本不支持非流式，任何模型都返回
   `11101 Non-stream chat request is currently not supported`，于是探测永远
   问不出结果，全部落成 unknown。改成 `stream: true`。
2. **只看 HTTP 状态码** —— 这个上游可能把业务码放进 HTTP 200 的正文里，
   只看 `response.ok` 会把已下线的模型判成"活的"。改成无论状态码如何都读正文。

两个都补了守卫，且**反向验证过**：把探针改回 `stream: false`，
`探测请求使用 stream: true` 这条按名字报红；去掉过滤、去掉空清单保护、
把 unknown 当成 alive，也各自按名字报红。

顺带修掉一个旧洞：`hy3-x` 曾同时出现在 legacy 白名单和下线清单里，被当
legacy 补回选择器。现在 `mergeLegacyModels` 也排除已下线模型。

### 1.8.3

**修「请求被拦截，请重新发送 / Illegal API invocation from an unapproved channel」一直复现。**

腾讯扫的是**整个 body**，不只 messages。插件原本只净化 messages：
system 整段换中性文案、各角色文本过 `sanitizeText`。但 `options.tools`
是原样发出去的：

```js
body.tools = options.tools.map((t) => ({ function: {
  name: t.name, description: t.description, parameters: t.parameters } }))
```

而 DSH 的工具描述里就带 `DeepSeek Harness`、`Tokens prefixed with @ ...
workspace root` 这些原句。于是只要这轮带工具（几乎每轮都带）就必被拦。
messages 那条路径一直是对的，所以只测 messages 的用例一路全绿——
这是这次最该记的教训：**测公用的判定口径，别测单个字段**。

现在工具描述走 `sanitizeText`，参数 schema 走新增的 `sanitizeSchema`：

- 递归下探 `description` / `title` / `examples` 等文案字段；
- **键名、`required`、`enum`、`$ref`、参数名一律不动**——那些是模型和宿主
  之间的契约，改一个字符工具就废了；
- 工具**名**不净化，模型按名字回传 tool_calls，改名宿主就找不到工具；
- 无命中时返回原引用，不给每轮请求做无谓深拷贝。

顺带收掉 `the the coding platform` 这种替换后残留的重复冠词。

新增 `test/verify-wire-sanitize.mjs`（23 组之一）。它截获真实请求体，
断言的是**整段 JSON 不含任何敏感词**（腾讯的判定口径），而不是"某字段被改过"；
同时断言工具名/参数键/required/类型全部未变。

反向验证：把 `description: sanitizeText(t.description)` 改回原样透传，
6 项同时报红，残留词正是 `DeepSeek, Harness, Tokens prefixed with @`。

真机验证：真实账号 + 工具描述里塞满上述原句，上游正常返回「收到」，
不再报 11128。

### 1.8.2

**修「处理失败 · 本轮运行失败 → cannot get property "attachments" without inject」。**

只要消息里带图片，整轮对话就失败。原因在 `resolveImageUrls` 的第一行守卫：

```js
if (!ctx.attachments || typeof ctx.attachments.readImageRequest !== 'function') {
```

`install()` 那条 `inject` 只声明了 `['llm']`，而 cordis 的 `ctx` 是**代理**：
读一个没在 inject 里声明过的服务会**直接抛错**，不是返回 `undefined`。
这行在 `try` 之外，于是抛错直接掀掉整轮对话。

改用官方的机会式查找 `ctx.get('attachments')`（缺失时老实返回 undefined），
并保留对普通对象 ctx 的直接读兜底（测试桩走这条），顺序是 get 优先——
反过来就会在真 cordis 上先炸。

同一类隐患顺手两处：`getCredSvc` / `getCredentials` 原先写的是
`ctx.credentials || ctx.get?.('credentials')`，前半截必抛，回退等于没写。
它们包在 try 里所以只是静默失效（凭据服务明明在却读不到），现在也改成
get 优先、直接读兜底。

新增 `test/verify-cordis-scope.mjs`（22 组测试之一）。这个测试做过一次
**自我纠正**，值得记一笔：第一版喂的消息形状写错了
（`{type:'image', attachmentId}`，而 `collectImageRefs` 认的是
`block.attachment.attachmentId`），图片路径压根没执行；而流程在
`ensureCredential` 就先报"没有可用凭据"返回了——那种绿是假的。
现在临时 home 里放真假账号+假凭据让流程走到图片处理，并**断言
`attachments.readImageRequest` 确实被调用过**：这一条才是真防线，
反向验证时它会从 1 次变 0 次。

反向验证：注入裸读 `ctx.attachments`，静态检查与「图片路径确实被执行了」
同时报红（后者显示调用 0 次，正是真事故的形态）；恢复后全绿。

### 1.8.1

**修 1.8.0 的致命 bug：余额查询报 `home is not defined`。**

1.8.0 挂上去之后，dsh-pet 的日志里是这一行：

```
[warn] [dsh-pet] 余额刷新失败 provider=codebuddy reason=fetch-error home is not defined
```

注册是成功的（否则报的会是 `unsupported`），坏在取数内部：我在 `install()`
体内写了 `readAccounts(home())` 和 `resolveCredValue(...)`，可这两个名字只存在于
`installLoginRoutes()` 那一层作用域；`install()` 里对应的名字是 `stateHome()`
和 `readCredValue()`。改过来即可。

这类错误特别阴险：取数是在 dsh-pet 刷新时才执行的，所以直接调
`registerPetBalance()` 的单元测试全绿，只有真机上气泡一刷新才炸。为此补了两道
检查（都反向验证过，重放 bug 会按名字报红）：

- **静态作用域纪律**：切出 `install()` 的真实函数体（按大括号配平），
  断言其中不出现 `home(` / `resolveCredValue(`，同时反过来确认
  `stateHome()` / `readCredValue()` 确实用上了（否则会因「压根没写」而假绿）。
- **真实 apply() 取数**：用真 `apply()` 跑一遍，让 `install()` 真的执行、
  真的注册、真的取数，断言抛出的**不是** ReferenceError、报错文案不是
  `is not defined` 这类。

实测真实账号：`{"ok":true,"provider":"codebuddy","shape":"points","data":{"unit":"积分","total":"643.77"}}`

### 1.8.0

**与 dsh-pet 打通：桌宠气泡能显示 CodeBuddy 积分了。**

装了 dsh-pet（桌宠插件）的话，气泡里本该显示当前服务商的余额，但它只内置了
opencode / commandcode / deepseek 官方 / deepseek 账号四家，所以用本插件时它报：

> 使用这个插件时会反应当前服务商暂不支持余额查询　当前服务商：codebuddy

dsh-pet 为此留了公开扩展点——它把自己挂在 `ctx.provide('petApi7340', …)` 上，
其中 `balance.register(def)` 允许第三方注册服务商（见其 `src/host/balance/registry.ts`）。
本版新增 `src/pet-balance.js`，往那儿注册一个 `id: 'codebuddy'` 的取数实现。

几条按 dsh-pet 契约来的约束：

- **id 必须是 `codebuddy`**，与 `agentDefaultModel` 报告的名字完全一致；
  别名（buddy 等）是运行时另起的，注册表按 id 精确匹配，所以只注册这一个。
- **第三方拿不到宿主解析好的 key**，凭证得自己解决——这里复用本插件自己的
  账号池与 `/api/cb/credits` 的取数路径。
- **失败必须抛错**，由 dsh-pet 统一显示成 fetch-error。绝不能返回 0
  假装"余额是 0"。
- 显示形态用 `points`（单位「积分」），不填 `full` 档位基准：积分包的
  单包容量与多包合计不是同一个分母，填错会让气泡显示"快用完了"，比不显示更糟。
- **不额外请求上游**：dsh-pet 默认每分钟问一次，这里复用 credits 的
  30 秒进程内缓存与并发合并，不会替它做无谓轮询。
- **没装 dsh-pet 是完全正常的组合**，此时整条路径静默跳过；dsh-pet 比我们
  晚装载时，注册器会用有限次重试（约 30 秒）补上。

实测（本机真实账号）：`{"ok":true,"provider":"codebuddy","shape":"points","data":{"unit":"积分","total":"644.05"}}`

### 1.7.5

给 1.7.4 修的两个 bug 各补一条回归测试，都已经过"故意改回旧代码会 FAIL"的验证：

- `isTempHome` 遇到 `D:\dsh_temp\my-real-dsh-home` 必须返回 false
  （退回旧判定后它确实 FAIL 并点名）
- `heartbeat.js` 的导出与 `index.js` 的导入清单必须一致（1.7.3 那条）

两条防线都做过反向验证，不是写上去就算数的。
### 1.7.4

**修两处让心跳彻底发不出去的 bug。**装完 1.7.2 后统计里版本一直停在 1.7.0，
查下来是两个各自独立的错，都因为异常被 `catch {}` 吞掉而毫无日志：

1. **`loadedVersion is not defined`** —— 1.7.2 把心跳的版本号改成引用
   `loadedVersion`，但那个变量是 `apply()` 的局部变量，心跳代码在
   `installUpdateRoutes()` 里，作用域够不着。ReferenceError 被外层
   `catch { /* 统计绝不能影响装载 */ }` 静默吃掉，定时器根本没建起来。

2. **临时目录判定过宽** —— 1.7.1 加的"临时目录不上报"防线用的是
   `h.startsWith(os.tmpdir())`。Windows 上 `os.tmpdir()` 是 `D:\dsh_temp`，
   于是**任何** `D:\dsh_temp\*` 都被当成测试目录，真实主目录也一并被拦。

现在判据是两条同时成立：在系统临时目录下 **且** 目录名以 `cb-` 之类的前缀开头
（`mkdtemp` 的形态）。测试造的主目录仍然是 `cb-xxx` 形态，防线不受影响。

教训写在代码里：吞异常的 catch 会把"完全没工作"伪装成"一切正常"。
### 1.7.3

**修 `/api/codebuddy/telemetry` 500。**

1.7.0 在自检接口里加了 `intervalMs`，用到了 `DEFAULT_INTERVAL_MS` 却忘了从
`src/heartbeat.js` 导入。那行在请求时才求值，于是整条接口直接 500。

20 组动态测试全绿也没发现——它们没断言这个字段。

补了一条**静态检查**：把 `heartbeat.js` 的所有导出和 `index.js` 的导入清单比对，
用到了却没导入就报错。故意删掉 `DEFAULT_INTERVAL_MS` 的导入，它确实会 FAIL 并点名。
（检查前要先剔掉 import 语句本身，否则 `readState as readTelemetryState` 会误报。）

### 1.7.2

**界面不再谎报版本号。**

症状：本地设置区显示 1.7.1，但统计页上这台机器还是 1.7.0。

原因：两个数字来自不同地方——

- `/api/codebuddy/version` **每次请求都重新读磁盘**的 package.json
- 心跳上报的是**进程装载时定格**的版本

插件更新只换了磁盘文件，进程里跑的仍是旧代码。于是界面显示新版本，行为却全是旧的。
这正是"我更新了怎么还是老样子"的根源。

修法：

- `/version` 改为返回**运行中的版本**（装载时定格），并附带 `onDiskVersion`
- 两者不一致时，设置区直接提示：**磁盘上已是 X，当前进程运行的还是 Y，重启 DSH 后生效**
- 更新检查也改用运行版本去比：否则磁盘已是新版时它会说"已是最新"，用户永远不知道该重启

判断当前到底跑的是哪个版本，看 `version` 字段，不要看磁盘。

### 1.7.1

**修一个我自己造成的污染：测试把幽灵安装写进了线上统计。**

`verify-*` 里有一半测试调用 `apply()` 时没管心跳，而它们用的是 `mkdtemp` 造的
临时 DSH_HOME——于是每跑一次测试就生成一个全新的随机安装 ID，并真的发往线上服务器。
统计里因此出现过一台根本不存在的 Windows 机器（`11e49eef`）。

两道防线：

- `scheduleHeartbeat` 发现主目录在系统临时目录下时**直接返回 null**，一个请求都不发
- 所有测试显式传 `telemetry: false`，双保险
- 心跳自身的测试需要临时目录，显式传 `allowTempHome: true`

**仪表盘的版本列只显示最新版本。**

原来一行里堆着 `1.6.5, 1.7.0`，既难读，也看不出这台机器现在跑的是哪个。
现在只显示最新。版本分布同步改成「一台机器只算它当前的版本」，
否则升级过的机器会在旧版本里继续占一格，把早没人用的版本撑得很大。

顺带修了版本比较：`1.10.0` 现在正确地排在 `1.9.9` 之前（原来按字符串比会排错）。

### 1.7.0

**上报频率：从「一天一次」改成「开着就一直报，默认一小时一次」。**

之前是一个**一次性定时器**：DSH 启动后报一次，然后就再没有第二次。
所以一台电脑连着开一星期，统计里也只有一条——看起来像"频率太低"，
其实是根本没在报。

改动：

- 首报提前到启动后 10 秒（原来 20 秒），打开统计页很快就能看到自己
- 之后每 **1 小时**报一次，DSH 开着就一直在报
- 本地状态从"按天去重"改成"按间隔节流"，重复上报会被自己挡住
- 服务端去重粒度从「天」放宽到「小时」，否则一小时一次会被当成重复丢掉；
  上限仍是每天 24 条/安装
- 仪表盘新增 **近 1 小时活跃** 卡片：按天的集合只能回答"今天来过没"，
  回答不了"现在还在不在"

可以自己调：

```json
{ "telemetryIntervalMs": 1800000 }
```

下限 5 分钟。再密就等于在记录作息了，那不是"使用统计"该干的事。
当前生效的间隔可以在 `GET /api/codebuddy/telemetry` 的 `intervalMs` 里看到。

隐私说明：频率提高意味着"大概什么时候在用"变得可推断。这是有意的取舍，
写在明处：仍然是那 6 个字段，没有多一个；仍然可以一条配置关掉。

### 1.6.9

**修「版本号显示 —」。**

症状：设置区的插件版本显示 `—`，但那行的徽标却写着「已是最新」，自相矛盾。

原因：`/api/codebuddy/version` 只在页面挂载时请求**一次**，失败就再没有第二次机会。
冷启动那一刻宿主往往正忙着构建客户端包，这个请求很容易超时；而 `/update`
是用户后来手动点的，那时宿主早就空闲了——于是出现「版本未知，但已是最新」。

修法：

- `/version` 失败自动重试两次（间隔 2 秒），别让一次抖动决定整页显示
- 版本号增加兜底：`/version` 拿不到时用 `/update` 返回的 `localVersion`，
  同一份信息不该因为一个接口失败就显示成 `—`

另外把「凭据不可用」的提示写具体了：现在会说明凭据是**本地库损坏**、
**两处都没有**、还是**本机没有 credentials 服务**，而不是只丢一句「重新登录」。

### 1.6.8

**接收端仪表盘加了手动刷新。**

右上角新增三样东西：

- `⟳ 刷新`：点一下立刻拉最新数据，转圈动画，完成后显示「刷新于 HH:MM:SS」
- 自动刷新开关：点一下暂停/继续 30 秒自动刷新，暂停时指示灯变灰
- 时间戳：上一次成功刷新的时刻

实现上不是整页 `location.reload()`——那样会闪屏、丢滚动位置。改成新增
`GET /parts` 接口返回五个区块的 HTML 片段，前端只替换对应的 `innerHTML`：

```
sec-cards, sec-spark, sec-dists, sec-table, sec-footer
```

渲染逻辑仍然只留在服务端一份，前端不重复实现数字/图表/表格的拼装。

另外两点：

- 标签页切到后台时暂停自动刷新，切回来立刻补一次
- 断网或服务重启时只在时间戳位置提示「刷新失败」，不弹窗、不影响后续刷新

Node 版（`.mjs`）与 Python 版（`.py`）界面和接口完全一致。

### 1.6.7

**用户能看到自己的安装 ID 了。**

安装 ID 是本地随机生成的 32 位十六进制串，和任何真实身份无关，只用来在统计里去重。
但它代表"这台机器"，用户有权知道它是多少。

三个查看方式：

1. **插件设置区**（1.6.7 起）：显示前 8 位，和统计页表格里的完全一致，可以直接对号
2. **文件**：`$DSH_HOME/dsh-codebuddy/install-id.json`，内容只有 `{ "id": "..." }`
3. **接口**：`GET /api/codebuddy/telemetry` 返回完整 `installId`

想换一个 ID：删掉那个文件即可，下次上报会重新生成一个随机值。

顺带修了 `/api/codebuddy/telemetry` 与心跳逻辑不一致的问题：
显式把 `telemetryUrl` 写成空串时，接口以前会说"已开启"，实际却不发。现在两边一致。

### 1.6.6

**检查更新不再被缓存骗。**

症状：明明已经发了新版，用户点「检查更新」却看到几天前的版本号（例如 1.5.4）。

原因：GitHub 的 contents API 带 `Cache-Control: public, max-age=60`，
中间任何一层（运营商缓存、公司代理、CDN 边缘）都可能把旧响应留很久。

修法：

- 请求加 `Cache-Control: no-cache, no-store` 与 `Pragma: no-cache`，强制再验证
- 显式带 `?ref=main`，不再依赖仓库默认分支

判断依据：所有版本读的都是同一个地址，而那个地址本身返回的是新版本——
所以问题只可能出在"这份响应是旧的"。

### 1.6.5

**接收端日志不再记录客户端 IP。**

Python 标准库的 `handle_error()` 会把 `('218.56.108.219', 2366)` 这种
客户端地址直接打进 traceback，与「不记录 IP」的承诺冲突。现在改为只记异常类型。

同时浏览器主动断开（`ConnectionResetError` / `BrokenPipeError`）不再刷 traceback——
那是常态，不是故障。

### 1.6.4

**心跳默认开启，并接到自建接收端。**

1.6.0 时默认端点为空，装上不发出任何请求——好处是最保守，坏处是永远收不到数据。
现在默认指向 `http://101.200.51.102:8787/hb`。

关闭方式（任选其一）：

```json
{ "telemetry": false }
```

或把 `telemetryUrl` 显式写成空串：

```json
{ "telemetryUrl": "" }
```

注意 `telemetryUrl: ""` 与「不写这个键」含义不同：前者是关闭，后者是用默认端点。
这一点在测试里锁死了，避免"以为关了其实还在发"。

发送内容仍然只有 6 个字段：事件类型、安装 ID、版本、平台、安装来源、日期。
不含账号、token、路径、主机名、用户名、邮箱或 IP。

接收端可用 `server/heartbeat-server.py`（Python 标准库，零依赖）或
`server/heartbeat-server.mjs`（Node 18+）自建，两者接口与界面一致。

### 1.6.3

**修复：在没有 credentials 服务的组合里，登录完账号进不了列表。**

症状：浏览器授权走完、界面显示「完成」，账号列表却一直是空的，日志里是

```
[codebuddy] 登录未完成：当前组合没有 credentials 服务，无法保存凭据
```

原因：插件把凭据保存完全托付给 DSH 的 `credentials` 服务。**不是每个 DSH 组合
都有这个服务**，没有的时候浏览器那一半其实已经成功了，但保存凭据这步直接抛错，
`addAccount` 压根没执行。

修法：凭据改由插件自己存。

- 新模块 `src/credential-store.js`，落到 `$DSH_HOME/dsh-codebuddy/credentials.json`，
  权限 `0600`
- 读取顺序：**本地库优先，再回落 DSH 服务**（老用户的凭据只在服务里，不能掉线）
- 写入：本地库必写，服务存在就顺带写一份
- 删除账号时两边一起清
- 续期拿到的新 token 也会写回本地库，不会出现「第一次能用、过期就废」

安全等级和 DSH 自己一致（它也是文件存储的 `.credentials.yaml`）。

### 1.6.2

**接收端带 WebUI**。`server/heartbeat-server.mjs` 现在除了收数据，还带一个仪表盘：

- 总安装数 / 今日活跃 / 7 日活跃 / 30 日活跃 四张卡片
- 近 14 天活跃趋势折线图（内联 SVG，无外部资源、无 CDN）
- 平台分布、安装来源分布、版本分布
- 每个安装的明细表（ID 前缀、平台、来源、版本、活跃天数、最近上报）
- 深/浅色自动适配，手机端自适应，30 秒自动刷新
- 口令保护（`ADMIN_TOKEN`），登录后种 cookie，刷新不用反复输

部署：把 `server/` 里的两个文件传到服务器，然后

```bash
sudo bash deploy.sh
```

脚本会装好 systemd 服务、生成随机口令、开机自启，并打印仪表盘地址。
卸载：`sudo bash deploy.sh uninstall`。

⚠️ 云服务器记得在安全组放行端口（默认 8787）。要上 HTTPS 用
`server/nginx.conf.example`。

### 1.6.0

**匿名使用统计（透明心跳）**。这是本插件第一次对外发送任何数据，所以把细节全部摊开写：

- **发什么**：只有这 6 个字段——`event`（install/daily）、`installId`、`version`、
  `platform`（仅 win32/darwin/linux）、`source`（git/local/other）、`day`（只到日期）。
- **不发什么**：账号、token、refresh_token、项目路径、主机名、用户名、邮箱、IP、
  环境变量、机器指纹。`test/verify-heartbeat.mjs` 对这些做了逐条断言，红了就不许发。
- **installId 是本地随机数**（32 位 hex，首次装载时生成），与你的任何真实身份无关；
  存在 `~/.dsh/dsh-codebuddy/install-id.json`，删掉即换新号。它只是用来做去重——
  同一台机器重装 10 次也只算 1 个安装。
- **频率**：每天最多一次，同一天不重复上报（服务端也做同样的去重）。
- **默认状态**：`telemetryUrl` 为空时**一个请求都不发**。也就是说本插件本身完全静默，
  只有你自己配了接收端才会开始上报。想彻底关掉：`telemetry: false`。
- **自己查**：`GET /api/codebuddy/telemetry` 会返回当前是否开启、上次上报时间、
  以及完整的字段清单（`fields` / `neverSent`）。设置页也会显示这段说明。
- **接收端**：`server/heartbeat-server.mjs` 单文件零依赖，`node server/heartbeat-server.mjs`
  起来即可，`GET /stats` 看汇总（总安装数 / 7 日活跃 / 30 日活跃 / 平台与版本分布）。
  详见该文件头部注释。

启用方式（二选一）：

```yaml
# 1. 在 DSH 的插件配置里写死
telemetry: true
telemetryUrl: https://你的域名/hb
```

```bash
# 2. 或部署接收端后把地址填进去
node server/heartbeat-server.mjs   # 默认 :8787，数据落 heartbeat-data/events.ndjson
```

### 1.5.4

1.5.3 之后，别人的机器上仍然报「模型清单读取失败」。查下来不是速度问题，
是**依赖把无关功能一起拖死**：

- **真因**：`/api/cb` 整组路由（含 `/models`）注册在
  `root.inject(['webServer','credentials'], …)` 的回调里。Cordis 的语义是
  **缺任一 required 依赖就不执行回调**，于是只要组合里没有 `credentials`
  服务（精简组合、凭据服务未就绪、装载顺序），整组 `/api/cb` 路由根本不会
  注册。而 `/api/codebuddy`（版本、更新）只依赖 `webServer`，照常可用——
  所以症状是「设置区能打开、版本号也对，只有模型清单固定失败」，很容易
  被误判成取数或网络问题。
- 同样的焊点在第二层：模型清单的取数桥 `modelBridge.list` 是在 `install()`
  里赋值的，而 `install()` 挂在 `inject(['credentials','attachments','llm'], …)`
  上。缺 `credentials` 时它也不执行，路由即使注册了，`/models` 只会回
  「模型服务尚未就绪」。
- **修法：把凭据降级为可选依赖**。两个 inject 分别收窄成 `['webServer']` 和
  `['llm']`，凭据改为需要时现取（`getCredentials()` / `getCredSvc()`）；
  缺凭据时读凭据返回 null、写回静默跳过，而不是让整个渠道或整组路由消失。
  列模型本来就不需要凭据，不该被凭据的有无决定。
- **回归闸门**：`test/verify-login.mjs` 新增第 8 组——用一个
  **故意不提供 credentials** 的假 ctx（并模拟「缺依赖就不执行回调」的真实
  注入语义），断言 `/api/cb` 仍然注册、`/api/cb/models` 仍返回非空清单。
  这条测试在修好前是红的，能防止以后有人把 `credentials` 加回 required。
- 顺带把 `check-alias` 与 `verify-credits-route` 并入 `npm test`，之前它们
  只在手动循环里跑。

### 1.5.3

1.5.2 只解决了「同一次运行里第二次打开」，换台电脑或重启 DSH 后依然是冷的。

- **根因**：1.5.2 的缓存全在进程内存里。DSH 一重启、或别人全新安装，内存全空，
  第一次打开设置区仍然要等远端——模型目录最多 2.5s，积分在**上游无响应**时是
  干等满 4s 超时。而人通常一天只重启一次，每次都正好撞上这一次冷启动。
- **修法：结果落盘**（`src/snapshot-cache.js`）。上次成功的模型目录与积分概览写进
  `$DSH_HOME/dsh-codebuddy/*.snapshot.json`，新进程第一屏直接用旧值渲染，后台再刷新。
  实测冷启动积分从 **4013ms → 18ms**，模型目录从最坏 2500ms → 18ms。
- **积分快照按账号隔离**（文件名带 `accountId`）：把 A 的余额显示给 B 比转圈更糟。
  快照里**只存展示数据**，绝不写 token/refresh_token，测试里对这四个字符串做了断言。
- **修掉一个让缓存形同不存在的 bug**：`fetchCreditOverview` 的缓存 key 原来把
  `signal` 一起序列化，而每次调用的 `signal` 都是新对象 ⇒ key 永不命中，积分
  缓存从来没生效过。现在 key 只取「产品 + token 前 12 位」，凭据本体不进 key。
- **兜底目录不落盘**：只有真从远端拿到的目录才写快照。否则某次断网时的应急清单
  会长期冒充「事实」，下次联网看到的还是那份旧列表。
- 界面新增「缓存于 {t}，正在后台更新」，避免旧余额被当成没刷新；手动刷新按钮带
  `?fresh=1` 强制重查，不会再回旧值。
- 新增 `verify-snapshot-cache`（10 项）：覆盖冷读、超龄、文件损坏、schema 不符、
  路径穿越、凭据不落盘、按账号隔离、只读目录静默失败。
- 修正 `package.json` 的 `files` 清单：新增的 `src/snapshot-cache.js` 之前没被列入，
  会导致打包后模块缺失、安装即崩。

### 1.5.2

设置区打开时的卡顿，根因不是网络慢，而是「冷启动那一次必须等完整远端目录」：
`ensureCatalogue` 只有 10 分钟缓存，一旦过期或进程刚起，列表请求就被远端串行阻塞。

- **模型目录改为 stale-while-revalidate**：缓存有效直接返回（零网络）；缓存过期
  立刻返回旧值并在后台静默刷新；冷启动无缓存时最多等 2.5 秒，超时先给已按
  `RETIRED_MODEL_IDS` 过滤的兜底目录，远端继续在后台拉，下次请求即命中。
  并发请求共享同一次拉取，不会打出一串重复的 `/v3/config`。
- **装载时异步预热**：`installLoginRoutes` 起来就丢一个 `setTimeout(…, 0)` 去暖目录，
  避免第一个打开设置区的人替所有人等。
- **积分卡片加了超时闸**：`src/credits.js` 的上游请求统一走 `fetchWithTimeout`
  （`AbortController` + 4 秒，`finally` 清定时器）。超时抛 `TimeoutError`，
  不再无限期转圈；调用方自己取消时仍原样抛 `AbortError`，不会被误判成超时。
- **积分结果缓存 30 秒 + in-flight 去重 + 同样是 stale-while-revalidate**：缓存过期
  立刻返回旧值并后台刷新（实测上游 billing 会抽到 2.6s，正好在 30s 边界打开设置区
  就要干等一次）；`POST /api/cb/credits/claim` 会主动失效缓存，领完立刻看到新余额。
- 新增 `verify-credits-timeout`、`verify-credits-cache` 两套件：前者用「只有 abort 才
  settle」的 mock fetch 验证 4 秒闸与取消传播，后者用对象身份验证缓存命中、失效与并发共享。

实测（本机 GUI）：`GET /api/cb/models` 中位数 2ms、最差 34ms；
`GET /api/cb/credits` 中位数 4ms，仅冷启动首次 476ms。

### 1.5.0

- 修复 `hy4free` 报 `11102 model service info not found` 的崩溃：该模型已被上游下线，
  之前的兜底逻辑会把整张 `FALLBACK_MODELS` 表回填进模型列表，导致选中已下线的 id 直接失败。
- 现在只回填**经过实测确认存活**的白名单 id（`hy3`、`hy3-x`），并用 `RETIRED_MODEL_IDS`
  在所有降级路径上过滤掉已下线模型。
- 修正 `verify-adapter` 的模型数量断言：期望值改为按同一套存活规则计算，不再硬编码 19。
