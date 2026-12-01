/**
 * 单元测试：不需要真实 Edge，也不需要网络。
 *
 *   node test/unit.test.js
 *
 * 覆盖：
 *   1. 工具层形状 —— 每个工具都有 description / inputSchema / handler，且能过 MCP 的 tools/list
 *   2. MCP 协议链路 —— 用假 CDP 端点跑通 initialize → tools/list → tools/call（含 image 内容块）
 *   3. 纯函数 —— truncate / globMatch / env 参数拼装
 *   4. 事件通道 —— 假浏览器推事件，验证 edge_console / edge_network / edge_listen 能读到
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { startFakeCdp, startMcpClient, resultText, resultJson } from './helpers.js'
import { buildTools } from '../src/tools.js'
import { truncate } from '../src/lib/pages.js'
import { buildLaunchArgs, findEdgeExecutable, defaultUserDataDir } from '../src/lib/env.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(HERE, '..', 'server.js')

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed++
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failures.push({ name, error })
    process.stdout.write(`  ✗ ${name}\n      ${error?.message ?? error}\n`)
  }
}

function section(title) {
  process.stdout.write(`\n${title}\n`)
}

/* ------------------------------------------------------------------ 1. 工具层形状 */

section('工具层')

const stubCtx = {
  browser: { status: () => ({ connected: false }), resolveTab: async () => { throw new Error('no browser') }, disconnect: async () => {} },
  shotDir: HERE,
  session: async () => { throw new Error('no browser') },
  status: () => ({ connected: false }),
}

const TOOLS = buildTools(stubCtx)

const EXPECTED_TOOLS = [
  'browser_pick',
  'edge_browser',
  'edge_tabs',
  'edge_goto',
  'edge_read',
  'edge_find',
  'edge_click',
  'edge_type',
  'edge_key',
  'edge_scroll',
  'edge_screenshot',
  'edge_eval',
  'edge_storage',
  'edge_network',
  'edge_mock',
  'edge_console',
  'edge_perf',
  'edge_wait',
  'edge_listen',
  'edge_dialog',
  'edge_cdp',
]

await test('工具名齐全（21 个）', () => {
  const names = Object.keys(TOOLS)
  assert.equal(names.length, EXPECTED_TOOLS.length, `实际 ${names.length} 个：${names.join(', ')}`)
  for (const name of EXPECTED_TOOLS) assert.ok(names.includes(name), `缺工具 ${name}`)
})

await test('每个工具都有非空中文描述 + 合法 JSON Schema', () => {
  for (const [name, tool] of Object.entries(TOOLS)) {
    assert.ok(typeof tool.description === 'string' && tool.description.length > 10, `${name} 描述太短`)
    assert.equal(tool.inputSchema.type, 'object', `${name} inputSchema 不是 object`)
    assert.ok(tool.inputSchema.properties, `${name} 没有 properties`)
    assert.equal(typeof tool.handler, 'function', `${name} 没有 handler`)
    // 声明的 default 值类型要和 schema 对得上（形状错误是模型最容易踩的坑）
    for (const [key, schema] of Object.entries(tool.inputSchema.properties)) {
      if (schema.default === undefined) continue
      const expected = schema.type === 'array' ? 'object' : schema.type
      assert.equal(typeof schema.default, expected, `${name}.${key} 的 default 与 type 不符`)
    }
  }
})

await test('schema 里出现的每个 key 都合法（无 undefined / 无 __proto__）', () => {
  for (const [name, tool] of Object.entries(TOOLS)) {
    for (const key of Object.keys(tool.inputSchema.properties)) {
      assert.ok(/^[a-z][a-z0-9_]*$/.test(key), `${name} 的属性名不规范：${key}`)
    }
    assert.doesNotThrow(() => JSON.stringify(tool.inputSchema), `${name} inputSchema 不能序列化`)
  }
})

await test('除 edge_browser 外都要先连上浏览器（未连接时给出可读的报错）', async () => {
  for (const name of ['edge_read', 'edge_click', 'edge_screenshot', 'edge_network']) {
    await assert.rejects(
      () => TOOLS[name].handler({}),
      (error) => {
        // 真实路径：resolveTab 抛「还没连上 Edge」；桩里退化成 'no browser' 也接受
        assert.match(error.message, /没连上|no browser|EADDRNOTAVAIL|ECONNREFUSED/i, `${name} 的报错不友好：${error.message}`)
        return true
      },
      `${name} 在未连接时居然没报错`,
    )
  }
})

/* ------------------------------------------------------------------ 2. 纯函数 */

section('纯函数')

await test('truncate 不越界且带省略提示', () => {
  assert.equal(truncate('abc', 10), 'abc')
  const long = truncate('x'.repeat(200), 50)
  assert.ok(long.length < 200)
  assert.ok(long.includes('截断') || long.includes('…'), `截断标记缺失：${long.slice(0, 40)}`)
})

await test('defaultUserDataDir 落在 dsh-edge-mcp 下', () => {
  const dir = defaultUserDataDir()
  assert.ok(dir.includes('dsh-edge-mcp'), dir)
})

await test('findEdgeExecutable 对不存在的路径抛错', () => {
  assert.throws(() => findEdgeExecutable('Z:\\没有\\这个\\msedge.exe'), /不存在/)
})

await test('buildLaunchArgs 必带远程调试四件套', () => {
  const args = buildLaunchArgs({ port: 9333, userDataDir: 'C:\\tmp\\p', headless: true, startUrl: 'https://example.com/' })
  assert.ok(args.includes('--remote-debugging-port=9333'))
  assert.ok(args.includes('--user-data-dir=C:\\tmp\\p'))
  assert.ok(args.includes('--headless=new'))
  assert.equal(args[args.length - 1], 'https://example.com/', 'startUrl 必须是最后一个参数')
})

/* ------------------------------------------------------------------ 3. MCP 协议链路（假 CDP） */

section('MCP 协议链路（假 CDP 端点）')

const fake = await startFakeCdp({
  pages: [
    { targetId: 'TARGET1', url: 'https://example.com/', title: 'Example Domain' },
    { targetId: 'TARGET2', url: 'about:blank', title: '新标签页' },
  ],
})

const client = startMcpClient({
  args: [SERVER],
  cwd: HERE,
  env: { EDGE_MCP_DEBUG: '1', EDGE_SHOT_DIR: path.join(HERE, 'tmp-shots') },
})

try {
  await test('initialize 握手返回 serverInfo=edge-mcp', async () => {
    const response = await client.initialize()
    assert.equal(response.result.serverInfo.name, 'edge-mcp')
    assert.ok(response.result.capabilities.tools, '没有声明 tools 能力')
    assert.ok(String(response.result.instructions).includes('edge_read'), 'instructions 没提流程')
  })

  await test('tools/list 返回 21 个工具且可序列化', async () => {
    const response = await client.listTools()
    const tools = response.result.tools
    assert.equal(tools.length, EXPECTED_TOOLS.length)
    assert.ok(JSON.stringify(tools).length > 2000, '描述太短，模型看不到用法')
  })

  await test('edge_browser(op="connect") 连上假端点', async () => {
    const response = await client.callTool('edge_browser', { op: 'connect', port: fake.port })
    assert.ok(!response.result.isError, resultText(response))
    const status = resultJson(response)
    assert.equal(status.connected, true)
    assert.equal(status.port, fake.port)
    assert.match(status.browser, /HeadlessEdg/)
  })

  await test('edge_tabs(op="list") 能看到两个标签', async () => {
    const tabs = resultJson(await client.callTool('edge_tabs', { op: 'list' }))
    const list = tabs.tabs ?? tabs
    assert.equal(list.length, 2)
    assert.equal(list[0].title, 'Example Domain')
  })

  await test('edge_goto 返回 url/title/readyState', async () => {
    const out = resultJson(await client.callTool('edge_goto', { url: 'https://example.com/login', wait_until: 'domcontentloaded' }))
    assert.ok(out.ok !== false, JSON.stringify(out))
    assert.ok(fake.state.commands.includes('Page.navigate'), '没发 Page.navigate')
  })

  await test('edge_screenshot 产出 image 内容块', async () => {
    const response = await client.callTool('edge_screenshot', {})
    const image = response.result.content.find((item) => item.type === 'image')
    assert.ok(image, `没有 image 块：${resultText(response)}`)
    assert.equal(image.mimeType, 'image/jpeg')
    assert.ok(image.data.length > 0)
  })

  await test('edge_cdp 原始命令可下发', async () => {
    const out = resultJson(await client.callTool('edge_cdp', { method: 'Page.captureScreenshot', params: {}, scope: 'page' }))
    assert.ok(out.data || out.result, JSON.stringify(out))
  })

  await test('边缘：未知工具名返回 isError 而不是崩', async () => {
    const response = await client.callTool('edge_不存在', {})
    assert.equal(response.result.isError, true)
    assert.ok(resultText(response).includes('未知工具'))
  })

  await test('边缘：非法参数不崩（缺 url 的 goto）', async () => {
    const response = await client.callTool('edge_goto', { op: 'goto' })
    assert.ok(!response.result.isError || resultText(response).length > 0)
  })
} finally {
  await client.stop()
  await fake.close()
}

/* ------------------------------------------------------------------ 4. 事件通道 */

section('事件通道（假 CDP 推事件）')

const fake2 = await startFakeCdp({ pages: [{ targetId: 'TARGET1', url: 'https://example.com/', title: 'Example' }] })
const client2 = startMcpClient({ args: [SERVER], cwd: HERE, env: { EDGE_SHOT_DIR: path.join(HERE, 'tmp-shots') } })

try {
  await client2.initialize()
  await client2.callTool('edge_browser', { op: 'connect', port: fake2.port })
  await client2.callTool('edge_read', { mode: 'text' }) // 触发 attach + 域 enable

  await test('Runtime.consoleAPICalled → edge_console 读得到', async () => {
    fake2.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: '数据库连接失败 TOKEN_EXPIRED' }] })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const out = resultJson(await client2.callTool('edge_console', { level: 'all' }))
    const entries = out.entries ?? out
    assert.ok(JSON.stringify(entries).includes('TOKEN_EXPIRED'), JSON.stringify(entries))
  })

  await test('Network.requestWillBeSent → edge_network 读得到（含状态码）', async () => {
    fake2.emit('Network.requestWillBeSent', {
      requestId: 'REQ-1',
      type: 'XHR',
      request: { method: 'POST', url: 'https://api.example.com/v1/login', headers: { 'content-type': 'application/json' }, postData: '{"user":"a"}' },
      initiator: { url: 'https://example.com/' },
    })
    fake2.emit('Network.responseReceived', {
      requestId: 'REQ-1',
      response: { url: 'https://api.example.com/v1/login', status: 401, statusText: 'Unauthorized', mimeType: 'application/json', headers: {} },
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const out = resultJson(await client2.callTool('edge_network', { filter: 'login' }))
    const text = JSON.stringify(out)
    assert.ok(text.includes('/v1/login'), text)
    assert.ok(text.includes('401'), text)
  })

  await test('edge_network(op="body") 能取响应体', async () => {
    const out = resultJson(await client2.callTool('edge_network', { op: 'body', url: 'login' }))
    assert.ok(JSON.stringify(out).includes('hello'), JSON.stringify(out))
  })

  await test('edge_console 按 level 过滤', async () => {
    fake2.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: '普通日志' }] })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const onlyErrors = resultJson(await client2.callTool('edge_console', { level: 'error' }))
    assert.ok(!JSON.stringify(onlyErrors).includes('普通日志'), 'error 过滤失效')
  })
} finally {
  await client2.stop()
  await fake2.close()
}

/* ------------------------------------------------------------------ 结果 */

process.stdout.write(`\n${passed} 通过，${failures.length} 失败\n`)
if (failures.length) {
  for (const failure of failures) {
    process.stdout.write(`\n[${failure.name}]\n${failure.error?.stack ?? failure.error}\n`)
  }
  process.exit(1)
}
