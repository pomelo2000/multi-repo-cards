// 用 mountWorker 跑 src/worker.ts 的 activate(orca)：host 调用由 mockHost 的 results 回答，
// git 读的是不存在的假路径（快速失败，仓库地址为 null）。断言 refusals 为空。
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { CardsSnapshot } from './types'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_RELEASE_RULES } from './defaults'

const wsList = {
  workspaces: [
    {
      id: 'w1',
      kind: 'worktree',
      name: 'web-任务卡片',
      projectId: 'p1',
      path: 'C:\\no-such-dir\\web',
      branch: 'feat/x',
      hostId: 'local',
      status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 10 }
    },
    {
      id: 'w2',
      kind: 'worktree',
      name: 'api-任务卡片',
      projectId: 'p2',
      path: 'C:\\no-such-dir\\api',
      branch: 'feat/x',
      hostId: 'local',
      status: { state: 'done', unread: false, terminalCount: 0, lastActivityAt: 20 }
    },
    {
      id: 'w3',
      kind: 'worktree',
      name: 'web-清理',
      projectId: 'p3',
      path: 'C:\\no-such-dir\\web-cleanup',
      branch: 'main',
      hostId: 'local',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    },
    // 等主人批准（permission）+ 没有终端：不能显示成「未开始」。
    {
      id: 'w6',
      kind: 'worktree',
      name: 'web-等批准',
      projectId: 'p4',
      path: 'C:\\no-such-dir\\web-approval',
      branch: 'feat/approve',
      hostId: 'local',
      status: { state: 'permission', unread: true, terminalCount: 0, lastActivityAt: null }
    },
    // 远程 host 的 worktree：本机没有它的 git。
    {
      id: 'w5',
      kind: 'worktree',
      name: 'api-远程',
      projectId: 'p5',
      path: '/remote/api',
      branch: 'feat/remote',
      hostId: 'ssh:build',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: 30 }
    },
    // folder 工作区 + 非 git 项目：应被过滤掉。
    {
      id: 'w4',
      kind: 'folder',
      name: '笔记',
      projectId: 'p6',
      path: 'C:\\no-such-dir\\notes',
      branch: 'main',
      hostId: null,
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    }
  ],
  truncated: false
}

const projectList = {
  projects: [
    { id: 'p1', name: 'web-portal', kind: 'git', hostId: 'local', path: 'C:\no-such-dir\web' },
    { id: 'p2', name: 'api-server', kind: 'git', hostId: 'local', path: 'C:\no-such-dir\api' },
    { id: 'p3', name: 'web-cleanup', kind: 'git', hostId: 'local', path: 'C:\no-such-dir\web-cleanup' },
    { id: 'p4', name: 'web-approval', kind: 'git', hostId: 'local', path: 'C:\no-such-dir\web-approval' },
    { id: 'p5', name: 'api-remote', kind: 'git', hostId: 'local', path: 'C:\no-such-dir\api-remote' },
    { id: 'p6', name: '笔记', kind: 'folder', hostId: null, path: 'C:\no-such-dir\notes' }
  ],
  truncated: false
}

const noAgents = { agents: [] }

function cardOf(snap: CardsSnapshot, id: string) {
  return snap.groups.flatMap((g) => g.cards).find((c) => c.workspaceId === id)
}

function hostWith(results: Record<string, unknown> = {}) {
  return mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': noAgents,
      ...results
    }
  })
}

test('builds a snapshot grouped by project with host-derived statuses', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  const snap = await worker.request('cards.setMode', { mode: 'all' })

  assert.equal(snap.groups.length, 5) // 每项目单工作树，5 个项目
  assert.equal(snap.groups[0].kind, 'project')
  assert.equal(snap.groups[0].title, 'api-remote') // localeCompare：api-remote < api-server < web-approval < web-cleanup < web-portal
  assert.equal(snap.groups[1].title, 'api-server')
  // w4（folder + 非 git 项目）被过滤；w5/w6 是 worktree 要展示
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 5)

  const w1 = cardOf(snap, 'w1')!
  assert.equal(w1.projectName, 'web-portal')
  assert.equal(w1.branch, 'feat/x') // host 提供
  assert.equal(w1.status, 'working')
  assert.equal(w1.needsHuman, false)
  assert.equal(w1.remoteUrl, null) // 假路径，git 读不到
  assert.equal(w1.agent, null)
  assert.equal(snap.truncated, false)
  assert.deepEqual(snap.warnings, [])

  const w2 = cardOf(snap, 'w2')!
  assert.equal(w2.status, 'done')
  const w3 = cardOf(snap, 'w3')!
  assert.equal(w3.status, 'idle')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('permission 状态归入进行中，即使没有终端和 agent', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  const snap = await worker.request('cards.get', {})
  const w6 = cardOf(snap, 'w6')!
  assert.equal(w6.status, 'working') // 等主人批准 ≠ 未开始
  assert.equal(w6.needsHuman, true)
  await worker.deactivate()
})

test('远程 host 的工作区跳过 git 读取并在卡片上标注', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  const snap = await worker.request('cards.get', {})
  const w5 = cardOf(snap, 'w5')!
  assert.equal(w5.remoteHost, 'ssh:build')
  assert.equal(w5.remoteUrl, null) // 没有跑本机 git
  assert.equal(w5.branch, 'feat/remote') // 分支来自 host API
  assert.equal(w5.status, 'working')
  await worker.deactivate()
})

test('多 agent：状态取全部 agent，展示与分组用同一个主 agent', async () => {
  const host = hostWith({
    'agents.list': {
      agents: [
        { terminalId: 't1', title: 'Claude', agent: 'claude', state: 'done', stateStartedAt: 100 },
        {
          terminalId: 't2',
          title: 'Claude',
          agent: 'claude',
          state: 'working',
          stateStartedAt: 200,
          task: { title: '双 agent 任务' }
        }
      ]
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  // 全部工作区共享同一批 agent（mock 静态结果）：挑 w1 看。
  const w1 = cardOf(snap, 'w1')!
  assert.equal(w1.status, 'working') // 有一个 agent 在干活，不是 done
  assert.equal(w1.agent?.state, 'working') // 展示的是最活跃的那个
  assert.equal(w1.taskTitle, '双 agent 任务') // 分组 key 与展示 agent 一致
  assert.equal(snap.groups[0].kind, 'task')
  assert.equal(snap.groups[0].title, '双 agent 任务')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('agents.list 失败要可见：进 warnings 而不是静默丢 agent', async () => {
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': () => {
        throw hostError('action_failed', 'agents boom')
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  assert.ok(snap.warnings.some((w) => w.includes('agent')))
  // 卡片仍然构建出来，但 agent 数据为空
  assert.equal(cardOf(snap, 'w1')!.agent, null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('truncated 标志透传到快照', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: wsList.workspaces, truncated: true, statusTruncated: true },
      'project.list': { projects: projectList.projects, truncated: true },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  assert.equal(snap.truncated, true)
  await worker.deactivate()
})

test('事件触发重读期间到达的新事件会再跑一遍，不丢变更', async () => {
  // 第一次 workspace.list 卡在一个门闩上；放行后返回 1 个工作区，第二次返回 2 个。
  // 事件必须落在第一次构建「进行中」的时刻（而不是去抖等待期），才能检验合并式重跑。
  let calls = 0
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        calls++
        if (calls === 1) {
          started!()
          await gate
        }
        return {
          workspaces: calls === 1 ? [wsList.workspaces[0]] : [wsList.workspaces[0], wsList.workspaces[3]],
          truncated: false
        }
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const first = worker.request('cards.get', {}) // 第一次构建开始，卡在门闩上
  await buildStarted
  // 注意：mountWorker.emit 会等 worker 空闲（在途 host 调用完成），而构建正卡在门闩上，
  // 所以先发事件不 await，放行门闩后再等它。
  const emitted = worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    state: 'done',
    receivedAt: 1
  })
  release!()
  await emitted
  const snap = await first
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 2) // 事件期间的变更被第二次构建带出
  assert.equal(calls, 2)
  await worker.deactivate()
})

test('事件路径的同步失败：旧快照失效 + 发 cards.error，恢复后重建', async () => {
  let fail = true
  const host = mockHost({
    results: {
      'workspace.list': () => {
        if (fail) throw hostError('action_failed', 'list boom')
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    state: 'done',
    receivedAt: 1
  })
  // 去抖后的同步失败 → cards.error，且 cards.get 不再返回旧快照。
  const err = await worker.request('cards.get', {}).catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  const errors = worker.posts.filter((p) => p.event === 'cards.error')
  assert.ok(errors.length >= 1)
  assert.match(String((errors[errors.length - 1].payload as { message: string }).message), /list boom/)

  fail = false
  const snap = await worker.request('cards.setMode', { mode: 'all' }) // 恢复后重建（全量）
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 5)
  assert.ok(worker.posts.some((p) => p.event === 'cards.changed'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('agent.status.changed resyncs and posts cards.changed', async () => {
  // agents.list 的结果是参数函数：测试中途翻转 agent 状态，模拟真实变化。
  let agentDone = false
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': () => ({
        agents: [
          {
            terminalId: 't1',
            title: 'Claude',
            agent: 'claude',
            state: agentDone ? 'done' : 'working',
            stateStartedAt: agentDone ? 5 : 0
          }
        ]
      })
    }
  })
  const worker = await mountWorker(main, { host })
  const first = await worker.request('cards.get', {})
  assert.equal(cardOf(first, 'w1')!.status, 'working')

  agentDone = true
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    terminalId: 't1',
    state: 'done',
    receivedAt: 1
  })
  // cards.get 复用同一次去抖后的同步，等它跑完再断言。
  const snap = await worker.request('cards.get', {})
  assert.equal(cardOf(snap, 'w1')!.status, 'done')
  const posts = worker.posts.filter((p) => p.event === 'cards.changed')
  assert.ok(posts.length >= 1)
  assert.equal((posts[posts.length - 1].payload as { snapshot: CardsSnapshot }).snapshot.updatedAt >= first.updatedAt, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('workspace.removed drops the card from the snapshot', async () => {
  // 事件之后 workspace.list 也要把 w3 拿掉（真实 Orca 会这样）；事件只是触发重新读取。
  let removed = false
  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: wsList.workspaces.filter((w) => !(removed && w.id === 'w3')),
        truncated: false
      }),
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('cards.setMode', { mode: 'all' })
  removed = true
  await worker.emit('workspace.removed', {
    workspaceId: 'ws-3',
    workspaceListId: 'w3',
    kind: 'worktree',
    path: 'C:\\no-such-dir\\web-cleanup'
  })
  const snap = await worker.request('cards.get', {})
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 4)
  assert.equal(cardOf(snap, 'w3'), undefined)
  await worker.deactivate()
})

test('cards.refresh clears the git cache and answers a fresh snapshot', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  const snap = await worker.request('cards.refresh')
  assert.equal(snap.groups.length, 3) // focus 模式（默认）：w1/w6/w5
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('#1: 事件学到的 id 映射被保留，agents.list 优先用内部 workspaceId', async () => {
  const seen: Record<string, unknown>[] = []
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': (params: unknown) => {
        seen.push(params as Record<string, unknown>)
        return noAgents
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('workspace.created', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    kind: 'worktree',
    path: 'C:\\no-such-dir\\web',
    branch: 'feat/x'
  })
  await worker.request('cards.get', {})
  // 映射没被同一条事件路径删掉：w1 的查询用事件里的内部 id（ws-1）而不是行 id（w1）；
  // 没映射过的 w5 仍用行 id 兜底。
  assert.ok(seen.some((p) => p.workspaceId === 'ws-1'), JSON.stringify(seen))
  assert.ok(seen.some((p) => p.workspaceId === 'w5'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

/** 等第 index 个 gate 就绪（下一次构建异步开始，不能在同一同步块里立即取）。 */
function waitForGate(gates: (() => void)[], index: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (gates[index]) {
        clearInterval(t)
        resolve()
      }
    }, 5)
  })
}

test('#3: runLoop 有迭代上限，事件持续到达时强制返回而不是无限循环', async () => {
  let calls = 0
  let started: (() => void) | undefined
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const gates: (() => void)[] = []
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        calls++
        if (calls === 1) started!()
        if (calls <= 4) await new Promise<void>((resolve) => (gates[calls - 1] = resolve))
        return { workspaces: [], truncated: false }
      },
      'project.list': { projects: [], truncated: false },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const first = worker.request('cards.get', {})
  await buildStarted // 第一次构建已开始，卡在 gate[0]

  // 每次构建进行中都发一个事件（dirty=true），放行当前构建 → 下一轮构建。
  for (let i = 0; i < 2; i++) {
    void worker
      .emit('agent.status.changed', {
        workspaceId: 'ws-x',
        workspaceListId: 'w-x',
        paneKey: 'p',
        state: 'done',
        receivedAt: i + 1
      })
      .catch(() => {})
    gates[i]()
    await waitForGate(gates, i + 1) // 等下一轮构建开始
  }
  // 达到 LOOP_MAX_BUILDS（3 次构建）后强制返回，first 不再挂起。
  gates[2]()
  await first
  assert.equal(calls, 3) // 初始 1 次 + 上限内重跑 2 次，没有无限循环
  await worker.deactivate()
})

test('#5: cards.get 触发的失败同样清 last 并发 cards.error，恢复后重建', async () => {
  let fail = true
  const host = mockHost({
    results: {
      'workspace.list': () => {
        if (fail) throw hostError('action_failed', 'list boom')
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const err = await worker.request('cards.get', {}).catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  assert.ok(worker.posts.some((p) => p.event === 'cards.error'))
  fail = false
  const snap = await worker.request('cards.setMode', { mode: 'all' }) // last 已失效：重建而不是返回旧快照
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 5)
  await worker.deactivate()
})

test('#6: 快照超过 post 上限时发 cards.oversized 而不是静默丢弃', async () => {
  // mock host 校验 workspace.list 结果最多 500 行；450 行 + 长 name/path 撑大单卡 JSON。
  // hostId 用非 local（跳过 git 读取），450 卡构建只需 ~0.5s。
  const longName = 'workspace-name-' + 'very-long-workspace-name-'.repeat(12)
  const longPath = 'C:\\no-such-dir\\' + 'very-long-worktree-path-'.repeat(10)
  const many = Array.from({ length: 450 }, (_, i) => ({
    id: 'w' + i,
    kind: 'worktree',
    name: longName + i,
    projectId: 'p' + i, // 每项目单工作树（避免同项目合并）
    path: longPath + i,
    branch: 'feat/' + i,
    hostId: 'ssh:build',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
  }))
  const projects = Array.from({ length: 5 }, (_, i) => ({
    id: 'p' + i,
    name: 'project-' + i,
    kind: 'git',
    hostId: 'local',
    path: 'C:\\no-such-dir\\p' + i
  }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: many, truncated: false },
      'project.list': { projects, truncated: false },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 450)
  const oversized = worker.posts.filter((p) => p.event === 'cards.oversized')
  assert.ok(oversized.length >= 1)
  assert.equal((oversized[0].payload as { cards: number }).cards, 450)
  assert.ok(!worker.posts.some((p) => p.event === 'cards.changed'))
  await worker.deactivate()
})

test('#7: 停用后放行的在途构建不写回、不推送，不污染新激活', async () => {
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        started!()
        await gate
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker1 = await mountWorker(main, { host })
  const first = worker1.request('cards.get') // 构建卡在 gate 上
  await buildStarted
  worker1.deactivate() // 世代 +1；deactivate 还会结算在途构建（#7）——请求被拒绝而不是挂起
  const err1 = await first.catch((e: unknown) => e)
  assert.ok(err1 instanceof Error)
  assert.match(String((err1 as Error).message), /stopped/)
  release!() // 放行：runLoop 完成但结果被丢弃（世代过期），不写回不推送
  assert.ok(!worker1.posts.some((p) => p.event === 'cards.changed'))

  // 新激活：模块级 last 没被 worker1 的旧数据污染。
  const worker2 = await mountWorker(
    main,
    {
      host: mockHost({
        results: {
          'workspace.list': { workspaces: [], truncated: false },
          'project.list': { projects: [], truncated: false },
          'agents.list': noAgents
        }
      })
    }
  )
  const snap = await worker2.request('cards.get')
  assert.equal(snap.groups.length, 0)
  await worker2.deactivate()
})

test('#8: deactivate 结算去抖等待中的请求，不永久挂起', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    state: 'done',
    receivedAt: 1
  })
  const req = worker.request('cards.get', {}) // 返回去抖中的 pending（timer 未触发）
  worker.deactivate()
  const err = await req.catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  assert.match(String((err as Error).message), /stopped/)
  await worker.deactivate() // 幂等
})

test('#1: 超限守卫按 UTF-8 字节数计算（中文内容不被放行）', async () => {
  // 每卡名字 150 个汉字（150 单位、450 字节）+ 其余字段 ~90 单位：
  // 总单位数 ~108K < 200K，但 UTF-8 字节数 ~240K > 200K（若按单位数会放行）。
  // hostId 用非 local（跳过 git 读取），450 卡构建只需 ~0.5s。
  const many = Array.from({ length: 450 }, (_, i) => ({
    id: 'w' + i,
    kind: 'worktree',
    name: '工作区名称'.repeat(50) + i,
    projectId: 'p' + i, // 每项目单工作树（避免同项目合并）
    path: 'C:\\no-such-dir\\worktree-path-' + i,
    branch: 'feat/' + i,
    hostId: 'ssh:build',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
  }))
  const projects = Array.from({ length: 5 }, (_, i) => ({
    id: 'p' + i,
    name: '项目-' + i,
    kind: 'git',
    hostId: 'local',
    path: 'C:\\no-such-dir\\p' + i
  }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: many, truncated: false },
      'project.list': { projects, truncated: false },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 450)
  const oversized = worker.posts.filter((p) => p.event === 'cards.oversized')
  assert.ok(oversized.length >= 1)
  const bytes = (oversized[0].payload as { bytes: number }).bytes
  assert.ok(bytes > 200_000, `bytes=${bytes}`)
  assert.ok(!worker.posts.some((p) => p.event === 'cards.changed'))
  await worker.deactivate()
})

test('#2: host 调用超时不把整次构建卡死', async () => {
  main._setHostCallTimeoutMsForTest(150)
  try {
    // 调用要「慢但最终 settle」：永不 settle 会让测试 harness 的 idle 检查也永远等。
    const host = mockHost({
      results: {
        'workspace.list': () =>
          new Promise((resolve) => setTimeout(() => resolve({ workspaces: [], truncated: false }), 500)),
        'project.list': projectList,
        'agents.list': noAgents
      }
    })
    const worker = await mountWorker(main, { host })
    const err = await worker.request('cards.get', {}).catch((e: unknown) => e)
    assert.ok(err instanceof Error)
    assert.match(String((err as Error).message), /超时/)
    assert.ok(worker.posts.some((p) => p.event === 'cards.error'))
    await worker.deactivate()
  } finally {
    main._setHostCallTimeoutMsForTest(20_000)
  }
})

test('#3: 失效事件删除 git 缓存条目', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  // 4 个本地 worktree 入缓存（w5 是远程 host，跳过 git 不入缓存；w4 folder 被滤掉）。
  assert.equal(main._gitCacheSizeForTest(), 4)
  // emit 不等去抖计时器（只等事件处理完）：此刻条目已被删，重建还没跑。
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    state: 'done',
    receivedAt: 1
  })
  assert.equal(main._gitCacheSizeForTest(), 3) // w1 的条目已被删除
  // 等去抖后的重建收尾，避免测试结束时还有在途计时器。
  const snap = await worker.request('cards.get', {})
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 5)
  await worker.deactivate()
})

test('#4: 过期世代的失败不清新会话的 last、不发虚假 cards.error', async () => {
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host1 = mockHost({
    results: {
      'workspace.list': async () => {
        started!()
        await gate
        throw hostError('action_failed', 'old boom')
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker1 = await mountWorker(main, { host: host1 })
  const req1 = worker1.request('cards.get') // 构建卡在 gate 上
  await buildStarted
  // 先挂拒绝处理器（deactivate 会结算在途构建），避免未处理拒绝。
  const err1Promise = req1.catch((e: unknown) => e)
  worker1.deactivate() // 世代 +1

  // 新激活并成功建立 last。
  const worker2 = await mountWorker(main, {
    host: mockHost({
      results: {
        'workspace.list': { workspaces: [wsList.workspaces[0]], truncated: false },
        'project.list': projectList,
        'agents.list': noAgents
      }
    })
  })
  const snap2 = await worker2.request('cards.get')
  assert.equal(snap2.groups.flatMap((g) => g.cards).length, 1)

  // 放行 worker1 的失败构建：过期世代的失败只 reject，不清 last、不发错误。
  release!()
  const err1 = await err1Promise
  assert.ok(err1 instanceof Error)
  assert.ok(!worker1.posts.some((p) => p.event === 'cards.error'))

  // worker2 的 last 未被清：第二次 cards.get 直接命中缓存，不重建。
  const callsBefore = worker2.host.callsOf('workspace.list').length
  const snap2b = await worker2.request('cards.get')
  assert.equal(worker2.host.callsOf('workspace.list').length, callsBefore)
  assert.equal(snap2b.groups.flatMap((g) => g.cards).length, 1)
  await worker1.deactivate()
  await worker2.deactivate()
})

test('#5/#11: project.list 失败降级为 warnings，不触发清空面板', async () => {
  const host = mockHost({
    results: {
      'workspace.list': wsList, // 含 w4 folder（projectId p4）
      'project.list': () => {
        throw hostError('action_failed', 'projects boom')
      },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  assert.ok(snap.warnings.some((w) => w.includes('项目列表')), JSON.stringify(snap.warnings))
  assert.ok(snap.warnings.some((w) => w.includes('folder')), JSON.stringify(snap.warnings))
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 5) // worktree 卡片仍在
  assert.ok(!worker.posts.some((p) => p.event === 'cards.error'))
  await worker.deactivate()
})

test('#7: deactivate 结算计时器已触发、构建在途的请求', async () => {
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        started!()
        await gate
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const req = worker.request('cards.get', {}) // timer 已触发，构建卡在 gate 上
  await buildStarted
  worker.deactivate()
  const err = await req.catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  assert.match(String((err as Error).message), /stopped/)
  release!() // 放行，避免泄漏
  await worker.deactivate()
})

test('#9: workspaceListId 被复用时的旧映射清理', async () => {
  const seen: Record<string, unknown>[] = []
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': (params: unknown) => {
        seen.push(params as Record<string, unknown>)
        return noAgents
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('workspace.created', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    kind: 'worktree',
    path: 'C:\\x',
    branch: 'b'
  })
  // host 复用 w1 这个 listId 给新工作区 ws-9。
  await worker.emit('workspace.created', {
    workspaceId: 'ws-9',
    workspaceListId: 'w1',
    kind: 'worktree',
    path: 'C:\\y',
    branch: 'c'
  })
  await worker.request('cards.get', {})
  assert.ok(seen.some((p) => p.workspaceId === 'ws-9'), JSON.stringify(seen))
  assert.ok(!seen.some((p) => p.workspaceId === 'ws-1'), JSON.stringify(seen))
  await worker.deactivate()
})

test('#14: 刷新强制一轮新构建，不走 pending', async () => {
  // 事件触发一个去抖中的 pending（400ms 后才构建）；刷新应立即发起自己的构建。
  // 判别：刷新若复用 pending，会等到 400ms 后的事件构建（calls=2 → 2 个工作区）；
  // 强制新构建则立即拿到自己的结果（calls=1 → 1 个工作区）。
  let calls = 0
  const host = mockHost({
    results: {
      'workspace.list': () => {
        calls++
        return {
          workspaces: calls === 1 ? [wsList.workspaces[0]] : [wsList.workspaces[0], wsList.workspaces[3]],
          truncated: false
        }
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('cards.setMode', { mode: 'all' }) // 全量模式：calls=1（1 个工作区）
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p1',
    state: 'done',
    receivedAt: 1
  })
  const refreshSnap = await worker.request('cards.refresh')
  assert.equal(refreshSnap.groups.flatMap((g) => g.cards).length, 2) // 刷新的新构建（calls=2）
  assert.equal(calls, 2)
  // 等事件触发的同步收尾（400ms 后按自己的计划构建，calls=3），避免测试结束时还有在途计时器。
  const pendingSnap = await worker.request('cards.get', {})
  assert.equal(pendingSnap.groups.flatMap((g) => g.cards).length, 2)
  assert.equal(calls, 3)
  await worker.deactivate()
})

test('只看本次：聚焦 + working/permission + unread 的工作区，done/inactive 隐藏', async () => {
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  // 记住 w3（ws-3）映射并聚焦它：w3 是 inactive 非 unread，只有聚焦才显示。
  await worker.emit('workspace.created', {
    workspaceId: 'ws-3',
    workspaceListId: 'w3',
    kind: 'worktree',
    path: 'C:\no-such-dir\web-cleanup',
    branch: 'main'
  })
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-3', branch: 'main', displayName: 'web-清理', terminals: [] }
  })
  const snap = await worker.request('cards.get', {})
  assert.equal(snap.mode, 'focus')
  const ids = snap.groups.flatMap((g) => g.cards).map((c) => c.workspaceId).sort()
  // w1 working、w6 permission、w5 working(ssh)、w3 聚焦；w2 done 隐藏。
  assert.deepEqual(ids, ['w1', 'w3', 'w5', 'w6'])
  await worker.deactivate()
})

test('只看本次：unread 的 inactive 工作区也显示', async () => {
  const rows = [
    wsList.workspaces[2], // w3 inactive 非 unread
    {
      id: 'w8',
      kind: 'worktree',
      name: 'web-未读',
      projectId: 'p1',
      path: 'C:\no-such-dir\web-unread',
      branch: 'main',
      hostId: 'local',
      status: { state: 'inactive', unread: true, terminalCount: 0, lastActivityAt: null }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  const ids = snap.groups.flatMap((g) => g.cards).map((c) => c.workspaceId)
  assert.deepEqual(ids, ['w8']) // 只有 unread 的 w8；w3（inactive 非 unread、无聚焦）隐藏
  await worker.deactivate()
})

test('聚焦映射缺失时用 workspace.readContext 兜底匹配', async () => {
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': noAgents,
      'workspace.readContext': { workspaceId: 'ws-x', branch: 'main', displayName: 'web-清理', terminals: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  // 只发 workspace.changed（无 created 事件 → 映射表里没有 ws-x）。
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-x', branch: 'main', displayName: 'web-清理', terminals: [] }
  })
  const snap = await worker.request('cards.get', {})
  assert.ok(cardOf(snap, 'w3')) // inactive 的 w3 经 readContext 兜底匹配后显示
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('聚焦变化后重读，面板跟随', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.emit('workspace.created', {
    workspaceId: 'ws-2',
    workspaceListId: 'w2',
    kind: 'worktree',
    path: 'C:\no-such-dir\api',
    branch: 'feat/x'
  })
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-2', branch: 'feat/x', displayName: 'api-任务卡片', terminals: [] }
  })
  const snap1 = await worker.request('cards.get', {})
  assert.ok(cardOf(snap1, 'w2')) // done 的 w2 因聚焦而显示

  await worker.emit('workspace.created', {
    workspaceId: 'ws-3',
    workspaceListId: 'w3',
    kind: 'worktree',
    path: 'C:\no-such-dir\web-cleanup',
    branch: 'main'
  })
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-3', branch: 'main', displayName: 'web-清理', terminals: [] }
  })
  const snap2 = await worker.request('cards.get', {})
  assert.equal(cardOf(snap2, 'w2'), undefined) // 焦点移走，w2 恢复隐藏
  assert.ok(cardOf(snap2, 'w3'))
  await worker.deactivate()
})

test('setMode 切换显示范围并按新范围重读', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  const focus = await worker.request('cards.get', {})
  assert.equal(focus.mode, 'focus')
  // 无聚焦事件 → 纯状态过滤：w1(working)、w6(permission)、w5(working ssh)。
  assert.equal(focus.groups.flatMap((g) => g.cards).length, 3)

  const all = await worker.request('cards.setMode', { mode: 'all' })
  assert.equal(all.mode, 'all')
  assert.equal(all.groups.flatMap((g) => g.cards).length, 5)

  const focus2 = await worker.request('cards.setMode', { mode: 'focus' })
  assert.equal(focus2.mode, 'focus')
  assert.equal(focus2.groups.flatMap((g) => g.cards).length, 3)
  await worker.deactivate()
})

test('#1: freshBuild 失败统一清 last 并发 cards.error，恢复后重建', async () => {
  let fail = true
  const host = mockHost({
    results: {
      'workspace.list': () => {
        if (fail) throw hostError('action_failed', 'boom')
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const err = await worker.request('cards.refresh').catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  assert.ok(worker.posts.some((p) => p.event === 'cards.error'))
  fail = false
  const snap = await worker.request('cards.refresh') // last 已失效：重建
  assert.equal(snap.groups.flatMap((g) => g.cards).length, 3) // focus 过滤（无聚焦）：w1/w6/w5
  await worker.deactivate()
})

test('#2: 在途事件构建不阻塞刷新，刷新结果写入 last', async () => {
  // mountWorker 的请求桥接串行：在途构建（gate）时发 refresh 会排队等它空闲，
  // 因此「后开始者覆盖先完成者」的并行竞争无法端到端构造；真实并行的序列号保护
  // （buildSeq：只有最新序列的构建能写 last / 推送）由代码审查保障，这里验证排队后行为正确。
  let calls = 0
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        calls++
        if (calls === 1) {
          // 事件构建（400ms 去抖后）卡 gate；refresh 的构建（calls=2）在它完成后执行。
          started!()
          await gate
        }
        return {
          workspaces: calls === 1 ? [wsList.workspaces[0]] : [wsList.workspaces[0], wsList.workspaces[3]],
          truncated: false
        }
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p',
    state: 'working',
    receivedAt: 1
  })
  await buildStarted // 事件构建 A 开始，卡 gate
  const refreshPromise = worker.request('cards.refresh') // 桥接排队：等 A 空闲
  release!() // 放行 A
  const refreshSnap = await refreshPromise
  assert.equal(refreshSnap.groups.flatMap((g) => g.cards).length, 2) // 刷新自己的构建（calls=2）
  const after = await worker.request('cards.get', {})
  assert.equal(after.groups.flatMap((g) => g.cards).length, 2) // last 是刷新的结果
  await worker.deactivate()
})

test('#6: workspace.changed 只失效聚焦工作区缓存，不清全部', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  assert.equal(main._gitCacheSizeForTest(), 4)
  await worker.emit('workspace.created', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    kind: 'worktree',
    path: 'C:\\no-such-dir\\web',
    branch: 'feat/x'
  })
  assert.equal(main._gitCacheSizeForTest(), 3) // created 失效 w1
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-1', branch: 'feat/x', displayName: 'web-任务卡片', terminals: [] }
  })
  // 聚焦映射存在 → 只失效 w1（已经是删过的）；若误全清会变 0。
  assert.equal(main._gitCacheSizeForTest(), 3)
  await worker.request('cards.get', {})
  await worker.deactivate()
})

test('#7: agent 状态非 done 时不清 git 缓存', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  assert.equal(main._gitCacheSizeForTest(), 4)
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    paneKey: 'p',
    state: 'working',
    receivedAt: 1
  })
  assert.equal(main._gitCacheSizeForTest(), 4) // 缓存保留（重读但不清）
  await worker.request('cards.get', {})
  await worker.deactivate()
})

test('#8: deactivate 结算在途 freshBuild 请求', async () => {
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const buildStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        started!()
        await gate
        return wsList
      },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const req = worker.request('cards.refresh') // freshBuild 卡 gate
  await buildStarted
  const settled = req.catch((e: unknown) => e) // 先挂处理器
  worker.deactivate()
  const err = await settled
  assert.ok(err instanceof Error)
  assert.match(String((err as Error).message), /stopped/)
  release!()
  await worker.deactivate()
})

test('#9: readContext 失败时进 warnings', async () => {
  const host = mockHost({
    results: {
      'workspace.list': wsList,
      'project.list': projectList,
      'agents.list': noAgents,
      'workspace.readContext': () => {
        throw hostError('action_failed', 'ctx boom')
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'ws-x', branch: 'main', displayName: 'web-清理', terminals: [] }
  })
  const snap = await worker.request('cards.get', {})
  assert.ok(snap.warnings.some((w) => w.includes('聚焦')), JSON.stringify(snap.warnings))
  await worker.deactivate()
})

test('#12: runLoop 上限返回时遗留的事件由下一次触发重建', async () => {
  let calls = 0
  const gates: (() => void)[] = []
  const host = mockHost({
    results: {
      'workspace.list': async () => {
        calls++
        if (calls <= 4) await new Promise<void>((resolve) => (gates[calls - 1] = resolve))
        return { workspaces: [], truncated: false }
      },
      'project.list': { projects: [], truncated: false },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const first = worker.request('cards.get', {})
  await waitForGate(gates, 0)
  // 构建 1/2 期间都发事件（dirty）。
  for (let i = 0; i < 2; i++) {
    void worker
      .emit('agent.status.changed', {
        workspaceId: 'ws-x',
        workspaceListId: 'w-x',
        paneKey: 'p',
        state: 'done',
        receivedAt: i + 1
      })
      .catch(() => {})
    gates[i]()
    await waitForGate(gates, i + 1)
  }
  // 第 3 次构建期间再发一个事件，然后放行：达到上限强制返回，dirty 保留为 pendingRebuild。
  void worker
    .emit('agent.status.changed', {
      workspaceId: 'ws-x',
      workspaceListId: 'w-x',
      paneKey: 'p',
      state: 'done',
      receivedAt: 3
    })
    .catch(() => {})
  gates[2]()
  await first
  assert.equal(calls, 3)
  // 下一次触发（cards.get）立即重建，把遗留事件带出。
  const next = worker.request('cards.get', {})
  await waitForGate(gates, 3)
  gates[3]()
  await next
  assert.equal(calls, 4)
  await worker.deactivate()
})

test('#13: 同一 workspaceId 重登记新 listId 时清理旧反向条目', async () => {
  const seen: Record<string, unknown>[] = []
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [wsList.workspaces[0], { ...wsList.workspaces[2], id: 'w9', name: 'web-新' }],
        truncated: false
      },
      'project.list': projectList,
      'agents.list': (params: unknown) => {
        seen.push(params as Record<string, unknown>)
        return noAgents
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('cards.setMode', { mode: 'all' }) // 全量：w9（inactive）也要参与构建
  await worker.emit('workspace.created', {
    workspaceId: 'ws-1',
    workspaceListId: 'w1',
    kind: 'worktree',
    path: 'C:\\x',
    branch: 'b'
  })
  // 同一 workspaceId 重登记新 listId（w9）。
  await worker.emit('workspace.created', {
    workspaceId: 'ws-1',
    workspaceListId: 'w9',
    kind: 'worktree',
    path: 'C:\\y',
    branch: 'c'
  })
  await worker.request('cards.get', {})
  assert.ok(seen.some((p) => p.workspaceId === 'ws-1')) // w9 行 → 映射的 ws-1
  assert.ok(seen.some((p) => p.workspaceId === 'w1')) // w1 行 → 旧反向条目已清，用行 id 兜底
  await worker.deactivate()
})

test('#14: 请求响应超限时快照带 oversizedBytes', async () => {
  const longName = 'workspace-name-' + 'very-long-workspace-name-'.repeat(12)
  const longPath = 'C:\\no-such-dir\\' + 'very-long-worktree-path-'.repeat(10)
  const many = Array.from({ length: 450 }, (_, i) => ({
    id: 'w' + i,
    kind: 'worktree',
    name: longName + i,
    projectId: 'p' + i, // 每项目单工作树（避免同项目合并）
    path: longPath + i,
    branch: 'feat/' + i,
    hostId: 'ssh:build',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
  }))
  const projects = Array.from({ length: 5 }, (_, i) => ({
    id: 'p' + i,
    name: 'project-' + i,
    kind: 'git',
    hostId: 'local',
    path: 'C:\\no-such-dir\\p' + i
  }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: many, truncated: false },
      'project.list': { projects, truncated: false },
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  assert.ok(snap.oversizedBytes !== null)
  assert.ok(snap.oversizedBytes! > 200_000)
  await worker.deactivate()
})

test('release.check：未知工作区拒绝', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  const err = await worker
    .request('release.check', { workspaceId: 'nope', rules: DEFAULT_RELEASE_RULES })
    .catch((e: unknown) => e)
  assert.ok(err instanceof Error)
  await worker.deactivate()
})

test('release.check：远程工作区返回不可用说明', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  const result = await worker.request('release.check', { workspaceId: 'w5', rules: DEFAULT_RELEASE_RULES })
  assert.ok(result.errors.some((e) => e.includes('远程工作区')), JSON.stringify(result.errors))
  await worker.deactivate()
})

test('release.check：git 全部失败时 errors 可见且不缓存', async () => {
  const worker = await mountWorker(main, { host: hostWith() })
  await worker.request('cards.setMode', { mode: 'all' })
  const result = await worker.request('release.check', { workspaceId: 'w1', rules: DEFAULT_RELEASE_RULES })
  assert.ok(result.errors.length > 0) // 假路径：git 命令全失败
  assert.equal(main._releaseCacheSizeForTest(), 0) // 失败不缓存，下次展开重试
  await worker.deactivate()
})

test('release.check：真实仓库端到端 + 成功结果缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrc-wk-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    // remote url 用不可解析的本地路径：不触发 ls-remote 网络，但 remote.origin.url 存在。
    execFileSync('git', ['remote', 'add', 'origin', 'localhost'], { cwd: dir })
    writeFileSync(join(dir, '.env'), 'A=1\n')
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir })
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    execFileSync('git', ['checkout', '-q', '-b', 'dev'], { cwd: dir })
    const devSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: dir })
    writeFileSync(join(dir, '.env'), 'A=1\nB=feat\n')
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'feat env'], { cwd: dir })
    const featSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    execFileSync('git', ['update-ref', 'refs/remotes/origin/dev', devSha], { cwd: dir })
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', base], { cwd: dir })
    execFileSync('git', ['update-ref', 'refs/remotes/origin/feat', featSha], { cwd: dir })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'w1',
              kind: 'worktree',
              name: 'web',
              projectId: 'p1',
              path: dir,
              branch: 'feat',
              hostId: 'local',
              status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 0 }
            }
          ],
          truncated: false
        },
        'project.list': {
          projects: [{ id: 'p1', name: 'web', kind: 'git', hostId: 'local', path: dir }],
          truncated: false
        },
        'agents.list': { agents: [] }
      }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('cards.setMode', { mode: 'all' })
    const result = await worker.request('release.check', { workspaceId: 'w1', rules: DEFAULT_RELEASE_RULES })
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
    assert.equal(result.remoteSync?.status, 'synced') // feat == origin/feat
    assert.deepEqual(result.configChanges?.map((c) => c.file), ['.env'])
    assert.equal(result.mergeStates.find((m) => m.target === 'dev')?.state, 'not-merged')
    assert.ok(main._releaseCacheSizeForTest() === 1)
    // 再次请求：缓存命中（checkedAt 不变，不重跑 git）。
    const again = await worker.request('release.check', { workspaceId: 'w1', rules: DEFAULT_RELEASE_RULES })
    assert.equal(again.checkedAt, result.checkedAt)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release.check：缓存键含规则指纹，规则变化重新检查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrc-wk2-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'origin', 'localhost'], { cwd: dir })
    writeFileSync(join(dir, '.env'), 'A=1\n')
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir })
    execFileSync('git', ['checkout', '-q', '-b', 'dev'], { cwd: dir })
    const devSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    execFileSync('git', ['update-ref', 'refs/remotes/origin/dev', devSha], { cwd: dir })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'w1',
              kind: 'worktree',
              name: 'web',
              projectId: 'p1',
              path: dir,
              branch: 'dev',
              hostId: 'local',
              status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 0 }
            }
          ],
          truncated: false
        },
        'project.list': {
          projects: [{ id: 'p1', name: 'web', kind: 'git', hostId: 'local', path: dir }],
          truncated: false
        },
        'agents.list': { agents: [] }
      }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('cards.setMode', { mode: 'all' })
    const r1 = await worker.request('release.check', { workspaceId: 'w1', rules: DEFAULT_RELEASE_RULES })
    assert.equal(r1.errors.length, 0, JSON.stringify(r1.errors))
    assert.equal(main._releaseCacheSizeForTest(), 1)
    // 规则变化 → 新指纹 → 重新检查（不返回旧规则的缓存结果）。
    const r2 = await worker.request('release.check', {
      workspaceId: 'w1',
      rules: { ...DEFAULT_RELEASE_RULES, targetBranches: ['dev', 'test', 'prod'] }
    })
    assert.equal(main._releaseCacheSizeForTest(), 2)
    assert.ok(r2.checkedAt >= r1.checkedAt)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release.check：workspace.removed 清发布检查缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrc-wk3-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'origin', 'localhost'], { cwd: dir })
    writeFileSync(join(dir, '.env'), 'A=1\n')
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir })
    execFileSync('git', ['checkout', '-q', '-b', 'dev'], { cwd: dir })
    const devSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    execFileSync('git', ['update-ref', 'refs/remotes/origin/dev', devSha], { cwd: dir })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'w1',
              kind: 'worktree',
              name: 'web',
              projectId: 'p1',
              path: dir,
              branch: 'dev',
              hostId: 'local',
              status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 0 }
            }
          ],
          truncated: false
        },
        'project.list': {
          projects: [{ id: 'p1', name: 'web', kind: 'git', hostId: 'local', path: dir }],
          truncated: false
        },
        'agents.list': { agents: [] }
      }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('cards.setMode', { mode: 'all' })
    const r1 = await worker.request('release.check', { workspaceId: 'w1', rules: DEFAULT_RELEASE_RULES })
    assert.equal(r1.errors.length, 0, JSON.stringify(r1.errors))
    assert.equal(main._releaseCacheSizeForTest(), 1)
    await worker.emit('workspace.removed', {
      workspaceId: 'ws-1',
      workspaceListId: 'w1',
      kind: 'worktree',
      path: dir
    })
    assert.equal(main._releaseCacheSizeForTest(), 0)
    await worker.request('cards.get', {}) // 等 removed 触发的重读收尾
    await worker.deactivate()
    // Windows：等可能的在途 git 子进程退出（文件锁）再删目录。
    await new Promise((resolve) => setTimeout(resolve, 600))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('focus 过滤：active 与仅开终端（terminalCount>0）的工作区不显示（主人实测 bug 1）', async () => {
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'main',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-active',
      ...base,
      projectId: 'p1',
      name: 'web-活跃',
      status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: null }
    },
    {
      id: 'w-term',
      ...base,
      projectId: 'p2',
      name: 'web-有终端',
      status: { state: 'inactive', unread: false, terminalCount: 3, lastActivityAt: null }
    },
    {
      id: 'w-unread',
      ...base,
      projectId: 'p3',
      name: 'web-未读',
      status: { state: 'inactive', unread: true, terminalCount: 1, lastActivityAt: null }
    },
    {
      id: 'w-working',
      ...base,
      projectId: 'p4',
      name: 'web-干活',
      status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: null }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  const ids = snap.groups.flatMap((g) => g.cards).map((c) => c.workspaceId).sort()
  // 只有 working 与 unread 显示；active/仅开终端（无工作 agent）隐藏。
  assert.deepEqual(ids, ['w-unread', 'w-working'])
  await worker.deactivate()
})

test('deriveStatus：无工作 agent + 终端开着 + state active 不显示「进行中」（主人实测 bug 2）', async () => {
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'w-act',
            kind: 'worktree',
            name: 'repo-主仓库',
            projectId: 'p1',
            path: 'C:/no-such-dir/repo',
            branch: 'master',
            hostId: 'local',
            status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null }
          }
        ],
        truncated: false
      },
      'project.list': projectList,
      'agents.list': { agents: [] } // 无 agent
    }
  })
  const worker = await mountWorker(main, { host })
  // 全部模式看状态：active + 无 agent → 空闲（不是进行中）。
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  const card = snap.groups.flatMap((g) => g.cards)[0]
  assert.equal(card.status, 'idle')
  assert.equal(card.needsHuman, false)
  await worker.deactivate()
})

test('只看本次：最近活动窗口内的工作区显示，窗口外与无活动隐藏', async () => {
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'main',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-recent',
      ...base,
      projectId: 'p1',
      name: 'web-近期活跃',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    },
    {
      id: 'w-old',
      ...base,
      projectId: 'p2',
      name: 'web-久未活动',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 20 * 3600_000 }
    },
    {
      id: 'w-null',
      ...base,
      projectId: 'p3',
      name: 'web-无活动',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  const ids = snap.groups.flatMap((g) => g.cards).map((c) => c.workspaceId)
  assert.deepEqual(ids, ['w-recent']) // 默认窗口 12h：1s 前显示，20h 前与无活动隐藏
  await worker.deactivate()
})

test('只看本次：活动窗口设置生效（小时数可调）', async () => {
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'main',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-2h',
      ...base,
      name: 'web-两小时前',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 2 * 3600_000 }
    },
    {
      id: 'w-20h',
      ...base,
      projectId: 'p2',
      name: 'web-二十小时前',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 20 * 3600_000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap1 = await worker.request('cards.get', {}) // 默认窗口 12h
  assert.deepEqual(snap1.groups.flatMap((g) => g.cards).map((c) => c.workspaceId), ['w-2h'])
  // 窗口设为 1h：2h 前的也不显示（窗口变化强制重读）。
  const snap2 = await worker.request('cards.get', { activityWindowHours: 1 })
  assert.deepEqual(snap2.groups.flatMap((g) => g.cards).map((c) => c.workspaceId), [])
  // 窗口设回 24h：两者都显示。
  const snap3 = await worker.request('cards.get', { activityWindowHours: 24 })
  assert.deepEqual(snap3.groups.flatMap((g) => g.cards).map((c) => c.workspaceId).sort(), ['w-20h', 'w-2h'])
  await worker.deactivate()
})

test('只看本次：窗口与 working/unread/聚焦是并集', async () => {
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'main',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-working-old',
      ...base,
      projectId: 'p1',
      name: 'web-干活但久未活动',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 30 * 3600_000 }
    },
    {
      id: 'w-unread-old',
      ...base,
      projectId: 'p2',
      name: 'web-未读但久未活动',
      status: { state: 'inactive', unread: true, terminalCount: 0, lastActivityAt: now - 30 * 3600_000 }
    },
    {
      id: 'w-recent',
      ...base,
      projectId: 'p3',
      name: 'web-近期活跃',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.get', {})
  const ids = snap.groups.flatMap((g) => g.cards).map((c) => c.workspaceId).sort()
  // working 与 unread 即使窗口外也显示；窗口内也显示——四类并集。
  assert.deepEqual(ids, ['w-recent', 'w-unread-old', 'w-working-old'])
  await worker.deactivate()
})

test('同项目多工作树合并：选创建时间最新的，其余折叠为计数', async () => {
  main._resetForTest() // 挂载前清空模块级状态，避免与前面测试的 last/pending/createdRegistry 互相污染
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'feat/a',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-new',
      ...base,
      name: 'web-新',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 10 * 3600_000 }
    },
    {
      id: 'w-mid',
      ...base,
      name: 'web-中',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 20 * 3600_000 }
    },
    {
      id: 'w-old',
      ...base,
      name: 'web-旧',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 30 * 3600_000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  // 创建时间登记：w-old 先创建、w-mid 后创建（最新）——事件时间优先于 lastActivityAt 回退。
  await worker.emit('workspace.created', {
    workspaceId: 'ws-old',
    workspaceListId: 'w-old',
    kind: 'worktree',
    path: 'C:/x',
    branch: 'feat/a'
  })
  await worker.emit('workspace.created', {
    workspaceId: 'ws-mid',
    workspaceListId: 'w-mid',
    kind: 'worktree',
    path: 'C:/x',
    branch: 'feat/a'
  })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  const cards = snap.groups.flatMap((g) => g.cards)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].workspaceId, 'w-mid') // 创建时间最新
  assert.equal(cards[0].foldedCount, 2) // 其余两个折叠
  await worker.deactivate()
})

test('合并回退：无创建登记时按 lastActivityAt，极端按路径稳定', async () => {
  main._resetForTest() // 挂载前清空模块级状态，避免与前面测试的 last/pending/createdRegistry 互相污染
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'feat/a',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-new',
      ...base,
      name: 'web-新',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 3600_000 }
    },
    {
      id: 'w-old',
      ...base,
      name: 'web-旧',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 2 * 3600_000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  // 无 created 事件：回退 lastActivityAt，近者胜。
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  const cards = snap.groups.flatMap((g) => g.cards)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].workspaceId, 'w-new')
  assert.equal(cards[0].foldedCount, 1)
  await worker.deactivate()
})

test('合并：不同项目不合并、projectId 为 null 自成一组', async () => {
  main._resetForTest() // 挂载前清空模块级状态，避免与前面测试的 last/pending/createdRegistry 互相污染
  const now = Date.now()
  const rows = [
    {
      id: 'w1',
      kind: 'worktree',
      projectId: 'p1',
      name: 'web-一',
      path: 'C:/no-such-dir/a',
      branch: 'feat/a',
      hostId: 'local',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    },
    {
      id: 'w2',
      kind: 'worktree',
      projectId: 'p2',
      name: 'web-二',
      path: 'C:/no-such-dir/b',
      branch: 'feat/b',
      hostId: 'local',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    },
    {
      id: 'w-null',
      kind: 'worktree',
      projectId: null,
      name: 'web-无项目',
      path: 'C:/no-such-dir/c',
      branch: 'feat/c',
      hostId: 'local',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('cards.setMode', { mode: 'all' })
  const cards = snap.groups.flatMap((g) => g.cards)
  assert.equal(cards.length, 3)
  assert.ok(cards.every((c) => c.foldedCount === 0))
  await worker.deactivate()
})

test('合并：focus 模式任一工作树命中过滤即显示项目，卡片为最新创建的', async () => {
  main._resetForTest() // 挂载前清空模块级状态，避免与前面测试的 last/pending/createdRegistry 互相污染
  const now = Date.now()
  const base = {
    kind: 'worktree',
    projectId: 'p1',
    path: 'C:/no-such-dir/x',
    branch: 'feat/a',
    hostId: 'local'
  }
  const rows = [
    {
      id: 'w-latest',
      ...base,
      name: 'web-最新',
      status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 30 * 3600_000 }
    },
    {
      id: 'w-working',
      ...base,
      name: 'web-干活',
      status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 1000 }
    }
  ]
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: rows, truncated: false },
      'project.list': projectList,
      'agents.list': noAgents
    }
  })
  const worker = await mountWorker(main, { host })
  // 登记创建时间：w-latest 最新创建（在 w-working 之后创建）。
  await worker.emit('workspace.created', {
    workspaceId: 'ws-working',
    workspaceListId: 'w-working',
    kind: 'worktree',
    path: 'C:/x',
    branch: 'feat/a'
  })
  await worker.emit('workspace.created', {
    workspaceId: 'ws-latest',
    workspaceListId: 'w-latest',
    kind: 'worktree',
    path: 'C:/x',
    branch: 'feat/a'
  })
  const snap = await worker.request('cards.get', {}) // focus 模式
  const cards = snap.groups.flatMap((g) => g.cards)
  assert.equal(cards.length, 1)
  // w-working 命中过滤使项目可见，但卡片内容 = 最新创建的 w-latest。
  assert.equal(cards[0].workspaceId, 'w-latest')
  assert.equal(cards[0].foldedCount, 1)
  await worker.deactivate()
})
