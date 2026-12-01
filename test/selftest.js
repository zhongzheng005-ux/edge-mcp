/**
 * 冒烟自检：不需要 Edge，也不 spawn 子进程。
 * 检查模块能加载、Edge 能被找到、工具表形状正常，并打印一份环境报告。
 *
 *   node test/selftest.js
 */

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { buildTools } from '../src/tools.js'
import { DEFAULT_HOST, DEFAULT_PORT, buildLaunchArgs, defaultUserDataDir, findEdgeExecutable, probeEndpoint } from '../src/lib/env.js'
import { CdpBrowser } from '../src/lib/browser.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const lines = []
const push = (label, value) => lines.push(`  ${label.padEnd(22)}${value}`)

push('Node', `${process.version}（${process.platform}/${process.arch}）`)
push('工作目录', process.cwd())
push('Edge 可执行文件', (() => {
  try {
    return findEdgeExecutable()
  } catch (error) {
    return `✗ ${error.message.split('\n')[0]}`
  }
})())
push('DevTools 端点', `${DEFAULT_HOST}:${DEFAULT_PORT}`)

const probe = await probeEndpoint({ timeoutMs: 800 })
push('端点探测', probe ? `✓ 已有一个 Edge 在跑：${probe.browser}` : '（没有实例在监听，launch 时会自己拉一个）')

push('默认 profile 目录', defaultUserDataDir())
push('启动参数样例', buildLaunchArgs({ port: DEFAULT_PORT, userDataDir: defaultUserDataDir() }).join(' '))

const browser = new CdpBrowser({ host: DEFAULT_HOST, port: DEFAULT_PORT })
push('浏览器状态', JSON.stringify(browser.status()))

const TOOLS = buildTools({ browser, shotDir: path.join(HERE, 'tmp-shots'), session: async () => browser.resolveTab({}), status: () => browser.status() })
push('工具数量', Object.keys(TOOLS).length)

let schemaIssues = 0
for (const [name, tool] of Object.entries(TOOLS)) {
  try {
    JSON.stringify(tool.inputSchema)
  } catch {
    schemaIssues++
    lines.push(`  ✗ ${name} 的 inputSchema 不能序列化`)
  }
}
push('Schema 问题', schemaIssues === 0 ? '无' : `${schemaIssues} 个`)

process.stdout.write(`edge-mcp 自检\n${lines.join('\n')}\n`)
process.exit(schemaIssues === 0 ? 0 : 1)
