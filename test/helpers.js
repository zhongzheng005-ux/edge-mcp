/**
 * 极小的 MCP stdio 客户端 + 假 CDP 浏览器，用来在没有真实 Edge 的环境下验证整条链路。
 *
 * 假 CDP 只实现「协议形状」：WebSocket 端点、/json/version、/json/list、Target/Page/Runtime 等命令的
 * 合理返回值与事件。页面脚本的真实行为由 test/live.js 对着真 Edge 验。
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/* ------------------------------------------------------------------ WebSocket 服务端（够用即可） */

export function startFakeWsServer({ onCommand, onConnection, onHttp }) {
  const server = createServer((req, res) => {
    if (onHttp && onHttp(req, res)) return
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const sockets = new Set()

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_MAGIC).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    onConnection?.(socket)

    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const frame = decodeFrame(buffer)
        if (!frame) break
        buffer = buffer.slice(frame.totalLength)
        if (frame.opcode === 0x8) {
          sockets.delete(socket)
          socket.end(encodeFrame(Buffer.alloc(0), 0x8))
          return
        }
        if (frame.opcode === 0x1) {
          let message
          try {
            message = JSON.parse(frame.payload.toString('utf8'))
          } catch {
            continue
          }
          const reply = onCommand?.(message, socket)
          if (reply) socket.write(encodeFrame(Buffer.from(JSON.stringify(reply), 'utf8'), 0x1))
        }
      }
    })
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
  })

  return {
    server,
    sockets,
    /** 主动往所有连接推一条事件。 */
    broadcast(payload) {
      const frame = encodeFrame(Buffer.from(JSON.stringify(payload), 'utf8'), 0x1)
      for (const socket of sockets) {
        try {
          socket.write(frame)
        } catch {}
      }
    },
    listen(port = 0) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)))
    },
    close() {
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {}
      }
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

function decodeFrame(buffer) {
  if (buffer.length < 2) return null
  const first = buffer[0]
  const second = buffer[1]
  const masked = (second & 0x80) !== 0
  let length = second & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  let maskKey = null
  if (masked) {
    if (buffer.length < offset + 4) return null
    maskKey = buffer.slice(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return null
  const payload = Buffer.from(buffer.slice(offset, offset + length))
  if (maskKey) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4]
  }
  return { opcode: first & 0x0f, payload, totalLength: offset + length }
}

function encodeFrame(payload, opcode = 0x1) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

/* ------------------------------------------------------------------ 假浏览器 */

/** 默认的命令应答表；未列出的命令返回 {}。 */
export function fakeBrowser({ pages = [], version = 'HeadlessEdg/154.0.0.0' } = {}) {
  const state = {
    pages: pages.map((page, index) => ({ targetId: page.targetId ?? `TARGET${index + 1}`, ...page })),
    sessions: new Map(),
    commands: [],
    nextSession: 1,
    targetForAttach: null,
  }

  const command = (message, socket) => {
    state.commands.push(message.method)
    if (message.method === 'Target.attachToTarget') {
      const sessionId = `SESSION-${state.nextSession++}`
      state.sessions.set(sessionId, message.params.targetId)
      state.targetForAttach = { sessionId, socket }
      return { id: message.id, result: { sessionId } }
    }
    const handler = HANDLERS[message.method]
    const result = handler ? handler(message.params ?? {}, state) : {}
    return { id: message.id, result }
  }

  return { state, command }
}

/**
 * 起一个完整的假 CDP 端点：HTTP(/json/version, /json/list) + WebSocket 命令通道。
 * 返回 { port, ws, state, broadcast, close }。
 */
export async function startFakeCdp({ pages = [{ targetId: 'TARGET1', url: 'https://example.com/', title: 'Example' }], version = 'HeadlessEdg/154.0.0.0', protocol = '1.3' } = {}) {
  const fake = fakeBrowser({ pages })
  let port = 0
  const ws = startFakeWsServer({
    onCommand: (message) => fake.command(message),
    onHttp: (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            Browser: version,
            'Protocol-Version': protocol,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeadlessEdg/154.0.4258.53',
            'V8-Version': '14.0.0',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/FAKE-BROWSER`,
          }),
        )
        return true
      }
      if (url.pathname === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            fake.state.pages.map((page) => ({
              id: page.targetId,
              type: 'page',
              title: page.title ?? 'about:blank',
              url: page.url ?? 'about:blank',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${page.targetId}`,
            })),
          ),
        )
        return true
      }
      return false
    },
  })
  port = await ws.listen(0)

  return {
    port,
    ws,
    state: fake.state,
    /** 往所有连接推一条 CDP 事件（页面会话才收得到）。 */
    emit(method, params = {}, sessionId) {
      const session = sessionId ?? [...fake.state.sessions.keys()][0]
      ws.broadcast({ method, params, sessionId: session })
    },
    close: () => ws.close(),
  }
}

const HANDLERS = {
  'Target.getTargets': (params, state) => ({
    targetInfos: state.pages.map((page) => ({ targetId: page.targetId, type: 'page', title: page.title ?? 'about:blank', url: page.url ?? 'about:blank', attached: false })),
  }),
  'Target.createTarget': (params, state) => {
    const targetId = `TARGET-NEW-${state.pages.length + 1}`
    state.pages.push({ targetId, url: params.url ?? 'about:blank', title: params.url ?? 'about:blank' })
    return { targetId }
  },
  'Target.closeTarget': () => ({ success: true }),
  'Target.activateTarget': () => ({}),
  'Page.enable': () => ({}),
  'Runtime.enable': () => ({}),
  'Network.enable': () => ({}),
  'Log.enable': () => ({}),
  'DOM.enable': () => ({}),
  'Page.getNavigationHistory': () => ({ currentIndex: 0, entries: [{ id: 1, url: 'about:blank', title: 'about:blank' }] }),
  'Page.navigate': (params) => ({ frameId: 'FRAME1', loaderId: 'LOADER1', url: params.url }),
  'Page.reload': () => ({}),
  'Page.captureScreenshot': () => ({ data: Buffer.from('fake-jpeg-bytes').toString('base64') }),
  'Page.handleJavaScriptDialog': () => ({}),
  'Page.navigateToHistoryEntry': () => ({}),
  'Runtime.evaluate': (params) => {
    if (params.expression === 'document.readyState') return { result: { type: 'string', value: 'complete' } }
    if (params.expression === 'document.title') return { result: { type: 'string', value: 'Fake Page' } }
    if (params.expression === 'location.href') return { result: { type: 'string', value: 'about:blank' } }
    if (params.expression === 'location.origin') return { result: { type: 'string', value: 'null' } }
    if (String(params.expression).includes('innerWidth')) return { result: { type: 'object', value: { w: 1280, h: 720 } } }
    if (String(params.expression).includes('scrollY')) return { result: { type: 'object', value: { y: 0, maxY: 100 } } }
    if (String(params.expression).includes('localStorage.length')) return { result: { type: 'object', value: { token: 'fake' } } }
    return { result: { type: 'object', value: null } }
  },
  'Network.getCookies': () => ({
    cookies: [{ name: 'session', value: 'fake-cookie', domain: 'example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', session: true, expires: 0 }],
  }),
  'Network.setCookie': () => ({ success: true }),
  'Network.deleteCookies': () => ({}),
  'Network.clearBrowserCookies': () => ({}),
  'Network.getResponseBody': () => ({ body: '{"hello":"world"}', base64Encoded: false }),
  'Performance.enable': () => ({}),
  'Performance.getMetrics': () => ({ metrics: [{ name: 'JSHeapUsedSize', value: 1048576 }, { name: 'Nodes', value: 42 }, { name: 'LayoutCount', value: 3 }, { name: 'JSEventListeners', value: 7 }] }),
  'Accessibility.enable': () => ({}),
  'Accessibility.getFullAXTree': () => ({ nodes: [{ role: { value: 'button' }, name: { value: '登录' }, ignored: false }] }),
  'Fetch.enable': () => ({}),
  'Fetch.disable': () => ({}),
  'Fetch.continueRequest': () => ({}),
  'Fetch.fulfillRequest': () => ({}),
}

/* ------------------------------------------------------------------ MCP stdio 客户端 */

export function startMcpClient({ command = process.execPath, args = [], env = {}, cwd } = {}) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, cwd })
  const pending = new Map()
  const notifications = []
  const stderr = []
  let buffer = Buffer.alloc(0)
  let nextId = 1

  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const text = buffer.toString('utf8')
      const newline = text.indexOf('\n')
      if (newline < 0) break
      const line = text.slice(0, newline).trim()
      buffer = Buffer.from(text.slice(newline + 1), 'utf8')
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        stderr.push(`（无法解析的一行）${line}`)
        continue
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve } = pending.get(message.id)
        pending.delete(message.id)
        resolve(message)
      } else {
        notifications.push(message)
      }
    }
  })
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)))

  const request = (method, params = {}, timeoutMs = 15_000) => {
    const id = nextId++
    const payload = { jsonrpc: '2.0', id, method, params }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        // 子进程如果启动就崩了，真正的错误在 stderr 里——把它一起抛出来，别只看到「超时」
        const detail = stderr.join('').trim()
        reject(new Error(`MCP 请求超时：${method}${detail ? `\n子进程 stderr：\n${detail}` : ''}${child.exitCode !== null ? `\n子进程已退出，code=${child.exitCode}` : ''}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
      })
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }

  const notify = (method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)

  return {
    child,
    request,
    notify,
    notifications,
    stderr,
    async initialize() {
      const response = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'edge-mcp-test', version: '0.0.1' },
      })
      notify('notifications/initialized')
      return response
    },
    async callTool(name, args = {}, timeoutMs = 20_000) {
      return request('tools/call', { name, arguments: args }, timeoutMs)
    },
    async listTools() {
      return request('tools/list', {})
    },
    async stop() {
      child.stdin.end()
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill()
          resolve()
        }, 2000)
        child.on('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

/** 从 tools/call 的返回里抠出文本。 */
export function resultText(response) {
  const content = response?.result?.content ?? []
  return content
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
}

export function resultJson(response) {
  return JSON.parse(resultText(response))
}
