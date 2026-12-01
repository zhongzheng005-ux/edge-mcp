#!/usr/bin/env node
/**
 * edge-mcp —— Microsoft Edge（Chromium CDP）MCP 服务器。
 *
 * 它给模型的是**一只真正的手**：能开标签、点按钮、填表单、读页面、看流量、改响应、截图，
 * 操作的就是用户本地那个 Edge —— 登录态、扩展、代理设置全都真实存在，所以「登录后才能看的页面」
 * 也能直接看，不用再去导 cookie。
 *
 * 传输：stdio（MCP 标准）。依赖只有 @modelcontextprotocol/sdk，WebSocket 用 Node 内置的。
 *
 * 环境变量：
 *   EDGE_DEBUG_PORT         DevTools 端口（默认 9222）
 *   EDGE_DEBUG_HOST         默认 127.0.0.1
 *   EDGE_EXE                msedge.exe 路径（默认自动探测）
 *   EDGE_USER_DATA_DIR      launch 用的 profile 目录
 *   EDGE_PROFILE_DIRECTORY  Edge profile 名（Default / Profile 1 …）
 *   EDGE_START_URL          launch 的初始页面
 *   EDGE_SHOT_DIR           截图落盘目录（默认 <cwd>/shots）
 *   EDGE_AUTO_CONNECT=1     启动时自动尝试连一次（默认不连）
 *   EDGE_KEEP_NETWORK_ON_NAV=1  换页时不清网络记录
 */

import path from 'node:path'
import process from 'node:process'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { CdpBrowser } from './src/lib/browser.js'
import { buildTools } from './src/tools.js'
import { truncate } from './src/lib/pages.js'

const SHOT_DIR = process.env.EDGE_SHOT_DIR ?? path.join(process.cwd(), 'shots')

const browser = new CdpBrowser({
  host: process.env.EDGE_DEBUG_HOST ?? '127.0.0.1',
  port: Number(process.env.EDGE_DEBUG_PORT ?? 9222),
})

let shuttingDown = false

/** 工具上下文：handler 只依赖这一层，方便单测时换成假的。 */
const ctx = {
  browser,
  shotDir: SHOT_DIR,
  session: (args = {}) => browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index }),
  status: () => browser.status(),
}

const TOOLS = buildTools(ctx)
const TOOL_NAMES = Object.keys(TOOLS)

/* ------------------------------------------------------------------ 结果格式化 */

function formatValue(value) {
  if (value === null || value === undefined) return 'ok'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function toMcpResult(raw) {
  if (raw && raw.__image) {
    const { base64, mimeType } = raw.__image
    const content = []
    if (base64) content.push({ type: 'image', data: base64, mimeType })
    content.push({ type: 'text', text: formatValue(raw.meta) })
    return { content }
  }
  return { content: [{ type: 'text', text: truncate(formatValue(raw), 60000) }] }
}

/* ------------------------------------------------------------------ MCP server */

const server = new Server(
  { name: 'edge-mcp', version: '0.1.0' },
  {
    capabilities: { tools: {} },
    instructions:
      '控制本机 Microsoft Edge。★ 浏览器选择器（硬性）：任何涉及浏览器的操作（打开网页/登录态页面/点按钮/截图/看流量），' +
      '先调 browser_pick 拿到 question + options，原样用 ask_user_question 弹给用户选「Edge MCP」还是「Google MCP」，' +
      '按用户勾选结果用对应 MCP 的工具（edge_* 或 google_*）。不要替用户选、不要两个都调。' +
      '选 Edge 后典型流程：edge_browser(op="connect") 复用已开的 Edge（失败再 op="launch"）→ ' +
      'edge_tabs(op="open", url=...) → edge_read 看页面 → edge_click / edge_type 操作 → edge_read 或 edge_screenshot 确认结果。' +
      '所有操作都作用在真实浏览器上（含你的登录态），点击前建议先 edge_find 确认目标唯一。',
  },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOL_NAMES.map((name) => ({ name, description: TOOLS[name].description, inputSchema: TOOLS[name].inputSchema })),
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params?.name
  const args = request.params?.arguments ?? {}
  const tool = TOOLS[name]
  if (!tool) {
    return { isError: true, content: [{ type: 'text', text: `未知工具：${name}。可用：${TOOL_NAMES.join(', ')}` }] }
  }
  try {
    return toMcpResult(await tool.handler(args))
  } catch (error) {
    const detail = error?.data ? `\nCDP 详情：${formatValue(error.data)}` : ''
    return { isError: true, content: [{ type: 'text', text: `${name} 执行失败：${error?.message ?? error}${detail}` }] }
  }
})

/* ------------------------------------------------------------------ 生命周期 */

async function shutdown(reason) {
  if (shuttingDown) return
  shuttingDown = true
  try {
    // 只断开连接；本服务拉起的 Edge 留着（用户可能还在用）——要关就用 edge_browser(op="quit")
    await browser.disconnect()
  } catch {}
  if (process.env.EDGE_MCP_DEBUG) console.error(`[edge-mcp] 退出：${reason}`)
}

process.on('SIGINT', async () => {
  await shutdown('SIGINT')
  process.exit(0)
})
process.on('SIGTERM', async () => {
  await shutdown('SIGTERM')
  process.exit(0)
})
process.stdin.on('close', () => shutdown('stdin closed'))
process.stdin.on('end', () => shutdown('stdin closed'))

if (process.env.EDGE_AUTO_CONNECT === '1') {
  browser.connect().catch(() => {})
}

const transport = new StdioServerTransport()
await server.connect(transport)

if (process.env.EDGE_MCP_DEBUG) {
  console.error(`[edge-mcp] ready · 工具 ${TOOL_NAMES.length} 个 · 截图目录 ${SHOT_DIR}`)
}
