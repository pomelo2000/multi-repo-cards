// 纯逻辑：状态推导与分组。不碰 host / git，便于单元测试。
import type { AgentRow, CardGroup, ProjectRow, RepoCard, RepoCardStatus, WorkspaceRow } from './types'
import type { GitInfo } from './git'

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p
}

/** 展示用的「负责 agent」：最活跃的（working > blocked/waiting > done）。 */
export function primaryAgent(agents: AgentRow[] | null): AgentRow | null {
  if (!agents || agents.length === 0) return null
  return (
    agents.find((a) => a.state === 'working') ??
    agents.find((a) => a.state === 'blocked' || a.state === 'waiting') ??
    agents[0]
  )
}

/**
 * 卡片状态（考虑工作区里全部 agent，而不是只看第一个）：
 * - PR 已开：git 确认该分支有开放 PR（merge ref 存在；优先展示，因为工作已完成、等审查）。
 * - 完成：workspace 状态 done，或全部 agent 都 done。
 * - 进行中：workspace working/active/permission（含等主人批准）、任一 agent 在干活
 *   （working/blocked/waiting）、或还有终端在跑。
 * - 未开始：其余（inactive、无 agent、无终端）。
 * needsHuman：workspace 状态 permission，或任一 agent blocked / waiting（需要人介入）。
 */
export function deriveStatus(
  ws: WorkspaceRow,
  agents: AgentRow[] | null,
  git: GitInfo
): { status: RepoCardStatus; needsHuman: boolean } {
  const st = ws.status?.state ?? null
  const states = agents?.map((a) => a.state) ?? []
  const needsHuman =
    st === 'permission' || states.includes('blocked') || states.includes('waiting')
  if (git.pr?.open) return { status: 'pr-open', needsHuman }
  if (st === 'done' || (states.length > 0 && states.every((s) => s === 'done'))) {
    return { status: 'done', needsHuman }
  }
  // 「进行中」只认实际在工作的 agent 或工作区状态 working/permission：
  // state 'active' 或开着终端（terminalCount>0）但没有任何 agent 在跑 → 空闲，不显示「进行中」。
  if (
    st === 'working' ||
    st === 'permission' ||
    states.some((s) => s === 'working' || s === 'blocked' || s === 'waiting')
  ) {
    return { status: 'working', needsHuman }
  }
  return { status: 'idle', needsHuman }
}

/** 把一行 workspace（加项目、agent、git 信息）变成一张卡片。 */
export function toCard(
  ws: WorkspaceRow,
  project: ProjectRow | null,
  agents: { agents: AgentRow[] } | null,
  git: GitInfo
): RepoCard {
  // 展示与分组都用同一个「主 agent」，避免显示一个 agent 的状态却归在另一个 agent 的任务下。
  const primary = primaryAgent(agents?.agents ?? null)
  const taskTitle = primary?.task?.title ?? null
  const projectName = project?.name ?? ws.name ?? baseName(ws.path)
  const status = deriveStatus(ws, agents?.agents ?? null, git)
  const hostId = ws.hostId ?? null
  return {
    workspaceId: ws.id,
    projectName,
    workspaceName: ws.name,
    remoteUrl: git.remoteUrl,
    path: ws.path,
    branch: git.branch ?? ws.branch,
    agent: primary
      ? { name: primary.agent ?? primary.title ?? null, state: primary.state, stateStartedAt: primary.stateStartedAt }
      : null,
    taskTitle,
    status: status.status,
    needsHuman: status.needsHuman,
    prNumber: git.pr?.number ?? null,
    prUrl: git.pr?.url ?? null,
    prChecked: git.prChecked,
    remoteHost: hostId !== 'local' && hostId !== null ? hostId : null,
    lastActivityAt: ws.status?.lastActivityAt ?? null,
    foldedCount: 0 // 合并计数由 buildSnapshot 按项目填充
  }
}

/** 按任务（agent 已派发任务）分组，其次按项目；组内按项目名、路径排序。 */
export function buildGroups(cards: RepoCard[]): CardGroup[] {
  const groups = new Map<string, CardGroup>()
  for (const card of cards) {
    const key = card.taskTitle ? `task:${card.taskTitle}` : `project:${card.projectName}`
    let group = groups.get(key)
    if (!group) {
      group = { key, kind: card.taskTitle ? 'task' : 'project', title: card.taskTitle ?? card.projectName, cards: [] }
      groups.set(key, group)
    }
    group.cards.push(card)
  }
  const all = [...groups.values()]
  all.sort((a, b) =>
    a.kind === b.kind
      ? a.title.localeCompare(b.title)
      : a.kind === 'task' && b.kind === 'project'
        ? -1
        : 1
  )
  for (const group of all) {
    group.cards.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.path.localeCompare(b.path))
  }
  return all
}
