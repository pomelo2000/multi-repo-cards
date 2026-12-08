// `orca plugin check .` 每个 scenario 用全新 host + worker 渲染一次面板。
// 场景数据只到 check 的替身 host，不会碰到真实工作区；git 读的是场景里的假路径（读不到，
// 仓库地址显示 —）。agents.list 的结果可以是参数函数，按 workspaceId 区分 agent。
import { defineCheck } from 'orca/testing'
import type { AgentRow } from './types'

const now = Date.now()

// 每个仓库一组 agent：w1 在干活且带已派发任务；w2 已完成；w3 无 agent；
// w4 两个 agent（一个受阻、一个在干活）；w6 无 agent 等批准；w7 远程 host。
const agentsByWs: Record<string, AgentRow[]> = {
  w1: [
    {
      terminalId: 't1',
      title: 'Claude',
      agent: 'claude',
      state: 'working',
      stateStartedAt: now - 60_000,
      task: { title: '多仓库任务卡片开发' }
    }
  ],
  w2: [
    {
      terminalId: 't2',
      title: 'Claude',
      agent: 'claude',
      state: 'done',
      stateStartedAt: now - 300_000,
      task: { title: '多仓库任务卡片开发' }
    }
  ],
  w3: [],
  w4: [
    {
      terminalId: 't4a',
      title: 'Claude',
      agent: 'claude',
      state: 'blocked',
      stateStartedAt: now - 120_000,
      task: { title: '登录页改版' }
    },
    {
      terminalId: 't4b',
      title: 'Claude',
      agent: 'claude',
      state: 'working',
      stateStartedAt: now - 30_000,
      task: { title: '登录页改版' }
    }
  ],
  w6: [],
  w7: [
    {
      terminalId: 't7',
      title: 'Claude',
      agent: 'claude',
      state: 'working',
      stateStartedAt: now - 90_000,
      task: { title: '多仓库任务卡片开发' }
    }
  ]
}

const workspaces = [
  {
    id: 'w1',
    kind: 'worktree',
    name: 'web-任务卡片',
    projectId: 'p1',
    path: 'C:\\repos\\web-portal',
    branch: 'feat/cards',
    hostId: 'local',
    status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now - 60_000 }
  },
  {
    id: 'w2',
    kind: 'worktree',
    name: 'api-任务卡片',
    projectId: 'p2',
    path: 'C:\\repos\\api-server',
    branch: 'feat/cards',
    hostId: 'local',
    status: { state: 'done', unread: false, terminalCount: 0, lastActivityAt: now - 300_000 }
  },
  {
    id: 'w3',
    kind: 'worktree',
    name: 'web-清理',
    projectId: 'p1',
    path: 'C:\\repos\\web-portal-cleanup',
    branch: 'main',
    hostId: 'local',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
  },
  {
    id: 'w4',
    kind: 'worktree',
    name: 'ui-登录页',
    projectId: 'p3',
    path: 'C:\\repos\\ui-kit',
    branch: 'feat/login',
    hostId: 'local',
    status: { state: 'permission', unread: true, terminalCount: 0, lastActivityAt: now - 120_000 }
  },
  {
    id: 'w6',
    kind: 'worktree',
    name: 'web-等批准',
    projectId: 'p1',
    path: 'C:\\repos\\web-approval',
    branch: 'feat/approve',
    hostId: 'local',
    status: { state: 'permission', unread: true, terminalCount: 0, lastActivityAt: null }
  },
  {
    id: 'w7',
    kind: 'worktree',
    name: 'api-远程',
    projectId: 'p2',
    path: '/remote/api',
    branch: 'feat/remote',
    hostId: 'ssh:build',
    status: { state: 'working', unread: false, terminalCount: 0, lastActivityAt: now - 90_000 }
  },
  // folder 工作区但项目不是 git：不应该出现卡片。
  {
    id: 'w5',
    kind: 'folder',
    name: '笔记',
    projectId: 'p4',
    path: 'C:\\notes',
    branch: 'main',
    hostId: null,
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
  }
]

const projects = [
  { id: 'p1', name: 'web-portal', kind: 'git', hostId: 'local', path: 'C:\\repos\\web-portal' },
  { id: 'p2', name: 'api-server', kind: 'git', hostId: 'local', path: 'C:\\repos\\api-server' },
  { id: 'p3', name: 'ui-kit', kind: 'git', hostId: 'local', path: 'C:\\repos\\ui-kit' },
  { id: 'p4', name: '笔记', kind: 'folder', hostId: null, path: 'C:\\notes' }
]

const hostResults = {
  'workspace.list': { workspaces, truncated: false },
  'project.list': { projects, truncated: false },
  'agents.list': ({ workspaceId }: { workspaceId: string }) => ({ agents: agentsByWs[workspaceId] ?? [] })
}

export default defineCheck({
  empty: {
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [], truncated: false },
      'agents.list': { agents: [] }
    }
  },
  // 只看本次（默认）：无聚焦事件 → 纯状态过滤，w2(done)/w3(inactive) 隐藏。
  // 任务跨多个仓库：按任务分组；含 permission（等批准）与远程 host 卡片。
  tasks: { results: hostResults },
  // 只看本次 + 聚焦 inactive 工作区（w3）：聚焦使 w3 显示。
  // 用 readContext 兜底路径（构建中的 host 调用会被 check 等待）；映射路径由 worker 测试覆盖。
  focus: {
    results: {
      ...hostResults,
      'workspace.readContext': { workspaceId: 'ws-x', branch: 'main', displayName: 'web-清理', terminals: [] }
    },
    events: [
      {
        event: 'workspace.changed',
        payload: { context: { workspaceId: 'ws-x', branch: 'main', displayName: 'web-清理', terminals: [] } }
      }
    ]
  },
  // 显示全部：持久化的 mode=all，所有工作区（含 done/inactive）都显示。
  all: {
    results: hostResults,
    persisted: { plugin: { mode: 'all' } }
  },
  // 没有 agent 任务信息：按项目分组。
  projects: {
    results: {
      ...hostResults,
      'agents.list': ({ workspaceId }: { workspaceId: string }) => ({
        agents: agentsByWs[workspaceId]?.map(({ task: _task, ...rest }) => rest) ?? []
      })
    }
  }
})
