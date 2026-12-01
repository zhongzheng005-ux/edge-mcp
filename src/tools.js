/**
 * 工具注册表：17 个工具，覆盖「开浏览器 → 开标签 → 导航 → 看懂页面 → 动手 → 看流量/存储/性能」。
 *
 * 每个 handler 拿到 ToolContext（见 server.js），自己负责把参数翻成 lib 调用，
 * 并返回一个普通对象；server.js 只负责把对象压成 MCP 的 text / image 内容块。
 */

import * as P from './lib/pages.js'

export function buildTools(ctx) {
  const S = (args) => ctx.session(args)
  const waitUntil = (args) => args.wait_until ?? 'load'

  return {
    /* ------------------------------------------------------------ browser picker */
    browser_pick: {
      description:
        '【浏览器 MCP 选择器 · 调用任何浏览器操作前必须先调这个】' +
        '当任务涉及浏览器操作（打开网页/登录态页面/点按钮/截图/看流量）时，边和 Google 两个 MCP 都能做，' +
        '先用本工具拿到选择问题与选项，原样用 ask_user_question 弹出让用户选「Edge MCP」还是「Google MCP」，' +
        '用户选 Edge 就用本 MCP 的 edge_* 工具，选 Google 就去调 google_* 工具。不要替用户选。',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '可选：本次要做的浏览器操作（如「打开网页」「看登录态页面」）' },
        },
      },
      handler: async (args) => ({
        question: '这次浏览器操作要用哪个浏览器的 MCP？',
        header: '选择浏览器 MCP',
        options: [
          { label: 'Edge MCP（推荐）', description: '用你本机已有的 Edge 登录态与标签，工具前缀 edge_*。' },
          { label: 'Google MCP', description: '用 Google MCP 独立浏览器实例（端口 9333），可配合 Google OAuth 登录态，工具前缀 google_*。' },
        ],
        reason: args?.reason ?? null,
        instruction: '把 question/options 原样交给 ask_user_question 弹给用户；按用户勾选结果选对应 MCP 的工具，别自作主张。',
      }),
    },

    /* ------------------------------------------------------------ browser */
    edge_browser: {
      description:
        '连接 / 启动 / 关闭 Microsoft Edge（CDP 远程调试）。第一次用先 op=connect（复用你已经开着的 Edge），' +
        '没连上再 op=launch（本服务自己拉一个独立 profile 的实例）。op=status 看当前状态，op=quit 断开并可关掉本服务拉起的那个实例。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['connect', 'launch', 'status', 'quit'], description: '默认 status' },
          port: { type: 'number', description: 'DevTools 端口，默认 9222（也可用 EDGE_DEBUG_PORT 环境变量）' },
          host: { type: 'string', description: '默认 127.0.0.1' },
          headless: { type: 'boolean', description: 'launch 时是否无头（默认 false：有头，方便你肉眼看）' },
          exe: { type: 'string', description: 'msedge.exe 路径，默认自动探测' },
          user_data_dir: { type: 'string', description: 'launch 时的 profile 目录，默认 %LOCALAPPDATA%\\dsh-edge-mcp\\profile' },
          profile_directory: { type: 'string', description: 'Edge profile 名（如 "Default"、"Profile 1"）' },
          start_url: { type: 'string', description: 'launch 时打开的初始页面' },
          extra_args: { type: 'array', items: { type: 'string' }, description: '额外 Chromium 启动参数' },
          kill: { type: 'boolean', description: 'op=quit 时是否杀掉本服务拉起的 Edge 进程（默认 true）' },
        },
      },
      handler: async (args) => {
        switch (args.op ?? 'status') {
          case 'status':
            return { ok: true, ...ctx.browser.status() }
          case 'connect':
            return { ok: true, ...(await ctx.browser.connect({ host: args.host, port: args.port })) }
          case 'launch':
            return {
              ok: true,
              ...(await ctx.browser.launch({
                host: args.host,
                port: args.port,
                exe: args.exe,
                headless: args.headless,
                userDataDir: args.user_data_dir,
                profileDirectory: args.profile_directory,
                startUrl: args.start_url,
                extraArgs: args.extra_args,
              })),
            }
          case 'quit':
            return { ok: true, ...(await ctx.browser.quit()) }
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    /* ------------------------------------------------------------ tabs */
    edge_tabs: {
      description:
        '标签页管理：list 列出所有标签（含 id/title/url，标记当前活动标签）、open 新开一个、switch 切换当前标签、close 关掉、activate 把窗口切到该标签。' +
        'tab_id 是 CDP 的 targetId，其它工具都能带 tab_id 精确指定操作对象。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['list', 'open', 'switch', 'close', 'activate'], description: '默认 list' },
          url: { type: 'string', description: 'op=open 的地址，默认 about:blank' },
          tab_id: { type: 'string', description: 'op=switch/close/activate 的目标 targetId' },
          tab_index: { type: 'number', description: '按 list 的顺序选标签，0 起' },
        },
      },
      handler: async (args) => {
        switch (args.op ?? 'list') {
          case 'list':
            return { ok: true, tabs: await ctx.browser.listTabs(), activeTab: ctx.browser.activeTargetId }
          case 'open': {
            const tab = await ctx.browser.newTab(args.url ?? 'about:blank')
            if (args.url && args.url !== 'about:blank') {
              const nav = await P.navigate(tab, args.url, { waitUntil: 'load', timeoutMs: 30_000 }).catch((error) => ({ ok: false, error: error.message }))
              return { ok: true, tab: { id: tab.targetId, url: args.url }, navigation: nav }
            }
            return { ok: true, tab: { id: tab.targetId, url: args.url ?? 'about:blank' } }
          }
          case 'switch': {
            const tab = await ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
            await ctx.browser.activateTab(tab.targetId)
            return { ok: true, activeTab: { id: tab.targetId, url: tab.info?.url, title: tab.info?.title } }
          }
          case 'activate': {
            const tab = await ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
            await ctx.browser.activateTab(tab.targetId)
            return { ok: true, activated: tab.targetId }
          }
          case 'close': {
            const tab = await ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
            await ctx.browser.closeTab(tab.targetId)
            return { ok: true, closed: tab.targetId, tabs: (await ctx.browser.listTabs()).length }
          }
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    /* ------------------------------------------------------------ navigation */
    edge_goto: {
      description:
        '导航：op=goto 打开网址（不带协议前缀自动补 https://）、back / forward 走历史、reload 刷新（可 ignore_cache）。' +
        '默认等到 load 事件完成；wait_until 可选 domcontentloaded / networkidle / none。返回最终 url、title、耗时和本次发起的请求数，' +
        'wait_for 给一段文字时会在加载后继续等它出现（SPA 首屏渲染慢时很有用）。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: '默认 goto' },
          url: { type: 'string', description: 'op=goto 的地址' },
          wait_until: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'none'], description: '默认 load' },
          timeout_ms: { type: 'number', description: '默认 30000' },
          wait_for: { type: 'string', description: '加载后继续等待页面出现这段文字' },
          wait_for_timeout_ms: { type: 'number', description: 'wait_for 的超时，默认 15000' },
          ignore_cache: { type: 'boolean', description: 'op=reload 时强刷' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const op = args.op ?? 'goto'
        let result
        if (op === 'goto') {
          if (!args.url) throw new Error('op=goto 需要 url')
          result = await P.navigate(session, args.url, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        } else if (op === 'back') {
          result = await P.goBack(session, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        } else if (op === 'forward') {
          result = await P.goForward(session, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        } else if (op === 'reload') {
          result = await P.reload(session, { ignoreCache: Boolean(args.ignore_cache), waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        } else {
          throw new Error(`不认识的 op：${op}`)
        }
        if (args.wait_for) {
          result.waitFor = await P.waitFor(session, { text: args.wait_for, timeoutMs: args.wait_for_timeout_ms ?? 15_000 })
        }
        return result
      },
    },

    /* ------------------------------------------------------------ read page */
    edge_read: {
      description:
        '把页面内容读成文字。mode=outline 是默认且最省 token 的：给出可交互元素清单（role、可见文字、可用选择器、坐标、是否禁用），' +
        '用它决定下一步点哪里。mode=text 取纯文本（正文抓取），html 取 DOM，aria 取无障碍树的文本视图。selector 可限定到某个容器。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['outline', 'text', 'html', 'aria'], description: '默认 outline' },
          selector: { type: 'string', description: '限定读取的容器，默认整个 body' },
          limit: { type: 'number', description: 'outline/aria 最多返回多少条，默认 150' },
          max_chars: { type: 'number', description: 'text/html 截断长度，默认 20000' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const mode = args.mode ?? 'outline'
        if (mode === 'aria') {
          await session.send('Accessibility.enable').catch(() => {})
          const { nodes } = await session.send('Accessibility.getFullAXTree', {}, { timeoutMs: 20_000 })
          const lines = []
          for (const node of nodes ?? []) {
            const role = node.role?.value
            if (!role || ['none', 'generic', 'InlineTextBox', 'StaticText'].includes(role)) continue
            if (node.ignored) continue
            const name = node.name?.value
            const value = node.value?.value
            lines.push(`${role}${name ? ` "${P.compact(name, 90)}"` : ''}${value ? ` = ${P.compact(value, 60)}` : ''}`)
            if (lines.length >= (args.limit ?? 150)) break
          }
          return { ok: true, mode: 'aria', count: lines.length, nodes: lines, url: await P.evaluateExpression(session, 'location.href') }
        }
        const data = await P.readPage(session, { mode, selector: args.selector, limit: args.limit })
        if (data.text) data.text = P.truncate(data.text, args.max_chars ?? 20000)
        if (data.html) data.html = P.truncate(data.html, args.max_chars ?? 20000)
        return data
      },
    },

    /* ------------------------------------------------------------ find */
    edge_find: {
      description:
        '在页面里找元素（不点击）。定位条件四选一：selector（CSS）、text（可见文字，默认最内层包含匹配）、' +
        'role + name（如 role="button", name="登录"）、xpath。返回匹配数量、每个命中的坐标/文本/选择器和推荐选择器。' +
        '默认只算「看得见的」元素（display:none / visibility:hidden / 0×0 的不算命中，会放在 hidden 字段里报告）；' +
        '想连隐藏节点一起看就传 include_hidden=true。点之前先用它确认目标唯一，比盲目点更省事。',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          role: { type: 'string', description: 'button / link / textbox / checkbox / combobox / heading …' },
          name: { type: 'string', description: '配合 role 的可访问名（模糊匹配）' },
          xpath: { type: 'string' },
          match: { type: 'string', enum: ['contains', 'exact', 'regex'], description: 'text 的匹配方式，默认 contains' },
          limit: { type: 'number', description: '最多返回几条命中，默认 10' },
          include_hidden: { type: 'boolean', description: 'true = 连 display:none 之类隐藏的节点也算命中（默认 false，只报可见元素）' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const target = { selector: args.selector, text: args.text, role: args.role, name: args.name, xpath: args.xpath }
        return P.findElements(session, target, {
          match: args.match ?? 'contains',
          limit: args.limit ?? 10,
          includeHidden: Boolean(args.include_hidden),
        })
      },
    },

    /* ------------------------------------------------------------ click */
    edge_click: {
      description:
        '点击元素。定位条件与 edge_find 相同；用真实鼠标事件点元素中心（会先 scrollIntoView），' +
        'hover/react 事件处理器都能正常触发。dry_run=true 只看会点哪里。clear=true 先清空输入框（点 checkbox 时可用来读回勾选状态），' +
        'count=2 双击，button=right 右键，wait_after_ms 点完等一会（等弹窗/请求）。',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          role: { type: 'string' },
          name: { type: 'string' },
          xpath: { type: 'string' },
          x: { type: 'number', description: '直接给视口坐标时用' },
          y: { type: 'number' },
          count: { type: 'number', description: '点击次数，2 = 双击' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          dry_run: { type: 'boolean', description: '只回报会点哪里，不真的点' },
          wait_after_ms: { type: 'number', description: '点完等待毫秒数，默认 300' },
          clear: { type: 'boolean', description: '点击前清空输入框内容' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if (args.x !== undefined && args.y !== undefined && !args.selector && !args.text && !args.role) {
          if (args.dry_run) return { ok: true, dryRun: true, wouldClick: { coords: { x: args.x, y: args.y } } }
          const base = { x: args.x, y: args.y, button: args.button ?? 'left', clickCount: args.count ?? 1 }
          await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: args.x, y: args.y })
          await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
          await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
          if ((args.wait_after_ms ?? 300) > 0) await P.sleep(args.wait_after_ms ?? 300)
          return { ok: true, clicked: { coords: { x: args.x, y: args.y } } }
        }
        const target = { selector: args.selector, text: args.text, role: args.role, name: args.name, xpath: args.xpath }
        return P.click(session, target, {
          button: args.button ?? 'left',
          count: args.count ?? 1,
          dryRun: Boolean(args.dry_run),
          waitAfterMs: args.wait_after_ms ?? 300,
          clear: args.clear,
          withValue: true,
        })
      },
    },

    /* ------------------------------------------------------------ type */
    edge_type: {
      description:
        '往输入框里输入文字。给了 target（selector/text/role+name/xpath）就先聚焦那个元素；不给我就假定你已经聚焦好了。' +
        'text 走 CDP Input.insertText（支持中文/emoji，synthetic 事件兼容 React）。clear=true 先清空，submit=true 输入完回车。' +
        'delay_ms>0 逐字输入（触发逐字校验/自动完成的页面需要）。返回输入框回读到的值，用它确认真的输进去了。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要输入的内容' },
          selector: { type: 'string' },
          role: { type: 'string' },
          name: { type: 'string' },
          xpath: { type: 'string' },
          clear: { type: 'boolean', description: '输入前清空' },
          submit: { type: 'boolean', description: '输入后回车' },
          delay_ms: { type: 'number', description: '逐字间隔毫秒，默认 0（一次插入）' },
          tab_id: { type: 'string' },
        },
        required: ['text'],
      },
      handler: async (args) => {
        const session = await S(args)
        const target = { selector: args.selector, text: args.name, role: args.role, name: args.name, xpath: args.xpath }
        const hasTarget = Boolean(args.selector || args.name || args.role || args.xpath)
        return P.typeText(session, {
          target: hasTarget ? target : null,
          text: args.text,
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          delayMs: args.delay_ms ?? 0,
        })
      },
    },

    /* ------------------------------------------------------------ key */
    edge_key: {
      description:
        '按特殊键：Enter / Tab / Escape / Backspace / Delete / 方向键 / PageUp / PageDown / Home / End / Space / F1–F12。' +
        'modifiers 支持 ctrl / shift / alt / meta（例如 ctrl=true + key="Enter" 就是在敲 Ctrl+Enter）；repeat 连按多次。',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: '例如 Enter' },
          ctrl: { type: 'boolean' },
          shift: { type: 'boolean' },
          alt: { type: 'boolean' },
          meta: { type: 'boolean' },
          repeat: { type: 'number', description: '连按几次，默认 1' },
          tab_id: { type: 'string' },
        },
        required: ['key'],
      },
      handler: async (args) => {
        const session = await S(args)
        const times = Math.max(1, Math.min(50, args.repeat ?? 1))
        const modifiers = { ctrl: args.ctrl, shift: args.shift, alt: args.alt, meta: args.meta }
        for (let i = 0; i < times; i++) {
          await P.pressKey(session, args.key, { modifiers })
          if (times > 1) await P.sleep(30)
        }
        return { ok: true, key: args.key, times, modifiers }
      },
    },

    /* ------------------------------------------------------------ scroll */
    edge_scroll: {
      description: '滚动页面（真实 mouseWheel 事件，懒加载列表靠它触发）。selector 给容器则在该容器上滚动，deltaY 正数向下、负数向上。',
      inputSchema: {
        type: 'object',
        properties: {
          delta_y: { type: 'number', description: '默认 600' },
          delta_x: { type: 'number', description: '默认 0' },
          selector: { type: 'string', description: '滚动容器' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        return P.scroll(session, { deltaY: args.delta_y ?? 600, deltaX: args.delta_x ?? 0, selector: args.selector })
      },
    },

    /* ------------------------------------------------------------ screenshot */
    edge_screenshot: {
      description:
        '截图并直接给模型看（JPEG）。full_page=true 抓整页（内部会先撑开懒加载容器，可能不准）。' +
        'save_as 给文件名时同时写盘（相对路径落在 EDGE_SHOT_DIR，默认 ./shots）。',
      inputSchema: {
        type: 'object',
        properties: {
          full_page: { type: 'boolean', description: '默认 false（只抓视口，省 token）' },
          format: { type: 'string', enum: ['jpeg', 'png'], description: '默认 jpeg' },
          quality: { type: 'number', description: 'JPEG 质量，默认 70' },
          save_as: { type: 'string', description: '例如 login.png' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const shot = await P.screenshot(session, {
          fullPage: Boolean(args.full_page),
          format: args.format ?? 'jpeg',
          quality: args.quality ?? 70,
          saveAs: args.save_as,
          dir: ctx.shotDir,
        })
        return { __image: shot, meta: { bytes: shot.bytes, savedTo: shot.savedTo, fullPage: shot.fullPage, layoutHeight: shot.layoutHeight } }
      },
    },

    /* ------------------------------------------------------------ eval */
    edge_eval: {
      description:
        '在当前页面执行 JS 并返回结果（最通用的兜底手段）。script 可以是表达式、多行函数体，或一个 (args)=>{...} 函数。' +
        '函数体写法里可用 await 和 return，并有两个预置变量：args（传入的 args 参数）和 page（{url,title,args}）。' +
        '返回值走 JSON 序列化；DOM 元素请自己转成文本再返回。',
      inputSchema: {
        type: 'object',
        properties: {
          script: { type: 'string', description: '例如 return document.querySelectorAll("a").length' },
          args: { description: '任意 JSON，脚本里用 args 取' },
          timeout_ms: { type: 'number', description: '默认 30000' },
          tab_id: { type: 'string' },
        },
        required: ['script'],
      },
      handler: async (args) => {
        const session = await S(args)
        const out = await P.evaluateUserScript(session, { script: args.script, args: args.args, timeoutMs: args.timeout_ms ?? 30_000 })
        if (out.ok && out.value !== undefined) out.value = typeof out.value === 'string' ? P.truncate(out.value, 20000) : out.value
        return out
      },
    },

    /* ------------------------------------------------------------ storage */
    edge_storage: {
      description:
        '读写页面存储。area=local/session 对应 localStorage/sessionStorage（op=dump/get/set/remove/clear）。' +
        'area=cookie 走 CDP Network：dump 列 cookie（含 httpOnly，这是 JS 拿不到的）、set 写 cookie（可用 http_only/secure/same_site/domain）、remove/clear。' +
        '做登录态/越权类排查时，cookie 的 httpOnly 与 same_site 字段是关键证据。',
      inputSchema: {
        type: 'object',
        properties: {
          area: { type: 'string', enum: ['local', 'session', 'cookie'], description: '默认 local' },
          op: { type: 'string', enum: ['dump', 'get', 'set', 'remove', 'clear'], description: '默认 dump' },
          key: { type: 'string', description: 'local/session 的键名' },
          name: { type: 'string', description: 'cookie 名（area=cookie 时的 key）' },
          value: { type: 'string' },
          url: { type: 'string', description: 'cookie 的作用域 URL，默认当前页' },
          domain: { type: 'string', description: 'cookie 域' },
          http_only: { type: 'boolean', description: '默认 true' },
          secure: { type: 'boolean' },
          same_site: { type: 'string', enum: ['Strict', 'Lax', 'None'] },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if (args.area === 'cookie') {
          return P.cookieAction(session, {
            op: args.op ?? 'dump',
            url: args.url,
            name: args.name ?? args.key,
            value: args.value,
            domain: args.domain,
            httpOnly: args.http_only !== false,
            secure: Boolean(args.secure),
            sameSite: args.same_site ?? 'Lax',
          })
        }
        return P.storageAction(session, { area: args.area ?? 'local', op: args.op ?? 'dump', key: args.key, value: args.value })
      },
    },

    /* ------------------------------------------------------------ network */
    edge_network: {
      description:
        '看网络流量（CDP Network 域，从页面会话建立后开始记录，最多留 1000 条）。' +
        'op=log 列请求（可按 url 正则 filter、method、status 过滤；details=true 带请求/响应头与 postData）；' +
        'op=body 取某个响应的正文（给 request_id 或 url 片段）；op=clear 清空记录。' +
        '要抓 XHR/fetch 的出入参，先 op=log 拿 request_id，再 op=body。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['log', 'body', 'clear'], description: '默认 log' },
          filter: { type: 'string', description: 'URL 正则（不区分大小写）' },
          method: { type: 'string', description: 'GET / POST …' },
          status: { type: 'string', description: '如 200、4xx、5xx' },
          since: { type: 'string', description: 'ISO 时间，只要这之后的' },
          limit: { type: 'number', description: '默认 100' },
          details: { type: 'boolean', description: '带上 headers / postData' },
          request_id: { type: 'string', description: 'op=body 用' },
          url: { type: 'string', description: 'op=body 也可用 url 片段定位' },
          max_chars: { type: 'number', description: 'op=body 正文截断，默认 20000' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        switch (args.op ?? 'log') {
          case 'log':
            return P.networkLog(session, {
              since: args.since,
              filter: args.filter,
              method: args.method,
              status: args.status,
              limit: args.limit ?? 100,
              details: Boolean(args.details),
            })
          case 'body':
            return P.networkBody(session, { requestId: args.request_id, url: args.url, max: args.max_chars ?? 20000 })
          case 'clear':
            return P.networkLog(session, { clear: true, limit: 0 })
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    /* ------------------------------------------------------------ mock */
    edge_mock: {
      description:
        '拦截并伪造响应（CDP Fetch 域，调试/验证前端如何应对服务端异常时用）。patterns 是 URL 通配模式（如 "*://api.example.com/v1/user*"）；' +
        '命中就按 status/body/content_type 直接返回，不再打到真实服务端。op=status 看命中次数，op=off 关闭拦截。' +
        'rules 可以一次给多条 {urlPattern, status, body, contentType, maxHits}。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['set', 'status', 'off'], description: '默认 set' },
          patterns: { type: 'array', items: { type: 'string' }, description: 'URL 模式列表' },
          status: { type: 'number', description: '伪造的状态码，默认 200' },
          body: { type: 'string', description: '伪造的响应体' },
          content_type: { type: 'string', description: '默认 application/json' },
          hit_count: { type: 'number', description: '同一条规则最多拦几次，默认 3' },
          rules: { type: 'array', items: { type: 'object' }, description: '多条规则（覆盖 status/body）' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if ((args.op ?? 'set') === 'status') return P.mockStatus(session)
        if (args.op === 'off') return P.setMock(session, { remove: true })
        return P.setMock(session, {
          patterns: args.patterns,
          rules: args.rules ?? [],
          status: args.status ?? 200,
          body: args.body ?? '',
          contentType: args.content_type ?? 'application/json',
          hitCount: args.hit_count ?? 3,
        })
      },
    },

    /* ------------------------------------------------------------ console */
    edge_console: {
      description:
        '读页面控制台输出（console.* / JS 异常 / 浏览器日志）。level 可筛 error / warning / log / info / exception。' +
        '页面报错、接口 4xx 导致的前端异常、被 CSP 拦掉的资源都会出现在这里。',
      inputSchema: {
        type: 'object',
        properties: {
          level: { type: 'string', description: 'error / warning / log / info / exception / all' },
          limit: { type: 'number', description: '默认 100' },
          since: { type: 'string', description: 'ISO 时间' },
          clear: { type: 'boolean', description: '读完清空缓冲' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => P.consoleLog(await S(args), { level: args.level, limit: args.limit ?? 100, since: args.since, clear: Boolean(args.clear) }),
    },

    /* ------------------------------------------------------------ performance */
    edge_perf: {
      description: '页面性能指标：DOM 节点数、布局/样式重算次数、JS 堆占用、JS 事件监听器数量。用来判断内存泄漏或渲染抖动。',
      inputSchema: { type: 'object', properties: { tab_id: { type: 'string' } } },
      handler: async (args) => P.performanceMetrics(await S(args)),
    },

    /* ------------------------------------------------------------ wait */
    edge_wait: {
      description:
        '等页面出现某段文字或某个元素（轮询实现，250ms 一次）。SPA 里「点完等结果」用它：等提示文案出现、等列表项渲染出来。' +
        'text 和 selector 可同时给（都满足才算命中）。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          selector: { type: 'string' },
          timeout_ms: { type: 'number', description: '默认 15000' },
          poll_ms: { type: 'number', description: '默认 250' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => P.waitFor(await S(args), { text: args.text, selector: args.selector, timeoutMs: args.timeout_ms ?? 15_000, pollMs: args.poll_ms ?? 250 }),
    },

    /* ------------------------------------------------------------ listen */
    edge_listen: {
      description:
        '订阅原始 CDP 事件（add / read / remove / list）。event 形如 Network.responseReceived、Page.loadEventFired、Runtime.consoleAPICalled；' +
        '也接受别名 Console.message / Network.request / Page.navigated。match 是正则，用来只看关心的那些。' +
        '适合「跑一段脚本观察页面」：先 add，再操作，再 read。监听器只在当前 MCP 进程内有效。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['add', 'read', 'remove', 'list'], description: '默认 list' },
          event: { type: 'string', description: 'op=add 必填' },
          match: { type: 'string', description: 'JSON 序列化后做正则匹配' },
          limit: { type: 'number', description: '缓冲上限，默认 50' },
          handle: { type: 'string', description: 'op=read/remove 指定' },
          history: { type: 'number', description: 'op=read 返回最近几条，默认 30' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        switch (args.op ?? 'list') {
          case 'add':
            return P.addListener(session, { event: args.event, match: args.match, limit: args.limit ?? 50 })
          case 'read':
            return P.readListener(session, { handle: args.handle, history: args.history ?? 30 })
          case 'remove':
            return P.removeListener(session, { handle: args.handle })
          case 'list':
            return P.listListeners(session)
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    /* ------------------------------------------------------------ dialog */
    edge_dialog: {
      description:
        '处理页面弹出的 JS 对话框（alert / confirm / prompt / beforeunload）：accept=true 确定，false 取消；prompt 可带 prompt_text。' +
        '弹窗常常是页面异步触发的，所以默认会等最多 wait_ms（1500ms）再判断有没有弹窗。',
      inputSchema: {
        type: 'object',
        properties: {
          accept: { type: 'boolean', description: '默认 true' },
          prompt_text: { type: 'string' },
          wait_ms: { type: 'number', description: '等弹窗出现的毫秒数，默认 1500' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => P.handleDialog(await S(args), { accept: args.accept !== false, promptText: args.prompt_text, waitMs: args.wait_ms ?? 1500 }),
    },

    /* ------------------------------------------------------------ raw cdp */
    edge_cdp: {
      description:
        '直接发一条 CDP 命令（兜底/进阶）。scope=browser 走浏览器端点（Target.* 等），scope=page 走当前标签的会话（Page./Runtime./Network./DOM./Emulation. 等）。' +
        '不知道命令名时用 edge_cdp(method="Schema.getDomains") 或者查 Chromium DevTools Protocol 文档。' +
        '常用的几个：Emulation.setDeviceMetricsOverride（模拟手机）、Emulation.setGeolocationOverride、Page.setDownloadBehavior、Network.setUserAgentOverride。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', description: '如 Page.captureScreenshot' },
          params: { type: 'object', description: '命令参数' },
          scope: { type: 'string', enum: ['page', 'browser'], description: '默认 page' },
          timeout_ms: { type: 'number', description: '默认 30000' },
          tab_id: { type: 'string' },
        },
        required: ['method'],
      },
      handler: async (args) => {
        const session = await S(args)
        return P.rawCommand(session, { method: args.method, params: args.params ?? {}, session_scope: args.scope ?? 'page', timeoutMs: args.timeout_ms ?? 30_000 })
      },
    },
  }
}
