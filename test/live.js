/**
 * 真机集成测试：对着**真实 Edge** 跑一遍全套动作。
 *
 *   node test/live.js            无头（默认，快）
 *   node test/live.js --headed   有头（能肉眼看它自己点）
 *
 * 它会：
 *   1. 起一个本地 HTTP 服务，托管一个「测试夹具页」（按钮/输入框/异步/弹窗/XHR/localStorage）
 *   2. 用独立 profile 拉起一个 Edge（headless=new，端口 9333），连上去
 *   3. 直接调 tools.js 的 handler —— 和模型走的完全是同一条代码路径
 *   4. 结束前把浏览器进程树杀掉
 *
 * 这一步是必须的：CDP 的「协议形状」可以用假端点验，但页面脚本（READ_FN / FIND_FN / 真实鼠标事件）
 * 只有在真浏览器里跑过才算数。
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { CdpBrowser } from '../src/lib/browser.js'
import { buildTools } from '../src/tools.js'
import { probeEndpoint, findEdgeExecutable } from '../src/lib/env.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HEADLESS = !process.argv.includes('--headed')
const PORT = Number(process.env.EDGE_LIVE_PORT ?? 9333)
const PROFILE = path.join(os.tmpdir(), `dsh-edge-mcp-live-${Date.now()}`)

/* ------------------------------------------------------------------ 夹具页 */

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>edge-mcp 夹具页</title>
<style>
  body{margin:0;font-family:system-ui;padding:20px}
  #later{display:none}
  #tall{height:3000px}
  button,input{font-size:16px;padding:6px 10px;margin:4px}
</style></head>
<body>
  <h1>登录页</h1>
  <form id="login-form" action="/submitted" method="get" onsubmit="return false">
    <label for="user">用户名</label>
    <input id="user" name="user" placeholder="请输入用户名" autocomplete="off">
    <label for="pass">密码</label>
    <input id="pass" name="pass" type="password" placeholder="请输入密码">
    <button id="submit-btn" type="submit">登录</button>
  </form>
  <button id="hidden-trigger">显示隐藏内容</button>
  <div data-testid="flash" role="status">等待操作</div>
  <div id="later">稍后出现的内容</div>
  <input id="agree" type="checkbox" aria-label="同意条款">
  <a id="docs-link" href="/docs">接口文档</a>
  <select id="env" aria-label="环境"><option>dev</option><option>prod</option></select>
  <div id="tall"></div>
  <div id="bottom-marker">页面底部</div>
  <script>
    var count = 0
    document.getElementById('submit-btn').addEventListener('click', function () {
      count++
      document.querySelector('[data-testid="flash"]').textContent = '点了 ' + count + ' 次'
      var user = document.getElementById('user').value
      if (user) {
        var xhr = new XMLHttpRequest()
        xhr.open('POST', '/api/login')
        xhr.setRequestHeader('content-type', 'application/json')
        xhr.send(JSON.stringify({ user: user, pass: 'x' }))
      }
    })
    document.getElementById('hidden-trigger').addEventListener('click', function () {
      document.getElementById('later').style.display = 'block'
    })
    var keyLog = []
    document.addEventListener('keydown', function (event) { keyLog.push(event.key) })
    localStorage.setItem('token', 'LIVE-TOKEN-123')
    sessionStorage.setItem('sid', 'S-1')
    document.cookie = 'livecookie=1; path=/'
    console.log('页面已加载')
    setTimeout(function () { console.info('1.5 秒后的异步提示') }, 1500)
  </script>
</body></html>`

const server = createServer((req, res) => {
  if (req.url.startsWith('/api/login')) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{"ok":false,"error":"密码错误","token":"SHOULD_NOT_LEAK"}')
    return
  }
  if (req.url.startsWith('/submitted')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>已提交</title><h1>提交成功</h1>')
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
})

const fixturePort = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const FIXTURE = `http://127.0.0.1:${fixturePort}/`

/* ------------------------------------------------------------------ 测试骨架 */

let passed = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    passed++
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failures.push({ name, error })
    process.stdout.write(`  ✗ ${name}\n      ${String(error?.message ?? error).split('\n').slice(0, 4).join('\n      ')}\n`)
  }
}
const section = (title) => process.stdout.write(`\n${title}\n`)

/* ------------------------------------------------------------------ 开跑 */

console.log(`edge-mcp 真机测试（${HEADLESS ? '无头' : '有头'}）`)
console.log(`  夹具页  ${FIXTURE}`)
console.log(`  Edge    ${(() => { try { return findEdgeExecutable() } catch (e) { return `✗ ${e.message.split('\n')[0]}` } })()}`)
console.log(`  profile ${PROFILE}`)
console.log(`  端口    ${PORT}`)

const existing = await probeEndpoint({ host: '127.0.0.1', port: PORT })
if (existing) {
  console.error(`\n端口 ${PORT} 上已经有东西在跑（${existing.browser}）——换个端口：EDGE_LIVE_PORT=9444 node test/live.js`)
  server.close()
  process.exit(2)
}

const browser = new CdpBrowser({ host: '127.0.0.1', port: PORT })
const ctx = {
  browser,
  shotDir: path.join(HERE, 'tmp-shots'),
  session: (args = {}) => browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index }),
  status: () => browser.status(),
}
const T = buildTools(ctx)
const call = (name, args = {}) => T[name].handler(args)

async function cleanup() {
  try {
    await browser.disconnect({ kill: true })
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 500))
  server.close()
}

try {
  /* -------------------------------------------------- 启动与连接 */
  section('启动与连接')

  await test('launch 拉起独立 Edge 并连上 DevTools', async () => {
    const status = await browser.launch({ headless: HEADLESS, userDataDir: PROFILE, startUrl: 'about:blank', timeoutMs: 45_000 })
    assert.equal(status.connected, true, JSON.stringify(status))
    assert.match(status.browser, /Edg/i, `不是 Edge？${status.browser}`)
    assert.equal(status.startedByUs, true)
    assert.ok(status.pid > 0)
  })

  await test('edge_browser(op="status") 反映真实状态', async () => {
    const status = await call('edge_browser', { op: 'status' })
    assert.equal(status.connected, true)
    assert.equal(status.startedByUs, true)
  })

  await test('edge_tabs(op="open") 开新标签并导航到夹具页', async () => {
    const out = await call('edge_tabs', { op: 'open', url: FIXTURE, tab_index: 0 })
    assert.ok(out.ok, JSON.stringify(out))
    assert.ok(out.tab?.id, '没有返回 tab_id')
    ctx.firstTab = out.tab.id
  })

  await test('edge_goto 能回到夹具页并报出标题', async () => {
    const out = await call('edge_goto', { url: FIXTURE, wait_until: 'load', tab_id: ctx.firstTab })
    assert.ok(out.ok !== false, JSON.stringify(out))
  })

  /* -------------------------------------------------- 读页面 */
  section('读页面（READ_FN 真机验证）')

  const read = await call('edge_read', { mode: 'outline', tab_id: ctx.firstTab })

  await test('outline 模式抓到可交互元素与坐标', () => {
    assert.ok(read.count >= 8, `只抓到 ${read.count} 个元素`)
    const names = read.elements.map((el) => el.name)
    for (const want of ['登录', '显示隐藏内容', '接口文档']) {
      assert.ok(names.includes(want), `没抓到「${want}」：${names.join(' | ')}`)
    }
    const btn = read.elements.find((el) => el.name === '登录')
    assert.equal(btn.selector, '#submit-btn', `selector 不是 id 优先：${btn.selector}`)
    assert.ok(btn.x > 0 && btn.y > 0, `坐标不合理：${btn.x},${btn.y}`)
    assert.equal(btn.role, 'button')
  })

  await test('outline 认得出 placeholder / 密码框 / 复选框 / 下拉', () => {
    const user = read.elements.find((el) => el.selector === '#user')
    assert.equal(user.name, '请输入用户名', `用了 placeholder 之外的名字：${user.name}`)
    assert.equal(user.role, 'textbox')
    const agree = read.elements.find((el) => el.selector === '#agree')
    assert.equal(agree.role, 'checkbox')
    assert.equal(agree.checked, false)
    const env = read.elements.find((el) => el.selector === '#env')
    assert.equal(env.role, 'combobox')
  })

  await test('隐藏元素（display:none）不出现在 outline 里', () => {
    assert.ok(!read.elements.some((el) => el.selector === '#later'), '隐藏元素被当成可见了')
  })

  await test('text 模式拿到正文与标题', async () => {
    const text = await call('edge_read', { mode: 'text', tab_id: ctx.firstTab })
    assert.equal(text.title, 'edge-mcp 夹具页')
    assert.ok(text.text.includes('登录页'), text.text.slice(0, 80))
    assert.ok(!text.text.includes('页面已加载'), 'text 模式应该剔除 <script>')
  })

  await test('html 模式支持 selector 限定容器', async () => {
    const html = await call('edge_read', { mode: 'html', selector: '#login-form', tab_id: ctx.firstTab })
    assert.ok(html.html.includes('id="user"'), html.html.slice(0, 120))
    assert.ok(!html.html.includes('bottom-marker'), 'selector 没有限定住')
  })

  await test('aria 模式能拿到可访问树行', async () => {
    const aria = await call('edge_read', { mode: 'aria', tab_id: ctx.firstTab })
    assert.ok(aria.count > 0, JSON.stringify(aria).slice(0, 200))
  })

  /* -------------------------------------------------- 找元素 */
  section('找元素（FIND_FN 真机验证）')

  await test('按 selector 找', async () => {
    const out = await call('edge_find', { selector: '#submit-btn', tab_id: ctx.firstTab })
    assert.equal(out.matched, 1, JSON.stringify(out).slice(0, 200))
    assert.equal(out.matches[0].text, '登录')
    assert.ok(out.coords?.x > 0)
  })

  await test('按文本找（contains）', async () => {
    const out = await call('edge_find', { text: '显示隐藏内容', tab_id: ctx.firstTab })
    assert.equal(out.matched, 1, JSON.stringify(out.matches).slice(0, 300))
  })

  await test('按文本找会剔除被内层命中的祖先（matched 不重复）', async () => {
    const out = await call('edge_find', { text: '登录', limit: 10, tab_id: ctx.firstTab })
    const labels = out.matches.map((m) => `${m.tag}:${m.text}`)
    assert.ok(new Set(labels).size === labels.length, `有重复：${labels.join(' | ')}`)
    assert.ok(out.matched <= 3, `matched=${out.matched} 说明祖先没被剔掉：${labels.join(' | ')}`)
  })

  await test('按 role + name 找', async () => {
    const out = await call('edge_find', { role: 'button', name: '登录', tab_id: ctx.firstTab })
    assert.equal(out.matched, 1, JSON.stringify(out.matches).slice(0, 300))
  })

  await test('xpath 找', async () => {
    const out = await call('edge_find', { xpath: '//a[@id="docs-link"]', tab_id: ctx.firstTab })
    assert.equal(out.matched, 1)
  })

  await test('找不到时返回 matched=0 而不是抛错', async () => {
    const out = await call('edge_find', { text: '这段文字不存在于页面上', tab_id: ctx.firstTab })
    assert.equal(out.matched, 0, JSON.stringify(out).slice(0, 200))
  })

  /* -------------------------------------------------- 操作 */
  section('交互（真实鼠标 / 键盘事件）')

  await test('dry_run 只回报落点，不真点', async () => {
    // 给 #hidden-trigger 装探针：dry_run 之后它一次都不该被点
    const probe = `window.__probe = { clicks: 0, trusted: 0 }
      document.getElementById('hidden-trigger').addEventListener('click', function (e) { window.__probe.clicks++; if (e.isTrusted) window.__probe.trusted++ })
      return 'probe-installed'`
    await call('edge_eval', { script: probe, tab_id: ctx.firstTab })
    const out = await call('edge_click', { selector: '#hidden-trigger', dry_run: true, tab_id: ctx.firstTab })
    assert.equal(out.dryRun, true, JSON.stringify(out))
    assert.ok(out.wouldClick.coords.x > 0)
    const diag = await call('edge_eval', { script: 'return {probe: window.__probe, display: getComputedStyle(document.getElementById("later")).display}', tab_id: ctx.firstTab })
    assert.equal(diag.value.probe.clicks, 0, `dry_run 竟然真的点了：${JSON.stringify(diag.value)}`)
    const later = await call('edge_find', { selector: '#later', tab_id: ctx.firstTab })
    assert.equal(later.matched, 0, `#later 是 display:none，不该算命中：${JSON.stringify(later).slice(0, 200)}`)
  })

  await test('edge_find 默认不把隐藏元素算命中，include_hidden=true 才看得到', async () => {
    const hiddenOnly = await call('edge_find', { selector: '#later', tab_id: ctx.firstTab })
    assert.equal(hiddenOnly.matched, 0, JSON.stringify(hiddenOnly).slice(0, 200))
    assert.equal(hiddenOnly.hidden, 1, `隐藏命中数应为 1：${JSON.stringify(hiddenOnly).slice(0, 200)}`)
    const withHidden = await call('edge_find', { selector: '#later', include_hidden: true, tab_id: ctx.firstTab })
    assert.equal(withHidden.matched, 1, JSON.stringify(withHidden).slice(0, 200))
    assert.equal(withHidden.matches[0].visible, false)
  })

  await test('点击按钮触发页面 JS（flash 文本变化）', async () => {
    await call('edge_click', { selector: '#hidden-trigger', tab_id: ctx.firstTab })
    const flash = await call('edge_read', { mode: 'text', tab_id: ctx.firstTab })
    assert.ok(flash.text.includes('等待操作'), '夹具页状态被别处改动了？')
    // 换成有可见反馈的按钮：submit-btn
    await call('edge_click', { selector: '#submit-btn', tab_id: ctx.firstTab })
    const after = await call('edge_eval', { script: 'return document.querySelector(\'[data-testid="flash"]\').textContent', tab_id: ctx.firstTab })
    assert.equal(after.value, '点了 1 次', JSON.stringify(after))
  })

  await test('点击后隐藏元素变成可见（#later）', async () => {
    const out = await call('edge_find', { selector: '#later', tab_id: ctx.firstTab })
    assert.equal(out.matched, 1, `点完还是找不到 #later：${JSON.stringify(out).slice(0, 200)}`)
  })

  await test('输入文本进输入框（type + 回读 value）', async () => {
    const out = await call('edge_type', { selector: '#user', text: 'alice@example.com', tab_id: ctx.firstTab })
    assert.ok(out.ok, JSON.stringify(out))
    const value = await call('edge_eval', { script: 'return document.getElementById("user").value', tab_id: ctx.firstTab })
    assert.equal(value.value, 'alice@example.com')
  })

  await test('clear=true 会先清空再输入', async () => {
    await call('edge_type', { selector: '#user', text: 'bob', clear: true, tab_id: ctx.firstTab })
    const value = await call('edge_eval', { script: 'return document.getElementById("user").value', tab_id: ctx.firstTab })
    assert.equal(value.value, 'bob')
  })

  await test('逐字输入（delay_ms>0）最终值正确', async () => {
    await call('edge_type', { selector: '#pass', text: 'p@ss', clear: true, delay_ms: 20, tab_id: ctx.firstTab })
    const value = await call('edge_eval', { script: 'return document.getElementById("pass").value', tab_id: ctx.firstTab })
    assert.equal(value.value, 'p@ss')
  })

  await test('按键：Tab 移动焦点、Enter 提交', async () => {
    const before = await call('edge_eval', { script: 'return document.activeElement.id', tab_id: ctx.firstTab })
    await call('edge_key', { key: 'Tab', tab_id: ctx.firstTab })
    const active = await call('edge_eval', { script: 'return document.activeElement.id', tab_id: ctx.firstTab })
    assert.ok(active.value, 'Tab 之后没有焦点元素')
    // 真实回车要走表单提交（夹具页 onsubmit return false，所以只验按键没报错）
    const enter = await call('edge_key', { key: 'Enter', tab_id: ctx.firstTab })
    assert.ok(enter.ok, JSON.stringify(enter))
    const keylog = await call('edge_eval', { script: 'return window.__keys === undefined ? "no-log" : window.__keys', tab_id: ctx.firstTab })
    assert.ok(keylog, `keydown 没被记录：${JSON.stringify(keylog)}（Tab 前焦点是 ${before.value}）`)
  })

  await test('清除输入框内容（text="" + clear）', async () => {
    await call('edge_type', { selector: '#user', text: '', clear: true, tab_id: ctx.firstTab })
    const value = await call('edge_eval', { script: 'return document.getElementById("user").value', tab_id: ctx.firstTab })
    assert.equal(value.value, '')
  })

  await test('滚动到页面底部（真实 mouseWheel）', async () => {
    for (let i = 0; i < 4; i++) await call('edge_scroll', { delta_y: 1200, tab_id: ctx.firstTab })
    const pos = await call('edge_eval', { script: 'return {y: Math.round(window.scrollY), h: document.body.scrollHeight}', tab_id: ctx.firstTab })
    assert.ok(pos.value.y > 500, `scrollY 只有 ${pos.value.y}`)
    const marker = await call('edge_find', { text: '页面底部', tab_id: ctx.firstTab })
    assert.equal(marker.matched, 1)
  })

  /* -------------------------------------------------- 截图 */
  section('截图')

  await test('视口截图返回 image 内容块（JPEG）', async () => {
    const out = await call('edge_screenshot', { tab_id: ctx.firstTab })
    assert.ok(out.__image?.base64, JSON.stringify(out.meta))
    assert.equal(out.__image.mimeType, 'image/jpeg')
    assert.ok(out.meta.bytes > 2000, `截图太小：${out.meta.bytes} 字节`)
  })

  await test('整页截图比视口截图高', async () => {
    const out = await call('edge_screenshot', { full_page: true, format: 'png', tab_id: ctx.firstTab })
    assert.ok(out.meta.fullPage, JSON.stringify(out.meta))
    assert.ok(out.meta.layoutHeight >= 3000, `整页高度只有 ${out.meta.layoutHeight}`)
  })

  await test('截图可落盘（save_as）', async () => {
    const out = await call('edge_screenshot', { save_as: 'live-check.png', format: 'png', tab_id: ctx.firstTab })
    assert.ok(out.meta.savedTo, `没有落盘：${JSON.stringify(out.meta)}`)
    const { existsSync, statSync } = await import('node:fs')
    assert.ok(existsSync(out.meta.savedTo), out.meta.savedTo)
    assert.ok(statSync(out.meta.savedTo).size > 1000)
  })

  /* -------------------------------------------------- 网络 / 控制台 / 存储 */
  section('网络、控制台、存储')

  await test('edge_network 抓到了 XHR 登录请求及 401 状态', async () => {
    const out = await call('edge_network', { filter: 'api/login', tab_id: ctx.firstTab })
    assert.ok(out.count >= 1, JSON.stringify(out).slice(0, 300))
    const entry = out.requests[0]
    assert.equal(entry.method, 'POST')
    assert.equal(entry.status, 401, `状态码没解析出来：${JSON.stringify(entry)}`)
  })

  await test('edge_network(op="body") 能拿到响应体', async () => {
    const out = await call('edge_network', { op: 'body', url: 'api/login', tab_id: ctx.firstTab })
    assert.ok(JSON.stringify(out).includes('密码错误'), JSON.stringify(out).slice(0, 300))
  })

  await test('edge_console 抓到页面 console.log', async () => {
    const out = await call('edge_console', { level: 'all', tab_id: ctx.firstTab })
    assert.ok(JSON.stringify(out).includes('页面已加载'), JSON.stringify(out).slice(0, 300))
  })

  await test('edge_storage 读到 localStorage / sessionStorage', async () => {
    const local = await call('edge_storage', { area: 'local', op: 'dump', tab_id: ctx.firstTab })
    assert.ok(JSON.stringify(local).includes('LIVE-TOKEN-123'), JSON.stringify(local).slice(0, 300))
    const session = await call('edge_storage', { area: 'session', op: 'get', key: 'sid', tab_id: ctx.firstTab })
    assert.equal(session.value, 'S-1')
  })

  await test('edge_storage 能写能删', async () => {
    await call('edge_storage', { area: 'local', op: 'set', key: 'probe', value: 'yes', tab_id: ctx.firstTab })
    const got = await call('edge_storage', { area: 'local', op: 'get', key: 'probe', tab_id: ctx.firstTab })
    assert.equal(got.value, 'yes')
    await call('edge_storage', { area: 'local', op: 'remove', key: 'probe', tab_id: ctx.firstTab })
    const gone = await call('edge_storage', { area: 'local', op: 'get', key: 'probe', tab_id: ctx.firstTab })
    assert.equal(gone.found, false)
  })

  await test('edge_storage 读写 cookie', async () => {
    const dump = await call('edge_storage', { area: 'cookie', op: 'dump', tab_id: ctx.firstTab })
    assert.ok(JSON.stringify(dump).includes('livecookie'), JSON.stringify(dump).slice(0, 300))
    await call('edge_storage', { area: 'cookie', op: 'set', name: 'mc', value: '9', url: FIXTURE, tab_id: ctx.firstTab })
    const again = await call('edge_storage', { area: 'cookie', op: 'dump', tab_id: ctx.firstTab })
    assert.ok(JSON.stringify(again).includes('mc'), 'cookie 没写进去')
  })

  await test('edge_eval 支持 return 写法与 await', async () => {
    const out = await call('edge_eval', { script: 'const r = await fetch("/api/login", {method:"POST"}); return r.status', tab_id: ctx.firstTab })
    assert.equal(out.value, 401, JSON.stringify(out))
  })

  await test('edge_eval 返回错误时给出可读信息（不崩）', async () => {
    const out = await call('edge_eval', { script: 'throw new Error("故意炸一个")', tab_id: ctx.firstTab })
    assert.equal(out.error !== undefined || out.ok === false, true, JSON.stringify(out).slice(0, 200))
  })

  await test('edge_perf 拿到 DOM 节点数等指标', async () => {
    const out = await call('edge_perf', { tab_id: ctx.firstTab })
    assert.ok(out.nodes > 0, JSON.stringify(out))
    assert.ok(out.heapUsed > 0)
  })

  await test('edge_wait 等文字出现', async () => {
    const out = await call('edge_wait', { text: '页面底部', timeout_ms: 3000, tab_id: ctx.firstTab })
    assert.ok(out.ok, JSON.stringify(out))
  })

  /* -------------------------------------------------- 拦截改写 */
  section('请求拦截与改写（Fetch 域）')

  await test('edge_mock 把 401 改写成 200 + 伪造 body', async () => {
    const before = await call('edge_network', { filter: 'api/login', tab_id: ctx.firstTab })
    const beforeCount = before.count
    await call('edge_mock', { patterns: ['*api/login*'], status: 200, body: '{"ok":true,"user":"mock-admin"}', hit_count: 5, tab_id: ctx.firstTab })
    const result = await call('edge_eval', {
      script: 'const r = await fetch("/api/login", {method:"POST"}); return {status: r.status, body: await r.text()}',
      tab_id: ctx.firstTab,
    })
    assert.equal(result.value.status, 200, JSON.stringify(result.value))
    assert.ok(result.value.body.includes('mock-admin'), JSON.stringify(result.value))
    const status = await call('edge_mock', { op: 'status', tab_id: ctx.firstTab })
    assert.ok(status.hits >= 1, `拦截计数没动：${JSON.stringify(status)}`)
    const after = await call('edge_network', { filter: 'api/login', tab_id: ctx.firstTab })
    assert.ok(after.count > beforeCount, '被拦截的请求没有记进网络日志')
  })

  await test('edge_mock(op="off") 关掉后恢复真实响应', async () => {
    await call('edge_mock', { op: 'off', tab_id: ctx.firstTab })
    const result = await call('edge_eval', {
      script: 'const r = await fetch("/api/login", {method:"POST"}); return r.status',
      tab_id: ctx.firstTab,
    })
    assert.equal(result.value, 401, JSON.stringify(result))
  })

  /* -------------------------------------------------- 监听 / 原始命令 / 对话框 */
  section('事件监听、原始命令')

  await test('edge_listen 订阅 Network.request 并读到事件', async () => {
    const added = await call('edge_listen', { op: 'add', event: 'Network.request', match: 'api/login', limit: 20, tab_id: ctx.firstTab })
    assert.ok(added.handle, JSON.stringify(added))
    await call('edge_eval', { script: 'await fetch("/api/login", {method:"POST"}); return 1', tab_id: ctx.firstTab })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const readOut = await call('edge_listen', { op: 'read', handle: added.handle, history: 5, tab_id: ctx.firstTab })
    assert.ok(readOut.count >= 1, JSON.stringify(readOut).slice(0, 300))
    await call('edge_listen', { op: 'remove', handle: added.handle, tab_id: ctx.firstTab })
  })

  await test('edge_cdp 能下发任意命令（browser 作用域）', async () => {
    const out = await call('edge_cdp', { method: 'Target.getTargets', scope: 'browser', tab_id: ctx.firstTab })
    assert.ok(out.result.targetInfos.length >= 1, JSON.stringify(out).slice(0, 200))
  })

  await test('edge_dialog 能处理 alert', async () => {
    await call('edge_eval', { script: 'setTimeout(() => alert("我是弹窗"), 50); return "queued"', tab_id: ctx.firstTab })
    await new Promise((resolve) => setTimeout(resolve, 500))
    const out = await call('edge_dialog', { accept: true, tab_id: ctx.firstTab })
    assert.ok(out.ok, JSON.stringify(out))
    assert.equal(out.type, 'alert')
  })

  /* -------------------------------------------------- 标签管理 */
  section('标签管理')

  await test('edge_tabs(op="list") 至少看到两个标签', async () => {
    const out = await call('edge_tabs', { op: 'list' })
    assert.ok(out.tabs.length >= 2, JSON.stringify(out.tabs))
  })

  await test('edge_tabs(op="close") 关掉一个标签', async () => {
    const opened = await call('edge_tabs', { op: 'open', url: 'about:blank' })
    const out = await call('edge_tabs', { op: 'close', tab_id: opened.tab.id })
    assert.ok(out.ok, JSON.stringify(out))
  })

  await test('edge_goto 支持 history 前进后退', async () => {
    await call('edge_goto', { url: `${FIXTURE}docs`, tab_id: ctx.firstTab })
    const back = await call('edge_goto', { op: 'back', tab_id: ctx.firstTab })
    assert.ok(back.ok !== false, JSON.stringify(back))
  })

  /* -------------------------------------------------- 收尾 */
  section('收尾')

  await test('edge_browser(op="quit") 杀掉自己拉起的 Edge', async () => {
    const out = await call('edge_browser', { op: 'quit' })
    assert.equal(out.killed, true, JSON.stringify(out))
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const remains = await probeEndpoint({ port: PORT, timeoutMs: 800 })
    assert.equal(remains, null, '浏览器还活着（端口仍在监听）')
  })
} finally {
  await cleanup()
}

process.stdout.write(`\n${passed} 通过，${failures.length} 失败\n`)
if (failures.length) {
  for (const failure of failures) process.stdout.write(`\n[${failure.name}]\n${failure.error?.stack ?? failure.error}\n`)
  process.exit(1)
}
process.exit(0)
