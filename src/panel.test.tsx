// `orca plugin test .` 在 Node 里跑：面板挂到 mock host 上，worker 用 requests 桩代替。
// 测试查找器看 Orca 实际画出的树：Text/Badge/Heading 的子文本可以精确匹配；
// Link 用 type 匹配；EmptyState / Callout 的标题是 props，用 summary() 断言。
import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { CardsSnapshot } from './types'
import type { ReleaseCheck } from './types'
import { DEFAULT_CONFIG_PATTERNS_STR, DEFAULT_MIGRATION_PATTERNS_STR } from './defaults'

function card(overrides: Partial<CardsSnapshot['groups'][number]['cards'][number]> = {}): CardsSnapshot['groups'][number]['cards'][number] {
  return {
    workspaceId: 'w1',
    projectName: 'web-portal',
    workspaceName: 'web-任务卡片',
    remoteUrl: 'https://github.com/acme/web-portal.git',
    path: 'C:\\repos\\web-portal',
    branch: 'feat/cards',
    agent: { name: 'claude', state: 'working', stateStartedAt: 1000 },
    taskTitle: '多仓库任务卡片开发',
    status: 'working',
    needsHuman: false,
    prNumber: null,
    prUrl: null,
    prChecked: true,
    remoteHost: null,
    lastActivityAt: 2000,
    foldedCount: 0,
    ...overrides
  }
}

const snapshot: CardsSnapshot = {
  mode: 'focus',
  truncated: false,
  warnings: [],
  oversizedBytes: null,
    updatedAt: 0,
  groups: [
    {
      key: 'task:多仓库任务卡片开发',
      kind: 'task',
      title: '多仓库任务卡片开发',
      cards: [
        card(),
        card({
          workspaceId: 'w2',
          projectName: 'api-server',
          workspaceName: 'api-任务卡片',
          remoteUrl: null,
          path: 'C:\\repos\\api-server',
          agent: null,
          taskTitle: null,
          status: 'pr-open',
          prNumber: 12,
          prUrl: 'https://github.com/acme/api-server/pull/12',
          lastActivityAt: null
        })
      ]
    },
    {
      key: 'project:ui-kit',
      kind: 'project',
      title: 'ui-kit',
      cards: [
        card({
          workspaceId: 'w4',
          projectName: 'ui-kit',
          workspaceName: 'ui-登录页',
          path: 'C:\\repos\\ui-kit',
          branch: 'feat/login',
          agent: { name: 'claude', state: 'blocked', stateStartedAt: 3000 },
          taskTitle: null,
          needsHuman: true,
          lastActivityAt: 4000
        })
      ]
    }
  ]
}

const updated: CardsSnapshot = {
  mode: 'focus',
  truncated: false,
  warnings: [],
  oversizedBytes: null,
    updatedAt: 1,
  groups: [
    {
      key: 'task:多仓库任务卡片开发',
      kind: 'task',
      title: '多仓库任务卡片开发',
      cards: [
        card({
          remoteUrl: null,
          agent: null,
          taskTitle: '多仓库任务卡片开发',
          status: 'done',
          prNumber: 3,
          prUrl: 'https://github.com/acme/web-portal/pull/3',
          lastActivityAt: 5000
        })
      ]
    }
  ]
}

let view: TestPanel | undefined

async function mountWith(overrides: CardsSnapshot = snapshot): Promise<TestPanel> {
  const host = mockHost({
    requests: {
      'cards.get': () => overrides,
      'cards.refresh': () => updated
    }
  })
  view = await mount(panel, { host })
  return view
}

test('renders groups, cards and statuses from the worker snapshot', async () => {
  const v = await mountWith()
  // 分组
  assert.ok(v.find({ text: '任务' }))
  assert.ok(v.find({ text: '多仓库任务卡片开发' }))
  assert.ok(v.find({ text: '项目' }))
  assert.ok(v.find({ text: 'ui-kit' }))
  // 卡片字段
  assert.ok(v.find({ text: 'web-portal' }))
  assert.ok(v.find({ text: 'https://github.com/acme/web-portal.git' }))
  assert.ok(v.find({ text: 'feat/cards' }))
  assert.ok(v.find({ text: 'claude · 工作中' }))
  assert.ok(v.find({ text: '进行中' }))
  assert.ok(v.find({ text: 'PR 已开' }))
  assert.ok(v.find({ type: 'Link' })) // PR #12 链接
  assert.ok(v.find({ text: '需人工处理' }))
  // 路径也在卡片里
  assert.ok(v.find({ text: 'C:\\repos\\ui-kit' }))
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.refusals, [])
  await v.unmount()
})

test('refresh button re-asks the worker and redraws', async () => {
  const v = await mountWith()
  await v.press({ label: '刷新' })
  assert.ok(v.find({ text: '完成' }))
  assert.ok(v.find({ type: 'Link' })) // 刷新后 w1 有 PR #3
  assert.ok(!v.find({ text: 'ui-kit' })) // 分组被替换
  await v.unmount()
})

test('a worker post updates the panel without asking again', async () => {
  const v = await mountWith()
  await v.post('cards.changed', { snapshot: updated })
  assert.ok(v.find({ text: '完成' }))
  assert.ok(!v.find({ text: 'PR 已开' }))
  await v.unmount()
})

test('cards.error 事件显示读取失败', async () => {
  const v = await mountWith()
  await v.post('cards.error', { message: 'list boom' })
  assert.ok(v.summary().some((line) => line.includes('读取失败')))
  // 成功推送会清除错误
  await v.post('cards.changed', { snapshot: updated })
  assert.ok(!v.summary().some((line) => line.includes('读取失败')))
  await v.unmount()
})

test('PR 链接按下时调用 shell.openExternal（一次，不重复）', async () => {
  const v = await mountWith()
  await v.press({ type: 'Link' })
  const calls = v.host.callsOf('shell.openExternal')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { url: 'https://github.com/acme/api-server/pull/12' })
  await v.unmount()
})

test('远程工作区与 PR 状态未知的标注', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => ({
        mode: 'focus',
        truncated: false,
        warnings: [],
        oversizedBytes: null,
    updatedAt: 0,
        groups: [
          {
            key: 'project:api-server',
            kind: 'project',
            title: 'api-server',
            cards: [
              card({
                workspaceId: 'w5',
                projectName: 'api-server',
                workspaceName: 'api-远程',
                path: '/remote/api',
                remoteUrl: null,
                prChecked: false,
                remoteHost: 'ssh:build'
              }),
              card({
                workspaceId: 'w6',
                projectName: 'api-server',
                workspaceName: 'api-离线',
                path: '/remote/api-2',
                remoteUrl: 'https://github.com/acme/api-server.git',
                prChecked: false,
                remoteHost: null
              })
            ]
          }
        ]
      })
    }
  })
  const v = await mount(panel, { host })
  assert.ok(v.find({ text: '远程工作区（ssh:build）' }))
  assert.equal(v.findAll({ text: 'PR 状态未知' }).length, 1) // 只有有远端但没查成的那张
  await v.unmount()
})

test('截断与 warnings 的提示', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => ({
        mode: 'focus',
        truncated: true,
        warnings: ['无法读取「web-任务卡片」的 agent 状态（agents.list 调用被拒）'],
        oversizedBytes: null,
    updatedAt: 0,
        groups: [{ key: 'project:web-portal', kind: 'project', title: 'web-portal', cards: [card()] }]
      })
    }
  })
  const v = await mount(panel, { host })
  assert.ok(v.summary().some((line) => line.includes('列表被截断')))
  assert.ok(v.summary().some((line) => line.includes('部分数据未读取')))
  await v.unmount()
})

test('cards.oversized 事件提示手动刷新，成功后消失', async () => {
  const v = await mountWith()
  await v.post('cards.oversized', { cards: 600, bytes: 300_000 })
  assert.ok(v.summary().some((line) => line.includes('卡片过多')))
  await v.post('cards.changed', { snapshot: updated })
  assert.ok(!v.summary().some((line) => line.includes('卡片过多')))
  await v.unmount()
})

test('#12: 截断提示在 groups 为空时也显示', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => ({
        mode: 'all',
        truncated: true, warnings: ['项目列表读取失败'], oversizedBytes: null,
    updatedAt: 0, groups: [] })
    }
  })
  const v = await mount(panel, { host })
  assert.ok(v.summary().some((line) => line.includes('列表被截断')))
  assert.ok(v.summary().some((line) => line.includes('部分数据未读取')))
  assert.ok(v.summary().some((line) => line.includes('还没有仓库卡片')))
  await v.unmount()
})

test('shows the empty state and an error', async () => {
  const empty = mockHost({
    requests: {
      'cards.get': () => ({
        mode: 'all',
        truncated: false, warnings: [], oversizedBytes: null,
    updatedAt: 0, groups: [] })
    }
  })
  const v = await mount(panel, { host: empty })
  assert.ok(v.summary().some((line) => line.includes('还没有仓库卡片')))
  await v.unmount()

  const failing = mockHost({
    requests: {
      'cards.get': () => {
        throw new Error('worker boom')
      }
    }
  })
  const v2 = await mount(panel, { host: failing })
  assert.ok(v2.summary().some((line) => line.includes('读取失败')))
  await v2.unmount()
})

test('显示范围切换：Select 切换后请求 setMode 并持久化', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => snapshot,
      'cards.setMode': ({ mode }) => ({ ...updated, mode })
    }
  })
  const v = await mount(panel, { host })
  await v.select({ label: '显示范围' }, 'all')
  assert.ok(v.find({ text: '完成' })) // updated 快照已渲染
  assert.equal(v.persisted.plugin.mode, 'all') // 持久化
  await v.select({ label: '显示范围' }, 'focus')
  assert.equal(v.persisted.plugin.mode, 'focus')
  await v.unmount()
})

test('持久化的显示范围在打开时传给 cards.get', async () => {
  let seenInput: unknown = null
  const host = mockHost({
    requests: {
      'cards.get': (input) => {
        seenInput = input
        return { ...snapshot, mode: 'all' }
      }
    }
  })
  const v = await mount(panel, { host, persisted: { plugin: { mode: 'all' } } })
  assert.deepEqual(seenInput, { mode: 'all', activityWindowHours: 12 })
  await v.unmount()
})

test('空态文案按模式区分', async () => {
  const empty = { mode: 'focus' as const, truncated: false, warnings: [], oversizedBytes: null,
    updatedAt: 0, groups: [] }
  const focusHost = mockHost({ requests: { 'cards.get': () => empty } })
  const v1 = await mount(panel, { host: focusHost })
  assert.ok(v1.summary().some((line) => line.includes('当前没有活跃任务')))
  await v1.unmount()

  const allHost = mockHost({
    requests: { 'cards.get': () => ({ ...empty, mode: 'all' as const }) }
  })
  const v2 = await mount(panel, { host: allHost })
  assert.ok(v2.summary().some((line) => line.includes('还没有仓库卡片')))
  await v2.unmount()
})

test('#4/#10: worker 快照 mode 与持久化选择不一致时只提示、不自动纠正、不覆盖持久化', async () => {
  let gets = 0
  const host = mockHost({
    requests: {
      'cards.get': (input) => {
        gets++
        return { ...updated, mode: input?.mode ?? 'focus', oversizedBytes: null }
      },
      'cards.setMode': ({ mode }) => ({ ...updated, mode, oversizedBytes: null })
    }
  })
  const v = await mount(panel, { host, persisted: { plugin: { mode: 'all' } } })
  assert.equal(gets, 1)
  // worker 推送 focus 快照（如重启回退默认）：提示，但不发纠正请求（避免双面板互相纠正的活锁）。
  await v.post('cards.changed', { snapshot: { ...updated, mode: 'focus', oversizedBytes: null } })
  assert.equal(gets, 1) // 不再自动纠正
  assert.equal(v.persisted.plugin.mode, 'all') // 持久化未被覆盖
  assert.ok(v.find({ text: /显示范围与设置不一致/ }))
  // 用户主动切换后提示消失。
  await v.select({ label: '显示范围' }, 'focus')
  assert.ok(!v.find({ text: /显示范围与设置不一致/ }))
  await v.unmount()
})

test('#5: cards.error 清空已显示快照', async () => {
  const v = await mountWith()
  assert.ok(v.find({ text: 'web-portal' }))
  await v.post('cards.error', { message: 'boom' })
  assert.ok(!v.find({ text: 'web-portal' })) // 旧卡片清空，不再展示过期数据
  assert.ok(v.summary().some((line) => line.includes('读取失败')))
  await v.unmount()
})

test('#14: 请求响应超限时显示提示', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => ({ ...snapshot, oversizedBytes: 250_000 })
    }
  })
  const v = await mount(panel, { host })
  assert.ok(v.summary().some((line) => line.includes('卡片过多')))
  await v.unmount()
})

test('发布检查：展开区块请求并渲染各项', async () => {
  const releaseResult: ReleaseCheck = {
    checkedAt: 0,
    configChanges: [{ file: '.env', snippet: '+B=feat' }],
    migrations: ['db/migrations/002.sql'],
    remoteSync: { status: 'ahead', ahead: 1, behind: 0 },
    mergeStates: [
      { target: 'dev', state: 'not-merged', checked: true },
      { target: 'test', state: 'not-merged', checked: false }
    ],
    conflicts: { files: [], failed: false },
    errors: []
  }
  const host = mockHost({
    requests: {
      'cards.get': () => snapshot,
      'release.check': () => releaseResult
    }
  })
  const v = await mount(panel, { host })
  const section = v.findAll({ type: 'Collapsible' })[1] // 第 1 个是顶部设置区，第 2 个是卡片内的发布检查
  assert.ok(section)
  await v.toggle(section)
  assert.ok(v.find({ text: '未推送 · ahead 1' }))
  assert.ok(v.find({ text: '无冲突' }))
  assert.ok(v.find({ text: 'db/migrations/002.sql' }))
  assert.ok(v.find({ text: '未合并' }))
  assert.ok(v.find({ text: '.env' }))
  await v.unmount()
})

test('发布检查：失败项显示 — 与错误说明', async () => {
  const failed: ReleaseCheck = {
    checkedAt: 0,
    configChanges: null,
    migrations: null,
    remoteSync: null,
    mergeStates: [],
    conflicts: null,
    errors: ['仓库没有 origin 远端，配置/迁移/合并/冲突检查不可用']
  }
  const host = mockHost({
    requests: {
      'cards.get': () => snapshot,
      'release.check': () => failed
    }
  })
  const v = await mount(panel, { host })
  const section = v.findAll({ type: 'Collapsible' })[1]
  await v.toggle(section)
  assert.ok(v.summary().some((line) => line.includes('部分检查失败')))
  assert.ok(v.findAll({ text: '—' }).length >= 3) // 配置/迁移/远端同步/冲突都显示 —
  await v.unmount()
})

test('发布检查：请求携带持久化的规则', async () => {
  let seenRules: unknown = null
  const host = mockHost({
    requests: {
      'cards.get': () => snapshot,
      'release.check': (input) => {
        seenRules = input.rules
        return {
          checkedAt: 0,
          configChanges: null,
          migrations: null,
          remoteSync: null,
          mergeStates: [],
          conflicts: null,
          errors: []
        }
      }
    }
  })
  const v = await mount(panel, { host, persisted: { plugin: { targetBranches: 'dev,test,prod' } } })
  const section = v.findAll({ type: 'Collapsible' })[1]
  await v.toggle(section)
  assert.deepEqual(seenRules, {
    targetBranches: ['dev', 'test', 'prod'],
    mainBranch: 'main',
    configPatterns: DEFAULT_CONFIG_PATTERNS_STR.split(','),
    migrationPatterns: DEFAULT_MIGRATION_PATTERNS_STR.split(',')
  })
  await v.unmount()
})
test('#8: 发布检查失败可重试、成功未过期不重查', async () => {
  let calls = 0
  const host = mockHost({
    requests: {
      'cards.get': () => snapshot,
      'release.check': () => {
        calls++
        if (calls === 1) throw new Error('boom')
        return {
          checkedAt: Date.now(),
          configChanges: null,
          migrations: null,
          remoteSync: { status: 'synced', ahead: 0, behind: 0 },
          mergeStates: [],
          conflicts: null,
          errors: []
        }
      }
    }
  })
  const v = await mount(panel, { host })
  const section = v.findAll({ type: 'Collapsible' })[1]
  await v.toggle(section) // 第一次失败
  assert.ok(v.find({ text: '发布检查失败，请重新展开重试。' }))
  await v.toggle(section) // 收起
  await v.toggle(section) // 再展开：失败条目允许重试
  assert.ok(v.find({ text: '已同步' }))
  assert.equal(calls, 2)
  await v.toggle(section) // 收起
  await v.toggle(section) // 再展开：成功结果未过期 → 不重查
  assert.equal(calls, 2)
  await v.unmount()
})
test('活动窗口设置持久化并随请求携带', async () => {
  let seenInput: unknown = null
  const host = mockHost({
    requests: {
      'cards.get': (input) => {
        seenInput = input
        return { ...snapshot, mode: 'focus' }
      }
    }
  })
  const v = await mount(panel, { host, persisted: { plugin: { activityWindowHours: '6' } } })
  assert.deepEqual(seenInput, { mode: 'focus', activityWindowHours: 6 })
  await v.unmount()
})
test('折叠计数提示显示（同项目多工作树）', async () => {
  const host = mockHost({
    requests: {
      'cards.get': () => ({
        ...snapshot,
        mode: 'focus',
        groups: [
          {
            key: 'project:web-portal',
            kind: 'project',
            title: 'web-portal',
            cards: [card({ foldedCount: 2, status: 'idle', taskTitle: null })]
          }
        ]
      })
    }
  })
  const v = await mount(panel, { host })
  assert.ok(v.find({ text: '+2 个工作树（旧）' }))
  await v.unmount()
})
