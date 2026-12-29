/**
 * 浏览器半边：产物形态与槽注册。
 *
 * 这里不启动浏览器，而是按宿主加载器的真实契约跑一遍：
 * 1. 产物必须是「自注册 classic script」——调用 window.__ModuleLoader__.load；
 * 2. factory(require) 返回 { inject, apply }，React 走 require 而不是打包进来；
 * 3. apply 必须往 plugins.bundle.config 与 settings.section 各注册一张卡片；
 * 4. 卡片本身能渲染（用最小 React 替身跑一次函数组件，不真的挂载 DOM）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundlePath = join(here, '..', 'client', 'bundle.js')
const source = readFileSync(bundlePath, 'utf8')

/** 最小 React 替身：足够让 h(...) 建树、useState 给出初值。
 *  freezeStyles 复刻 react-dom dev 构建的行为：它会把收到的每个 style 对象冻结
 *  （见 setInitialDOMProperties），所以共享样式常量一旦被原地修改，第二次渲染就会抛错。 */
function fakeReact({ freezeStyles = false } = {}) {
  return {
    createElement(type, props, ...children) {
      if (freezeStyles && props && props.style) Object.freeze(props.style)
      return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() { /* 不执行副作用：用例不该发真实请求 */ }
  }
}

/** 用假的 window/require 加载产物，返回 factory 的结果 */
async function loadBundle(makeReact = fakeReact) {
  const captured = []
  const previous = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: options => captured.push(options) } }
  try {
    await import(`${pathToFileURL(bundlePath).href}?t=${Math.random()}`)
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
  assert.equal(captured.length, 1, '产物应当正好注册一次')
  const { id, factory } = captured[0]
  const React = makeReact()
  const requested = []
  const moduleExports = factory(spec => {
    requested.push(spec)
    if (spec === 'react') return React
    throw new Error(`未声明的模块请求：${spec}`)
  })
  return { id, moduleExports, requested }
}

function fakeClientCtx({ commandUi, sessions } = {}) {
  const injected = []
  const registered = []
  const disposers = []
  const scopes = []
  return {
    injected,
    registered,
    disposers,
    scopes,
    ctx: {
      // 客户端 cordis 同样有 ctx.inject(deps, cb)：这里只记录依赖并按需注入假服务
      inject(deps, contribute) {
        const scope = {
          commandUi,
          sessions,
          effect(fn) {
            const dispose = fn()
            disposers.push(dispose)
            return dispose
          }
        }
        scopes.push(deps)
        return contribute(scope)
      },
      effect(fn) {
        const dispose = fn()
        disposers.push(dispose)
        return dispose
      },
      slots: {
        inject(name, contribute) {
          injected.push(name)
          const dispose = contribute()
          return () => { dispose?.() }
        },
        register(options, component) {
          registered.push({ options, component })
          return () => {}
        }
      }
    }
  }
}

test('产物是自注册 classic script，用的是宿主模块表', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(source, /id: '@alfredhuang211\/dsh-ssh-hosts'/)
  // 没有 ESM 语法：它是 classic script，不是 ESM 产物
  assert.doesNotMatch(source, /^\s*import\s/m)
  assert.doesNotMatch(source, /^\s*export\s/m)
  // React 不打包进来，由 factory 注入的 require 提供
  assert.match(source, /require\('react'\)/)
})

test('factory 返回宿主需要的插件对象', async () => {
  const { id, moduleExports, requested } = await loadBundle()
  assert.equal(id, '@alfredhuang211/dsh-ssh-hosts')
  assert.deepEqual(requested, ['react'])
  assert.deepEqual(moduleExports.inject, ['slots'])
  assert.equal(moduleExports.name, 'ssh-hosts')
  assert.equal(typeof moduleExports.apply, 'function')
})

test('apply 在两处注册卡片：插件页配置 + 设置分区', async () => {
  const { moduleExports } = await loadBundle()
  const client = fakeClientCtx()
  moduleExports.apply(client.ctx)

  assert.deepEqual(client.injected, ['plugins.bundle.config', 'settings.section'])
  const bySlot = new Map(client.registered.map(entry => [entry.options.name, entry.options]))
  assert.equal(bySlot.get('plugins.bundle.config').key, '@alfredhuang211/dsh-ssh-hosts')
  assert.equal(bySlot.get('settings.section').id, 'ssh-hosts')
  assert.equal(bySlot.get('settings.section').order, 55)
  assert.equal(bySlot.get('settings.section').label(), 'SSH 主机')
  assert.equal(typeof bySlot.get('settings.section').inject, 'function')
  assert.deepEqual(bySlot.get('settings.section').inject(), {})
  // 每个注册都带 effect 释放器，宿主卸载时能回收
  assert.equal(client.disposers.length, 2)
})

test('卡片能渲染出加载态；渲染本身不发请求', async () => {
  const { moduleExports } = await loadBundle()
  const client = fakeClientCtx()
  moduleExports.apply(client.ctx)

  const bundleSlot = client.registered.find(entry => entry.options.name === 'plugins.bundle.config')
  const page = bundleSlot.component({ view: 'page' })
  assert.equal(typeof page, 'object')
  assert.equal(page.type.name, 'Card')

  // 卡片渲染时不动 fetch、不抛异常
  const previousFetch = globalThis.fetch
  let fetched = 0
  globalThis.fetch = () => { fetched += 1; return Promise.resolve({ ok: true, json: async () => ({ ok: true, value: {} }) }) }
  try {
    const tree = bundleSlot.component({ view: 'page' })
    assert.equal(fetched, 0, '渲染本身不该发请求（副作用留给 useEffect）')
    assert.equal(tree.type.name, 'Card')
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

/** 从渲染树里收集所有元素类型与文本，便于断言「渲染出了什么」 */
function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) { node.forEach(child => walk(child, visit)); return }
  if (typeof node === 'object' && node.type !== undefined) {
    visit(node)
    // 函数组件就地「浅渲染」一次，这样 Field/Select/HostBlock 产出的
    // 真实 DOM 节点也能被断言看到（这些组件都没有副作用）。
    if (typeof node.type === 'function') walk(node.type(node.props), visit)
    else walk(node.props?.children, visit)
    return
  }
  visit({ type: '#text', props: { children: String(node) } })
}

function textOf(tree) {
  const parts = []
  walk(tree, node => {
    if (node.type === '#text') parts.push(String(node.props.children))
    if (typeof node.type === 'function') parts.push(node.type.name || '')
    // Field/Select 的标题与提示是 props，不在 children 里
    for (const key of ['label', 'placeholder', 'hint']) {
      if (typeof node.props?.[key] === 'string') parts.push(node.props[key])
    }
  })
  return parts.join(' ')
}

function typesOf(tree) {
  const types = []
  walk(tree, node => { if (typeof node.type === 'string') types.push(node.type) })
  return types
}

async function internals() {
  const { moduleExports } = await loadBundle()
  return moduleExports.__test
}

const PASSWORD_HOST = {
  name: 'pw-01',
  host: '10.0.0.21',
  port: 22,
  user: 'root',
  identityFile: '',
  passwordRef: 'DSH_SSH_HOSTS_PASSWORD_PW_01',
  passwordConfigured: true,
  passwordSource: 'file',
  passwordWritable: true,
  tags: ['prod'],
  description: '生产库',
  defaultWorkdir: '/srv',
  readOnly: false,
  inUse: true
}

test('窄列布局：没有宽表格、没有固定两列，处处可换行可断行', () => {
  // 设置侧栏很窄，横向滚动是 bug：产物里不该再有表格与固定列宽
  assert.doesNotMatch(source, /h\('table'/)
  assert.doesNotMatch(source, /h\('td'/)
  assert.doesNotMatch(source, /gridTemplateColumns: '1fr 1fr'/)
  for (const rule of [
    "flexWrap: 'wrap'",
    "minWidth: 0",
    "boxSizing: 'border-box'",
    "overflowWrap: 'anywhere'",
    "wordBreak: 'break-word'",
    "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
    "wordBreak: 'break-all'"
  ]) {
    assert.ok(source.includes(rule), `缺少窄列布局规则：${rule}`)
  }
})

test('主机块：纵向堆叠、给出认证方式与密码状态，且不含任何秘密', async () => {
  const { HostBlock } = await internals()
  const tree = HostBlock({ host: PASSWORD_HOST, isDefault: true, busy: false })
  const types = typesOf(tree)
  assert.equal(types.includes('table'), false)
  const text = textOf(tree)
  assert.match(text, /pw-01/)
  assert.match(text, /默认/)
  assert.match(text, /密码/)
  assert.match(text, /已保存（file）/)
  assert.match(text, /编辑/)
  assert.match(text, /测试连接/)
  // 已经是默认主机：按钮变成禁用态的「已是默认」，不再让人点了个没反应的按钮
  assert.match(text, /已是默认/)
  assert.match(text, /删除/)
  // 凭据名与密码值都不出现在渲染结果里
  assert.equal(text.includes('DSH_SSH_HOSTS_PASSWORD_PW_01'), false)
  assert.equal(text.includes('hunter2'), false)
})

test('编辑器：登录方式可选、密码是 write-only 输入框、可清除已存密码', async () => {
  const { HostEditor, draftOf } = await internals()
  const draft = draftOf(PASSWORD_HOST)
  assert.equal(draft.auth, 'password')
  assert.equal(draft.password, '', '打开编辑器时密码框必须是空的（不回显）')
  const tree = HostEditor({
    draft: draft,
    previousName: 'pw-01',
    busy: false,
    passwordSupported: true,
    existing: PASSWORD_HOST,
    setDraft: () => {}
  })
  const text = textOf(tree)
  assert.match(text, /登录方式/)
  assert.match(text, /清除已存密码/)
  assert.match(text, /已存密码/)
  assert.match(text, /已保存（file）/)
  assert.match(text, /显示密码/)
  assert.match(text, /Enter 保存，Esc 取消/)
  const inputs = []
  const selects = []
  walk(tree, node => {
    if (node.type === 'input') inputs.push(node.props)
    if (node.type === 'select') selects.push(node.props)
  })
  const passwordInput = inputs.find(props => props.type === 'password')
  assert.ok(passwordInput, '必须有 type=password 的输入框')
  assert.equal(passwordInput.value, '')
  assert.equal(passwordInput.autoComplete, 'new-password')
  const options = selects[0].children.map(option => option.props.value)
  assert.deepEqual(options, ['key', 'password', 'key+password', 'agent'])
})

test('draftOf/payloadOf：换登录方式时不留下另一种方式的残留', async () => {
  const { draftOf, payloadOf, emptyDraft } = await internals()

  // 密码主机 → 改成纯密钥：identityFile 进，passwordRef 出
  const toKey = payloadOf({ ...draftOf(PASSWORD_HOST), auth: 'key', identityFile: '/keys/id_ed25519' })
  assert.equal(toKey.identityFile, '/keys/id_ed25519')
  assert.equal('passwordRef' in toKey, false)

  // 密钥主机 → 改成纯密码：passwordRef 进，identityFile 出
  const keyHost = { ...PASSWORD_HOST, identityFile: '/keys/id_ed25519', passwordRef: '' }
  const toPassword = payloadOf({ ...draftOf(keyHost), auth: 'password', passwordRef: 'DSH_SSH_HOSTS_PASSWORD_PW_01' })
  assert.equal('identityFile' in toPassword, false)
  assert.equal(toPassword.passwordRef, 'DSH_SSH_HOSTS_PASSWORD_PW_01')

  // 密钥 + 密码：两个都在
  const both = payloadOf({ ...draftOf(keyHost), auth: 'key+password', passwordRef: 'REF' })
  assert.equal(both.identityFile, '/keys/id_ed25519')
  assert.equal(both.passwordRef, 'REF')

  // 新增主机的空草稿不会写出任何空字段
  const blank = payloadOf({ ...emptyDraft(), name: 'a', host: 'h' })
  assert.deepEqual(blank, { name: 'a', host: 'h' })
})

test('「怎么用」块：直接给出引用方式', async () => {
  const { UsageHint } = await internals()
  const text = textOf(UsageHint({ name: 'pw-01', hasDefault: true }))
  assert.match(text, /怎么用/)
  assert.match(text, /ssh_run\(\{ command: "uname -a" \}\)/)
  assert.match(text, /ssh_use/)
  assert.match(text, /pw-01/)
  assert.match(text, /省略 host/)
})

/** 带状态的 React 替身：够跑「首屏 → 跑 effect → 二次渲染」这条真实路径 */
function statefulReact({ freezeStyles = false } = {}) {
  const slots = []
  let cursor = 0
  const effects = []
  return {
    __render(component, props) {
      cursor = 0
      return component(props)
    },
    __runEffects() { effects.splice(0).forEach(fn => fn()) },
    createElement(type, props, ...children) {
      if (freezeStyles && props && props.style) Object.freeze(props.style)
      return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => {
        slots[index] = typeof value === 'function' ? value(slots[index]) : value
      }]
    },
    useEffect(fn) { effects.push(fn) }
  }
}

test('整张卡片：加载完成后渲染主机块与「怎么用」，全程不出现密码值', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const client = fakeClientCtx()
  moduleExports.apply(client.ctx)
  // 直接渲染卡片本体：槽位包装组件只是 h(Card)，不跑 hooks
  const Card = moduleExports.__test.Card

  const view = {
    file: '/home/u/.dsh/ssh-hosts.yaml',
    writable: true,
    source: 'file',
    reason: '',
    defaultHost: 'pw-01',
    configuredDefaultHost: '',
    loadedAt: '2026-01-01T00:00:00.000Z',
    error: null,
    fileInfo: { exists: true, mode: '0600', bytes: 100, mtime: '2026-01-01T00:00:00.000Z' },
    passwordSupported: true,
    hosts: [PASSWORD_HOST]
  }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: view }) })
  try {
    React.__render(Card, {})   // 首屏：loading
    React.__runEffects()       // 触发 load()
    await new Promise(resolve => setTimeout(resolve, 0))
    const tree = React.__render(Card, {})
    const text = textOf(tree)
    assert.match(text, /pw-01/)
    assert.match(text, /已保存（file）/)
    assert.match(text, /默认主机：pw-01/)
    assert.match(text, /怎么用/)
    assert.match(text, /ssh_run/)
    assert.match(text, /新增主机/)
    assert.match(text, /重新读取/)
    // 渲染结果里没有表格（窄列不该横向滚动），也没有任何秘密
    assert.equal(typesOf(tree).includes('table'), false)
    assert.equal(text.includes('hunter2'), false)
    assert.equal(text.includes('DSH_SSH_HOSTS_PASSWORD_PW_01'), false)
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

test('宿主没有这些槽位时 apply 也不报错（纯 CLI/旧版本宿主）', async () => {
  const { moduleExports } = await loadBundle()
  const ctx = {
    effect(fn) { return fn() },
    slots: {
      inject() { /* 声明永远不出现：宿主不会调用注册 */ },
      register() { throw new Error('不应被调用') }
    }
  }
  assert.doesNotThrow(() => moduleExports.apply(ctx))
})

test('会话窗口「+」菜单：给 /ssh 挂主机选择弹窗（commandUi.decorate）', async () => {
  const { moduleExports } = await loadBundle()
  const decorated = []
  const commandUi = {
    decorate(decoration) { decorated.push(decoration); return () => {} },
    register() { throw new Error('本插件用的是 decorate（/ssh 是 host 命令），不是 register') }
  }
  const client = fakeClientCtx({ commandUi, sessions: { binding: () => undefined } })
  moduleExports.apply(client.ctx)

  assert.deepEqual(client.scopes, [['commandUi', 'sessions']])
  assert.equal(decorated.length, 1)
  const decoration = decorated[0]
  assert.equal(decoration.name, 'ssh')
  assert.equal(decoration.available({ sessionId: 's' }), true)

  // 子代理会话不给这一行（点了也执行不了）
  const subagentDecorated = []
  const subagentClient = fakeClientCtx({
    commandUi: { decorate: value => { subagentDecorated.push(value); return () => {} }, register: () => { throw new Error('unused') } },
    sessions: { binding: () => undefined, subagentAddress: id => (id === 'sub-1' ? { kind: 'subagent' } : undefined) }
  })
  const subagentExports = await loadBundle()
  subagentExports.moduleExports.apply(subagentClient.ctx)
  assert.equal(subagentDecorated.length, 1)
  assert.equal(subagentDecorated[0].available({ sessionId: 'sub-1' }), false)
  assert.equal(subagentDecorated[0].available({ sessionId: 'main' }), true)
  assert.equal(decoration.ui.kind, 'popupSelect')
  assert.equal(typeof decoration.ui.options, 'function')
  assert.equal(typeof decoration.ui.onSelect, 'function')
  // inject 仍然只有 slots：没有 commandUi 的宿主也必须能加载卡片
  assert.deepEqual(moduleExports.inject, ['slots'])
})

test('没有 commandUi 的宿主：apply 照常，不注册选择器也不报错', async () => {
  const { moduleExports } = await loadBundle()
  const client = fakeClientCtx()   // 没有 commandUi / sessions
  assert.doesNotThrow(() => moduleExports.apply(client.ctx))
  assert.equal(client.registered.length, 2, '两处卡片照旧注册')
})

test('选择弹窗的选项：带上会话默认主机标记与认证方式；空清单给出可照做的错误', async () => {
  const { hostOptions } = await internals()
  const view = {
    file: '/f', writable: true, defaultHost: 'db-01', sessionDefaultHost: 'pw-01',
    hosts: [PASSWORD_HOST, { ...PASSWORD_HOST, name: 'db-01', host: '10.0.0.12', user: 'ro', port: 2222, tags: ['db'], auth: 'key', passwordConfigured: false }]
  }
  const seen = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async url => {
    seen.push(String(url))
    return { ok: true, json: async () => ({ ok: true, value: view }) }
  }
  try {
    const rows = await hostOptions({ sessionId: 'sess-1' })
    assert.equal(seen[0], '/ssh-hosts/hosts?sessionId=sess-1')
    assert.deepEqual(rows.map(row => row.id), ['pw-01', 'db-01'])
    // 本会话在用哪台：标记来自 sessionDefaultHost（不是全局默认）
    assert.equal(rows[0].active, true)
    assert.match(rows[0].detail, /root@10\.0\.0\.21/)
    assert.match(rows[0].detail, /prod/)
    assert.match(rows[0].detail, /密码/)
    assert.match(rows[0].detail, /本会话在用/)
    assert.equal(rows[1].active, false)
    assert.match(rows[1].detail, /:2222/)

    // 没有 sessionId 时不带 query
    await hostOptions({})
    assert.equal(seen[1], '/ssh-hosts/hosts')

    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: { ...view, hosts: [] } }) })
    await assert.rejects(() => hostOptions({ sessionId: 's' }), /设置 → SSH 主机/)
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

test('选中主机 = 提交 /ssh <名字>；会话未就绪或命令缺失时报错', async () => {
  const { pickHost } = await internals()
  const lines = []
  const sessions = {
    binding(sessionId) {
      return {
        session: {
          command(line) { lines.push([sessionId, line]); return Promise.resolve({ ok: true, value: { matched: true } }) }
        }
      }
    }
  }
  await pickHost(sessions, { id: 'web-01' }, { sessionId: 'sess-1' })
  assert.deepEqual(lines, [['sess-1', '/ssh web-01']])

  await assert.rejects(() => pickHost({ binding: () => undefined }, { id: 'web-01' }, { sessionId: 's' }), /还没就绪/)

  const notMatched = { binding: () => ({ session: { command: () => Promise.resolve({ ok: true, value: { matched: false } }) } }) }
  await assert.rejects(() => pickHost(notMatched, { id: 'web-01' }, { sessionId: 's' }), /重启桌面应用/)

  const failed = { binding: () => ({ session: { command: () => Promise.resolve({ ok: false, error: { code: 'internal', message: 'boom' } }) } }) }
  await assert.rejects(() => pickHost(failed, { id: 'web-01' }, { sessionId: 's' }), /internal: boom/)
})

test('校验：必填 / 名称字符集 / 端口范围 / 重名 / 密码缺失，都给可照做的文案', async () => {
  const { validateDraft, emptyDraft } = await internals()
  const base = { ...emptyDraft(), name: 'web-01', host: '10.0.0.11' }
  assert.deepEqual(validateDraft(base, {}), {})

  assert.match(validateDraft({ ...base, name: '' }, {}).name, /必填/)
  assert.match(validateDraft({ ...base, name: '-bad' }, {}).name, /字母或数字开头/)
  assert.match(validateDraft({ ...base, name: 'a'.repeat(65) }, {}).name, /64 字符/)
  assert.match(validateDraft({ ...base, host: '' }, {}).host, /必填/)
  assert.match(validateDraft({ ...base, host: 'http://x' }, {}).host, /域名/)

  for (const port of ['0', '70000', '22a', '-1']) {
    assert.match(validateDraft({ ...base, port }, {}).port, /1-65535/, `端口 ${port} 应被拦下`)
  }
  assert.deepEqual(validateDraft({ ...base, port: '2222' }, {}), {})
  assert.match(validateDraft({ ...base, user: 'a b' }, {}).user, /用户名/)

  // 重名 = 会覆盖别人的主机：新增时拦下，编辑它自己时放行
  assert.match(validateDraft(base, { existingNames: ['web-01'] }).name, /已有同名主机/)
  assert.deepEqual(validateDraft(base, { existingNames: ['web-01'], previousName: 'web-01' }), {})

  // 私钥路径与远端目录：相对路径是最常见的坑
  const keyDraft = { ...base, auth: 'key', identityFile: 'keys/id_ed25519' }
  assert.match(validateDraft(keyDraft, {}).identityFile, /绝对路径或 ~/)
  assert.deepEqual(validateDraft({ ...keyDraft, identityFile: '~/.ssh/id_ed25519' }, {}), {})
  assert.match(validateDraft({ ...base, defaultWorkdir: 'srv/app' }, {}).defaultWorkdir, /绝对路径/)
  assert.match(validateDraft({ ...base, proxyJump: 'bast ion' }, {}).proxyJump, /user@host:port/)

  // 密码登录必须至少填一次；已存过的可以留空；没有凭据服务时提前说清楚
  const pwDraft = { ...base, auth: 'password' }
  assert.match(validateDraft(pwDraft, {}).password, /至少要填一次/)
  assert.deepEqual(validateDraft({ ...pwDraft, password: 'x' }, {}), {})
  assert.deepEqual(validateDraft({ ...pwDraft, passwordRef: 'REF' }, { passwordConfigured: true }), {})
  assert.match(validateDraft({ ...pwDraft, password: 'x' }, { passwordSupported: false }).password, /没有凭据服务/)
})

test('过滤：名称/地址/标签/备注/认证方式任一命中，大小写不敏感', async () => {
  const { filterHosts } = await internals()
  const keyHost = { ...PASSWORD_HOST, name: 'db-01', host: '10.0.0.12', user: 'ro', tags: ['db'], description: '只读从库', passwordRef: '', passwordConfigured: false, identityFile: '/k/id' }
  const hosts = [PASSWORD_HOST, keyHost]
  assert.equal(filterHosts(hosts, '').length, 2, '空查询原样返回')
  assert.deepEqual(filterHosts(hosts, 'db-01').map(host => host.name), ['db-01'])
  assert.deepEqual(filterHosts(hosts, '10.0.0.21').map(host => host.name), ['pw-01'])
  assert.deepEqual(filterHosts(hosts, '只读从库').map(host => host.name), ['db-01'])
  assert.deepEqual(filterHosts(hosts, '密钥').map(host => host.name), ['db-01'], '认证方式也能搜')
  assert.deepEqual(filterHosts(hosts, 'PROD').map(host => host.name), ['pw-01'])
  assert.equal(filterHosts(hosts, '不存在的主机').length, 0)
})

test('忙碌文案说人话（不是内部动作名）', async () => {
  const { busyText } = await internals()
  assert.equal(busyText(null), '')
  assert.equal(busyText({ kind: 'save' }), '正在保存…')
  assert.equal(busyText({ kind: 'test', name: 'web-01' }), '正在测试 web-01 的连接…')
  assert.equal(busyText({ kind: 'remove', name: 'web-01' }), '正在删除 web-01…')
  assert.equal(busyText({ kind: 'default', name: 'web-01' }), '正在把 web-01设为默认…')
  assert.match(busyText({ kind: 'reload' }), /重新读取/)
})

test('主机块：删除要先确认，且说清会连带清掉什么', async () => {
  const { HostBlock } = await internals()
  const plain = textOf(HostBlock({ host: { ...PASSWORD_HOST, passwordRef: '' }, isDefault: false, busy: false }))
  assert.match(plain, /设为默认/)

  const confirming = textOf(HostBlock({ host: PASSWORD_HOST, isDefault: false, busy: false, confirming: true }))
  assert.match(confirming, /确认删除/)
  assert.match(confirming, /取消/)
  assert.match(confirming, /已存密码也一并清除/)
  assert.equal(confirming.includes('编辑'), false, '确认态不再给「编辑」，避免误触')
})

test('主机块：连通性结果就地显示；加载失败的条目给出原因', async () => {
  const { HostBlock } = await internals()
  const ok = textOf(HostBlock({ host: PASSWORD_HOST, isDefault: false, busy: false, test: { status: 'ok', text: '连接正常（12 ms）' } }))
  assert.match(ok, /连接正常（12 ms）/)
  const fail = textOf(HostBlock({ host: PASSWORD_HOST, isDefault: false, busy: false, test: { status: 'fail', text: '连接失败（exit 255）：Permission denied' } }))
  assert.match(fail, /连接失败（exit 255）/)
  const broken = textOf(HostBlock({ host: { ...PASSWORD_HOST, inUse: false }, isDefault: false, busy: false }))
  assert.match(broken, /未生效/)
  assert.match(broken, /重新读取/, '未生效的条目要告诉人怎么修')
})

test('编辑器：错误就地显示在字段上；Enter 保存 / Esc 取消', async () => {
  const { HostEditor, draftOf } = await internals()
  let saved = 0
  let cancelled = 0
  const tree = HostEditor({
    draft: draftOf(PASSWORD_HOST), previousName: 'pw-01', busy: false, passwordSupported: true,
    existing: PASSWORD_HOST, errors: { port: '端口是 1-65535 的整数' },
    formError: '还有 1 处需要改一下（红框处）。',
    setDraft: () => {}, onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 }
  })
  const text = textOf(tree)
  assert.match(text, /端口是 1-65535 的整数/)
  assert.match(text, /还有 1 处需要改一下/)

  const alerts = []
  walk(tree, node => { if (node.props?.role === 'alert') alerts.push(node) })
  assert.ok(alerts.length >= 2, '错误要用 role=alert 暴露给读屏')

  let container = null
  walk(tree, node => {
    if (container === null && node.type === 'div' && typeof node.props?.onKeyDown === 'function') container = node
  })
  assert.ok(container, '表单容器要处理键盘')
  const press = tagName => ({ key: tagName === 'Escape' ? 'Escape' : 'Enter', target: { tagName }, preventDefault() {} })
  container.props.onKeyDown(press('INPUT'))
  assert.equal(saved, 1, 'Enter 应触发保存')
  container.props.onKeyDown(press('Escape'))
  assert.equal(cancelled, 1, 'Esc 应触发取消')
  container.props.onKeyDown(press('SELECT'))
  assert.equal(saved, 1, '焦点在下拉框上时 Enter 不该提交表单')
  container.props.onKeyDown({ ...press('INPUT'), isComposing: true })
  container.props.onKeyDown({ ...press('INPUT'), keyCode: 229 })
  assert.equal(saved, 1, '输入法用 Enter 上屏时不能误保存')
})

test('编辑器：保存中锁定字段并忽略 Enter / Esc，禁用按钮外观明确', async () => {
  const { HostEditor, draftOf } = await internals()
  let saved = 0
  let cancelled = 0
  const tree = HostEditor({
    draft: draftOf(PASSWORD_HOST), previousName: 'pw-01', busy: true, passwordSupported: true,
    existing: PASSWORD_HOST, setDraft: () => {}, onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 }
  })
  const fieldset = rawNodes(tree, node => node.type === 'fieldset')[0]
  assert.equal(fieldset.props.disabled, true, '保存中应原生禁用所有字段控件')
  const save = buttonNamed(tree, '保存中…')
  const cancel = buttonNamed(tree, '取消')
  for (const button of [save, cancel]) {
    assert.equal(button.props.disabled, true)
    assert.equal(button.props.style.opacity, 0.55)
    assert.equal(button.props.style.cursor, 'not-allowed')
  }
  const container = rawNodes(tree, node => node.type === 'div' && typeof node.props?.onKeyDown === 'function')[0]
  const press = key => ({ key, target: { tagName: 'INPUT' }, preventDefault() {} })
  container.props.onKeyDown(press('Enter'))
  container.props.onKeyDown(press('Escape'))
  assert.equal(saved, 0, '保存中不能再触发一次保存')
  assert.equal(cancelled, 0, '保存中 Esc 不能假装已取消')
})

test('整张卡片：没有主机时给出可照做的空状态', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const view = {
    file: '/home/u/.dsh/ssh-hosts.yaml', writable: true, source: 'file', reason: '',
    defaultHost: '', configuredDefaultHost: '', error: null,
    fileInfo: { exists: false }, passwordSupported: true, hosts: []
  }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: view }) })
  try {
    React.__render(Card, {})
    React.__runEffects()
    await new Promise(resolve => setTimeout(resolve, 0))
    const text = textOf(React.__render(Card, {}))
    assert.match(text, /还没有主机/)
    assert.match(text, /新增主机/)
    assert.match(text, /重新读取/)
    assert.equal(text.includes('怎么用'), false, '没有主机时不显示「怎么用」')
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

test('整张卡片：多台主机时出现过滤框与台数（style 被冻结也照样重渲染）', async () => {
  // 用 dev 构建那样的冻结行为跑：共享样式若被原地改，第二次渲染会抛 TypeError。
  const React = statefulReact({ freezeStyles: true })
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const view = {
    file: '/home/u/.dsh/ssh-hosts.yaml', writable: true, source: 'file', reason: '',
    defaultHost: '', configuredDefaultHost: '', error: null,
    fileInfo: { exists: true, mode: '0600' }, passwordSupported: true,
    hosts: [PASSWORD_HOST, { ...PASSWORD_HOST, name: 'db-01', host: '10.0.0.12', passwordRef: '', passwordConfigured: false }]
  }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: view }) })
  try {
    React.__render(Card, {})
    React.__runEffects()
    await new Promise(resolve => setTimeout(resolve, 0))
    React.__render(Card, {})
    const tree = React.__render(Card, {})
    const text = textOf(tree)
    assert.match(text, /共 2 台/)
    const searches = []
    walk(tree, node => { if (node.type === 'input' && node.props.type === 'search') searches.push(node.props) })
    assert.equal(searches.length, 1, '主机多于一台时给一个过滤框')
    assert.match(searches[0]['aria-label'], /过滤/)
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

function nodesWithProp(tree, key, value) {
  const found = []
  walk(tree, node => {
    if (node.props && Object.prototype.hasOwnProperty.call(node.props, key)
      && (value === undefined || node.props[key] === value)) found.push(node)
  })
  return found
}

function rawNodes(tree, predicate) {
  const found = []
  function visit(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (typeof node !== 'object') return
    if (predicate(node)) found.push(node)
    if (node.props) visit(node.props.children)
  }
  visit(tree)
  return found
}

function buttonsOf(tree) {
  const buttons = []
  walk(tree, node => {
    if (node.type === 'button') buttons.push({ node, text: String(node.props.children).trim() })
  })
  return buttons
}

function buttonNamed(tree, label) {
  const button = buttonsOf(tree).find(item => item.text === label)
  assert.ok(button, `找不到按钮「${label}」`)
  return button.node
}

function fieldNamed(tree, label) {
  const field = nodesWithProp(tree, 'label', label)
    .find(node => typeof node.type === 'function' && node.type.name === 'Field')
  assert.ok(field, `找不到字段「${label}」`)
  return field
}

function fieldLabels(scope) {
  const labels = []
  walk(scope, node => {
    if (typeof node.type === 'function' && ['Field', 'Select', 'Check'].includes(node.type.name)) {
      labels.push(node.props.label)
    }
  })
  return labels
}

function rawHostList(tree) {
  return rawNodes(tree, node => Array.isArray(node.props?.children)
    && node.props.children.some(child => typeof child?.type === 'function'
      && ['HostBlock', 'HostEditor'].includes(child.type.name)))[0]
}

function rawChildren(node) {
  const children = node.props?.children
  if (children === undefined) return []
  return Array.isArray(children) ? children : [children]
}

function viewOf(hosts) {
  return {
    file: '/home/u/.dsh/ssh-hosts.yaml', writable: true, source: 'file', reason: '',
    defaultHost: '', configuredDefaultHost: '', error: null,
    fileInfo: { exists: true, mode: '0600' }, passwordSupported: true,
    hosts: hosts.map(host => ({ ...host }))
  }
}

function cardFetch(initial, onPost) {
  let current = initial
  const calls = []
  const previous = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ url: String(url), method, body })
    if (method === 'POST' && String(url) === '/ssh-hosts/hosts') {
      const before = body.previousName
        ? current.hosts.find(host => host.name === body.previousName)
        : undefined
      const nextHost = { ...before, ...body.host }
      const hosts = before
        ? current.hosts.map(host => host.name === body.previousName ? nextHost : host)
        : [...current.hosts, nextHost]
      current = viewOf(hosts)
      if (onPost) onPost(body)
      return {
        ok: true,
        json: async () => ({
          ok: true,
          value: { action: before ? 'updated' : 'added', name: nextHost.name, total: hosts.length }
        })
      }
    }
    return { ok: true, json: async () => ({ ok: true, value: current }) }
  }
  return {
    calls,
    restore() {
      if (previous === undefined) delete globalThis.fetch
      else globalThis.fetch = previous
    }
  }
}

async function settleUi() {
  await new Promise(resolve => setTimeout(resolve, 0))
}

const KEY_HOST = {
  ...PASSWORD_HOST,
  name: 'key-01',
  host: '10.0.0.12',
  user: 'deploy',
  port: 2222,
  identityFile: '/keys/id_ed25519',
  passwordRef: '',
  passwordConfigured: false,
  passwordSource: undefined,
  tags: ['web'],
  description: 'Web 前端',
  defaultWorkdir: '/srv/web'
}
const DB_HOST = {
  ...KEY_HOST,
  name: 'db-01',
  host: '10.0.0.13',
  user: 'ro',
  tags: ['db'],
  description: '只读从库',
  defaultWorkdir: '/srv/db'
}

test('编辑器：标题明确、按三组展示、优先字段在前、认证字段随方式变化、操作在末尾', async () => {
  const { HostEditor, draftOf, emptyDraft, sameDraft } = await internals()
  function draw(draft, host, extra = {}) {
    return HostEditor({
      draft, previousName: host ? host.name : '', existing: host || {},
      busy: false, passwordSupported: true, setDraft: () => {}, onSave: () => {}, onCancel: () => {},
      ...extra
    })
  }

  const keyTree = draw(draftOf(KEY_HOST), KEY_HOST)
  assert.match(textOf(keyTree), /编辑主机 · key-01/)
  assert.equal(textOf(draw(emptyDraft(), null)).includes('新增主机'), true)

  const groups = rawNodes(keyTree, node => node.type === 'section')
  assert.deepEqual(groups.map(group => group.props['aria-label']), ['连接信息', '登录认证', '其他设置'])
  assert.deepEqual(fieldLabels(groups[0]), [
    '名称（agent 用这个名字引用）', '地址 / IP', '登录用户', '端口（默认 22）'
  ])
  assert.deepEqual(fieldLabels(groups[1]), ['登录方式', '私钥路径（可写 ~，权限必须 0600）'])
  assert.deepEqual(fieldLabels(groups[2]), [
    '跳板机（本清单里的名称，或 user@host:port）', '默认远端目录（绝对路径）', '标签（逗号分隔）', '备注',
    '只读主机（拒绝写文件；这是给模型的护栏，不是沙箱）'
  ])

  // 密码模式不显示私钥；密钥+密码同时显示私钥与密码；ssh-agent 只保留登录方式。
  const pwTree = draw(draftOf(PASSWORD_HOST), PASSWORD_HOST)
  const pwAuth = rawNodes(pwTree, node => node.type === 'section')[1]
  assert.deepEqual(fieldLabels(pwAuth), ['登录方式', '密码'])
  const bothDraft = { ...draftOf(KEY_HOST), auth: 'key+password', passwordRef: 'REF', password: 'x' }
  const bothAuth = rawNodes(draw(bothDraft, KEY_HOST), node => node.type === 'section')[1]
  assert.deepEqual(fieldLabels(bothAuth), ['登录方式', '私钥路径（可写 ~，权限必须 0600）', '密码'])
  const agentDraft = { ...draftOf(KEY_HOST), auth: 'agent' }
  const agentAuth = rawNodes(draw(agentDraft, KEY_HOST), node => node.type === 'section')[1]
  assert.deepEqual(fieldLabels(agentAuth), ['登录方式'])

  // 从已存密码切走时明示会清除密码；仍保留密码的登录方式不误报。
  const switchedToKey = draw({ ...draftOf(PASSWORD_HOST), auth: 'key', identityFile: '/keys/id_ed25519' }, PASSWORD_HOST)
  assert.match(textOf(switchedToKey), /保存后将清除这台主机的已存密码/)
  assert.equal(textOf(pwTree).includes('保存后将清除'), false)
  const keepBoth = draw({ ...draftOf(PASSWORD_HOST), auth: 'key+password', identityFile: '/keys/id_ed25519' }, PASSWORD_HOST)
  assert.equal(textOf(keepBoth).includes('保存后将清除'), false)
  const clearedExplicitly = draw({
    ...draftOf(PASSWORD_HOST), auth: 'key', identityFile: '/keys/id_ed25519', passwordRef: ''
  }, PASSWORD_HOST)
  assert.equal(textOf(clearedExplicitly).includes('保存后将清除'), false, '已明确确认清除后不重复警告')

  // 错误仍紧贴字段，保存/取消是表单末尾的唯一操作行。
  const errorTree = draw(draftOf(KEY_HOST), KEY_HOST, { errors: { port: '端口是 1-65535 的整数' } })
  assert.equal(fieldNamed(errorTree, '端口（默认 22）').props.error, '端口是 1-65535 的整数')
  const portLabel = nodesWithProp(errorTree, 'label', '端口（默认 22）')
    .find(node => typeof node.type === 'function' && node.type.name === 'Field')
  assert.ok(portLabel)
  const alertTexts = nodesWithProp(errorTree, 'role', 'alert').map(textOf)
  assert.equal(alertTexts.some(text => text.includes('端口是 1-65535 的整数')), true)
  const rootChildren = keyTree.props.children.filter(Boolean)
  const footer = rootChildren[rootChildren.length - 1]
  assert.deepEqual(buttonsOf(footer).map(item => item.text), ['保存', '取消'])

  assert.equal(sameDraft(draftOf(KEY_HOST), draftOf(KEY_HOST)), true)
  assert.equal(sameDraft(draftOf(KEY_HOST), { ...draftOf(KEY_HOST), user: 'typo' }), false)
  assert.equal(sameDraft(emptyDraft(), emptyDraft()), true)
})

test('卡片交互：新增主机入口在列表上方，点击后在列表顶部展开空表单，取消恢复原列表', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const mock = cardFetch(viewOf([PASSWORD_HOST, KEY_HOST]))
  try {
    React.__render(Card, {})
    React.__runEffects()
    await settleUi()
    let tree = React.__render(Card, {})
    const rootChildren = tree.props.children.filter(Boolean)
    const toolbar = rawNodes(tree, node => node.type === 'div' && rawChildren(node).some(child =>
      child?.type === 'button' && child.props.children === '新增主机'))[0]
    assert.ok(toolbar, '新增主机入口应单独位于列表上方')
    assert.ok(rootChildren.indexOf(toolbar) < rootChildren.indexOf(rawHostList(tree)))
    assert.deepEqual(rawHostList(tree).props.children.map(child => child.props.host.name), ['pw-01', 'key-01'])

    buttonNamed(tree, '新增主机').props.onClick()
    tree = React.__render(Card, {})
    const list = rawHostList(tree)
    assert.equal(list.props.children[0].type.name, 'HostEditor', '空表单必须排在主机列表最前面')
    assert.deepEqual(list.props.children.slice(1).map(child => child.props.host.name), ['pw-01', 'key-01'])
    const editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'new')[0]
    assert.ok(editor)
    assert.match(textOf(editor), /新增主机/)
    const draftFields = []
    walk(editor, node => {
      if (typeof node.type === 'function' && node.type.name === 'Field') draftFields.push(node)
    })
    assert.ok(draftFields.length >= 7)
    for (const field of draftFields) assert.equal(String(field.props.value ?? ''), '', `${field.props.label} 应为空`)
    const addWhileOpen = buttonNamed(tree, '新增主机')
    assert.equal(addWhileOpen.props.disabled, true, '新增表单已打开时不再重复重置')
    assert.equal(addWhileOpen.props.style.opacity, 0.55)
    assert.equal(addWhileOpen.props.style.cursor, 'not-allowed')

    buttonNamed(editor, '取消').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor').length, 0)
    assert.deepEqual(rawHostList(tree).props.children.map(child => child.props.host.name), ['pw-01', 'key-01'])
    assert.match(textOf(tree), /pw-01/)
    assert.match(textOf(tree), /key-01/)
    assert.deepEqual(mock.calls.map(call => call.method), ['GET'], '取消不应保存或改动主机')
  } finally {
    mock.restore()
  }
})

test('卡片交互：编辑表单留在原卡片并替换详情/操作区，取消和保存都返回原卡片', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const mock = cardFetch(viewOf([PASSWORD_HOST, KEY_HOST]))
  try {
    React.__render(Card, {})
    React.__runEffects()
    await settleUi()
    let tree = React.__render(Card, {})
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})

    const list = rawHostList(tree)
    assert.deepEqual(list.props.children.map(child => [child.props.host.name, Boolean(child.props.editing)]),
      [['pw-01', true], ['key-01', false]])
    let editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    assert.ok(editor)
    assert.equal(editor.props['data-ssh-host'], 'pw-01', '表单仍占据原主机卡片的位置')
    assert.match(textOf(editor), /编辑主机 · pw-01/)
    assert.equal(textOf(editor).includes('测试连接'), false, '编辑态替换详情与操作区')
    assert.equal(textOf(editor).includes('设为默认'), false)
    assert.equal(fieldNamed(editor, '名称（agent 用这个名字引用）').props.value, 'pw-01')
    assert.match(textOf(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0]), /测试连接/)

    buttonNamed(editor, '取消').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor').length, 0)
    let card = nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0]
    assert.match(textOf(card), /测试连接/)
    assert.match(textOf(card), /已保存（file）/)
    assert.match(textOf(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0]), /测试连接/)
    assert.deepEqual(mock.calls.map(call => call.method), ['GET'])

    buttonNamed(card, '编辑').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    fieldNamed(editor, '登录用户').props.onChange('ops')
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    assert.equal(fieldNamed(editor, '登录用户').props.value, 'ops')
    buttonNamed(editor, '保存').props.onClick()
    tree = React.__render(Card, {})
    await settleUi()
    await settleUi()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor').length, 0)
    card = nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0]
    assert.match(textOf(card), /ops@10\.0\.0\.21/, '保存后回到原主机卡片并展示新值')
    assert.match(textOf(card), /测试连接/)
    assert.match(textOf(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0]), /key-01/)
    const post = mock.calls.find(call => call.method === 'POST')
    assert.ok(post)
    assert.equal(post.url, '/ssh-hosts/hosts')
    assert.equal(post.body.previousName, 'pw-01')
    assert.equal(post.body.host.user, 'ops')
  } finally {
    mock.restore()
  }
})

test('卡片交互：编辑或新增有未保存修改时，切换先提示；继续/放弃都不丢错数据', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const mock = cardFetch(viewOf([PASSWORD_HOST, KEY_HOST]))
  try {
    React.__render(Card, {})
    React.__runEffects()
    await settleUi()
    let tree = React.__render(Card, {})

    // 未改过草稿时切换不打扰用户。
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'key-01').length, 1)
    assert.equal(nodesWithProp(tree, 'role', 'alertdialog').length, 0)
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0], '取消').props.onClick()
    tree = React.__render(Card, {})

    // 编辑 pw-01，改一个字段后尝试点「新增主机」或编辑 key-01，都必须先提示。
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    let editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    fieldNamed(editor, '登录用户').props.onChange('typed-user')
    tree = React.__render(Card, {})
    buttonNamed(tree, '新增主机').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    assert.equal(fieldNamed(editor, '登录用户').props.value, 'typed-user', '提示出现时原草稿仍在')
    assert.equal(nodesWithProp(tree, 'role', 'alertdialog').length, 1)
    assert.match(textOf(editor), /有未保存的修改/)
    assert.match(textOf(editor), /切换到「新增主机」/)
    buttonNamed(editor, '继续编辑').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    assert.equal(nodesWithProp(tree, 'role', 'alertdialog').length, 0)
    assert.equal(fieldNamed(editor, '登录用户').props.value, 'typed-user')

    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01')[0]
    assert.match(textOf(editor), /切换到「key-01」/)
    buttonNamed(editor, '放弃修改并切换').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'key-01')[0]
    assert.ok(editor, '明确放弃后应切到目标主机')
    assert.match(textOf(editor), /编辑主机 · key-01/)
    assert.equal(fieldNamed(editor, '名称（agent 用这个名字引用）').props.value, 'key-01')
    assert.equal(fieldNamed(editor, '登录用户').props.value, 'deploy')
    assert.equal(textOf(tree).includes('typed-user'), false)
    assert.equal(textOf(nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0]).includes('已保存'), true)

    // 取消后改为新增：空表单先输入，再切到 pw-01，同样先提示；放弃后草稿不落库。
    buttonNamed(editor, '取消').props.onClick()
    tree = React.__render(Card, {})
    buttonNamed(tree, '新增主机').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'new')[0]
    fieldNamed(editor, '名称（agent 用这个名字引用）').props.onChange('temp-draft')
    tree = React.__render(Card, {})
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'pw-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    editor = nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'new')[0]
    assert.equal(fieldNamed(editor, '名称（agent 用这个名字引用）').props.value, 'temp-draft')
    assert.match(textOf(editor), /切换到「pw-01」/)
    buttonNamed(editor, '放弃修改并切换').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'pw-01').length, 1)
    assert.equal(textOf(tree).includes('temp-draft'), false)
    assert.deepEqual(mock.calls.map(call => call.method), ['GET'], '切换/放弃绝不能偷偷保存或丢失已确认输入')
  } finally {
    mock.restore()
  }
})

test('卡片交互：编辑/新增时保留全部主机且不被过滤吞掉，保存或取消后恢复原过滤', async () => {
  const React = statefulReact()
  const { moduleExports } = await loadBundle(() => React)
  const Card = moduleExports.__test.Card
  const mock = cardFetch(viewOf([PASSWORD_HOST, KEY_HOST]))
  try {
    React.__render(Card, {})
    React.__runEffects()
    await settleUi()
    let tree = React.__render(Card, {})

    // 过滤到只剩 key-01，再进入编辑：编辑期间两台都可见，但过滤条件保留供退出后恢复。
    nodesWithProp(tree, 'type', 'search')[0].props.onChange({ target: { value: 'key-01' } })
    tree = React.__render(Card, {})
    assert.deepEqual(rawHostList(tree).props.children.map(child => child.props.host.name), ['key-01'])
    buttonNamed(nodesWithProp(tree, 'data-ssh-host', 'key-01')[0], '编辑').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'key-01').length, 1)
    assert.deepEqual(rawHostList(tree).props.children.map(child => [child.props.host.name, Boolean(child.props.editing)]),
      [['pw-01', false], ['key-01', true]])
    let search = nodesWithProp(tree, 'type', 'search')[0]
    assert.equal(search.props.disabled, true)
    assert.equal(search.props.value, '')
    assert.match(textOf(tree), /表单打开时显示全部主机/)
    buttonNamed(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'key-01')[0], '取消').props.onClick()
    tree = React.__render(Card, {})
    search = nodesWithProp(tree, 'type', 'search')[0]
    assert.equal(search.props.disabled, false)
    assert.equal(search.props.value, 'key-01')
    assert.deepEqual(rawHostList(tree).props.children.map(child => child.props.host.name), ['key-01'])

    // 过滤词完全无匹配时仍能从上方新增：空表单位于全部主机列表顶部，取消后原过滤恢复。
    search.props.onChange({ target: { value: 'no-such-host' } })
    tree = React.__render(Card, {})
    assert.equal(rawHostList(tree), undefined)
    assert.match(textOf(tree), /没有匹配「no-such-host」的主机/)
    buttonNamed(tree, '新增主机').props.onClick()
    tree = React.__render(Card, {})
    const list = rawHostList(tree)
    assert.equal(list.props.children[0].type.name, 'HostEditor')
    assert.deepEqual(list.props.children.slice(1).map(child => child.props.host.name), ['pw-01', 'key-01'])
    assert.equal(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'new').length, 1)
    search = nodesWithProp(tree, 'type', 'search')[0]
    assert.equal(search.props.disabled, true)
    assert.equal(search.props.value, '')
    buttonNamed(nodesWithProp(tree, 'data-ssh-hosts-host-editor', 'new')[0], '取消').props.onClick()
    tree = React.__render(Card, {})
    assert.equal(rawHostList(tree), undefined)
    search = nodesWithProp(tree, 'type', 'search')[0]
    assert.equal(search.props.disabled, false)
    assert.equal(search.props.value, 'no-such-host')
    assert.deepEqual(mock.calls.map(call => call.method), ['GET'])
  } finally {
    mock.restore()
  }
})

test('共享样式常量只能当只读底稿（React DOM dev 构建会冻结 style）', async () => {
  // 这条是上面那个 TypeError 的源码级护栏：任何一个共享 style 常量被 Object.assign
  // 原地修改，都会在 dev 构建里第二次渲染时炸掉。
  const shared = ['muted', 'rootStyle', 'inputStyle', 'buttonStyle', 'rowStyle', 'actionsStyle', 'codeStyle', 'badgeStyle', 'boxStyle']
  for (const name of shared) {
    const mutating = new RegExp(`Object\\.assign\\(${name}\\s*[,)]`)
    assert.equal(mutating.test(source), false, `${name} 是共享样式常量，不能原地修改`)
  }
  assert.match(source, /function mutedWith\(/, '要有返回新对象的 mutedWith 辅助')
})
