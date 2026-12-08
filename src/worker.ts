// 插件 worker：读取 Orca 工作区 / 项目 / agent 状态，并从每个 worktree 的 git 读仓库地址与
// PR 信息，把结果整理成快照推给面板。事件（建/删工作区、agent 状态变化、焦点变化）触发
// 去抖后的重新读取；面板的「刷新」按钮强制一轮新构建（不走去抖/在途）。没有轮询。
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentRow, CardMode, CardsSnapshot, ProjectRow, ReleaseCheck, ReleaseRules, WorkspaceRow } from './types'
import { NO_GIT, readGitInfo, runGit, type GitInfo } from './git'
import { buildGroups, toCard } from './model'
import { runReleaseCheck } from './release'

const SYNC_DELAY = 400 // 事件去抖：相邻事件合并成一次全量重建
/** runLoop 每轮最多构建次数（初始 1 次 + 重跑）：事件持续到达时不至于永不返回。 */
const LOOP_MAX_BUILDS = 3
/** git 缓存 TTL：分支+HEAD 相同也不能永久复用旧的 ls-remote 结果。 */
const GIT_CACHE_TTL_MS = 60_000
/** git 读取超时占位（NO_GIT 类部分结果）的 TTL：比完整结果短，尽快重试（#3）。 */
const GIT_PLACEHOLDER_TTL_MS = 15_000
/** 单次 git 读取整体时限：慢/不可达的 origin 不拖住整个面板更新。 */
const GIT_READ_TIMEOUT_MS = 7_000
/** 缓存命中路径的 HEAD 重校验时限（本地命令，正常 <100ms）。 */
const HEAD_RECHECK_TIMEOUT_MS = 2_000
/** cards.changed 推送上限（worker post 上限 256 KiB，留余量给帧开销）。 */
const POST_MAX_BYTES = 200_000
/** host 调用统一超时：永不 settle 的调用不把整次构建卡死（测试可调小）。 */
let hostCallTimeoutMs = 20_000
export function _setHostCallTimeoutMsForTest(ms: number): void {
  hostCallTimeoutMs = ms
}

/** 测试专用：清空全部模块级状态（挂载新 worker 前调用），让每个测试从确定的状态开始。
 *  生产代码不调用；跨测试泄漏的 last/pending/createdRegistry 等会让测试相互干扰。 */
export function _resetForTest(): void {
  generation++
  buildSeq++
  gitEpoch++
  hostCallTimeoutMs = 20_000
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  last = null
  pending = null
  pendingReject = null
  inFlightRejects.clear()
  dirty = false
  pendingRebuild = false
  mode = 'focus'
  activityWindowMs = 12 * 3600_000
  gitCache.clear()
  listIdByWsId.clear()
  wsIdByListId.clear()
  createdRegistry.clear()
  focusedWsId = null
  releaseCache.clear()
}

// git 缓存按 workspace.list 的行 id（workspaceListId）索引。
const gitCache = new Map<
  string,
  { branch: string | null; headSha: string | null; git: GitInfo; at: number; placeholder: boolean }
>()
// 事件里的 workspaceId（Orca 内部 id 空间）与 workspace.list 行 id（workspaceListId，
// host API 1.7 起区分）是两个 id 空间，事件里经常两个都给；互查表把它们串起来。
const listIdByWsId = new Map<string, string>()
const wsIdByListId = new Map<string, string>()

let last: CardsSnapshot | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let pending: Promise<CardsSnapshot> | null = null
let pendingReject: ((err: unknown) => void) | null = null
/** 计时器已触发、构建在途时，保存 promise 的 reject 供 deactivate 结算（可多个并行）。 */
const inFlightRejects = new Set<(err: unknown) => void>()
/** 构建期间有新事件到达则置位：本次构建完成后重跑一遍，不丢变更。 */
let dirty = false
/** runLoop 达到迭代上限强制返回时，若期间有新事件则置位：下次任何触发立即重建（#12）。 */
let pendingRebuild = false
/** 世代：activate/deactivate 各递增一次，在途构建完成后发现世代过期就丢弃结果。 */
let generation = 0
/** 构建序列：每次构建开始递增；只有最新序列的构建能写 last / 推送（#2）。 */
let buildSeq = 0
/** git 缓存纪元：每次失效递增；在途 git 读取完成时若纪元变了则丢弃写入（写-删竞争）。 */
let gitEpoch = 0
/** 显示范围：默认只看本次（聚焦 + 活跃）；面板切换后按请求更新。 */
let mode: CardMode = 'focus'
/** 「最近活动窗口」：只看本次模式下 lastActivityAt 在此窗口内的工作区也显示（默认 12h）。 */
let activityWindowMs = 12 * 3600_000
/** 工作树创建时间登记表（workspaceListId → 事件接收时间戳）：同项目多工作树合并时选「最新创建」。
 *  持久化到插件 storage（重启不丢）；插件加载前已存在的工作树无登记 → 回退 lastActivityAt。 */
const createdRegistry = new Map<string, number>()
const CREATED_REGISTRY_KEY = 'createdRegistry'
/** 当前聚焦工作区的内部 workspaceId（workspace.changed 事件维护；订阅时先收到当前 context）。 */
let focusedWsId: string | null = null
/** 发布检查结果缓存（TTL 60s；失败结果不缓存，下次展开重试）。 */
const releaseCache = new Map<string, { result: ReleaseCheck; at: number }>()
const RELEASE_CACHE_TTL_MS = 60_000

function rememberIds(workspaceId: string | null | undefined, workspaceListId?: string | null): void {
  if (!workspaceId || !workspaceListId) return
  // 同一 workspaceId 重登记新 listId：清旧反向条目，避免残留把别的 workspace 的 agent 贴错卡（#13）。
  const prevListId = listIdByWsId.get(workspaceId)
  if (prevListId && prevListId !== workspaceListId) wsIdByListId.delete(prevListId)
  // workspaceListId 被 host 复用（旧工作区删除但映射漏清）：先清旧方向的映射，避免错配。
  const prevWsId = wsIdByListId.get(workspaceListId)
  if (prevWsId && prevWsId !== workspaceId) listIdByWsId.delete(prevWsId)
  listIdByWsId.set(workspaceId, workspaceListId)
  wsIdByListId.set(workspaceListId, workspaceId)
}

/**
 * 按事件给的（任意空间）id 让对应工作区的 git 缓存失效。
 * 解析不到行 id（老 host 事件缺 workspaceListId、或 workspace.changed 无 ids）时兜底全清。
 * 只动 gitCache，不动 id 互查表（表的清理只在 workspace.removed）。
 */
function invalidateGitCache(workspaceId?: string | null, workspaceListId?: string | null): void {
  const listId = workspaceListId ?? (workspaceId ? listIdByWsId.get(workspaceId) : undefined)
  if (listId) gitCache.delete(listId)
  else gitCache.clear()
  gitEpoch++
}

/** 工作区被删除：清掉它的 git 缓存与 id 映射。 */
function forgetWorkspace(workspaceId?: string | null, workspaceListId?: string | null): void {
  const listId = workspaceListId ?? (workspaceId ? listIdByWsId.get(workspaceId) : undefined)
  const wsId = workspaceId ?? (listId ? wsIdByListId.get(listId) : undefined)
  if (listId) {
    gitCache.delete(listId)
    wsIdByListId.delete(listId)
  }
  if (wsId) listIdByWsId.delete(wsId)
  gitEpoch++
}

/** host 调用统一超时：永不 settle 的调用不把整次构建卡死。 */
function withHostTimeout<T>(orca: OrcaWorkerApi, method: string, params: unknown, label: string): Promise<T> {
  const call = orca.host.call as (method: string, params?: unknown) => Promise<unknown>
  return Promise.race([
    call(method, params) as Promise<T>,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label}（${method}）超时（${hostCallTimeoutMs}ms）`)), hostCallTimeoutMs)
    )
  ])
}

/** 合并并发：正在同步就直接复用同一个 promise；去抖 delay 毫秒后真正跑。
 *  失败统一在这里处理（清 last + 发 cards.error，带世代校验），再 reject 给调用方。 */
function scheduleSync(orca: OrcaWorkerApi, delay: number): Promise<CardsSnapshot> {
  if (pending) return pending
  const promise = new Promise<CardsSnapshot>((resolve, reject) => {
    pendingReject = reject
    timer = setTimeout(() => {
      timer = null
      pendingReject = null
      const gen = generation
      inFlightRejects.add(reject)
      void runLoop(orca, gen).then(
        (snap) => {
          inFlightRejects.delete(reject)
          resolve(snap)
        },
        (err: unknown) => {
          inFlightRejects.delete(reject)
          try {
            if (gen === generation) handleSyncError(orca, err) // 过期世代的失败不污染新会话
          } catch {
            // 错误处理本身失败（post/log 异常）不阻塞 reject（#11）
          }
          reject(err)
        }
      )
    }, delay)
  })
  pending = promise
  void promise.then(
    () => {
      if (pending === promise) pending = null
    },
    () => {
      if (pending === promise) pending = null
    }
  )
  return promise
}

/** 一次构建 + 完成后若期间有新事件则再构建；最多 LOOP_MAX_BUILDS 次后强制返回（#12）。 */
async function runLoop(orca: OrcaWorkerApi, gen: number): Promise<CardsSnapshot> {
  let builds = 0
  while (true) {
    dirty = false
    const seq = ++buildSeq
    const snap = await buildSnapshot(orca)
    builds++
    // 过期（停用/重新激活）或被更新的构建（freshBuild 等）取代：丢弃结果，不写回不推送（#2）；
    // 被取代时构建期间到达的事件不丢——dirty 转 pendingRebuild，下次触发立即重建（#5）。
    if (gen !== generation || seq !== buildSeq) {
      if (dirty) pendingRebuild = true
      return snap
    }
    last = snap
    postSnapshot(orca, snap)
    if (!dirty || builds >= LOOP_MAX_BUILDS) {
      if (dirty) pendingRebuild = true // 上限内最后一轮的事件：留给下一次触发重建
      return snap
    }
  }
}

/** 强制一轮新构建（不走 pending：在途构建可能基于预清理的缓存或旧 mode）。
 *  失败统一走 handleSyncError（清 last + 发 cards.error），与事件路径一致（#1）。 */
async function freshBuild(orca: OrcaWorkerApi, clearGit: boolean): Promise<CardsSnapshot> {
  if (clearGit) {
    gitCache.clear()
    gitEpoch++
  }
  const gen = generation
  const seq = ++buildSeq
  return new Promise<CardsSnapshot>((resolve, reject) => {
    inFlightRejects.add(reject)
    void (async (): Promise<CardsSnapshot> => {
      try {
        const snap = await buildSnapshot(orca)
        if (gen !== generation || seq !== buildSeq) return snap // 过期/被取代：不写不推
        last = snap
        postSnapshot(orca, snap)
        return snap
      } catch (err) {
        if (gen === generation) handleSyncError(orca, err)
        throw err
      }
    })().then(
      (snap) => {
        inFlightRejects.delete(reject)
        resolve(snap)
      },
      (err: unknown) => {
        inFlightRejects.delete(reject)
        reject(err)
      }
    )
  })
}

function handleSyncError(orca: OrcaWorkerApi, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  // 失败要可见：旧快照失效，面板收到错误事件（等下一次成功重建后清除）。
  last = null
  orca.panels.post('cards.error', { message })
  orca.log(`multi-repo-cards: refresh failed: ${message}`)
}

/** 推送快照；超过 post 上限时不静默丢弃，改发 cards.oversized 让面板提示。
 *  用 UTF-8 字节数（Buffer.byteLength）而非 JSON.stringify 的 UTF-16 单位数。 */
function postSnapshot(orca: OrcaWorkerApi, snap: CardsSnapshot): void {
  const bytes = snapshotBytes(snap)
  if (bytes > POST_MAX_BYTES) {
    const cards = snap.groups.reduce((n, g) => n + g.cards.length, 0)
    orca.panels.post('cards.oversized', { cards, bytes })
  } else {
    orca.panels.post('cards.changed', { snapshot: snap })
  }
}

/** 快照的 UTF-8 字节数（请求响应路径也用它做体积提示，见 oversizedBytes 字段）。 */
function snapshotBytes(snap: CardsSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snap), 'utf8')
}

function scheduleResync(
  orca: OrcaWorkerApi,
  invalidate?: { workspaceId?: string | null; workspaceListId?: string | null }
): void {
  if (invalidate) invalidateGitCache(invalidate.workspaceId, invalidate.workspaceListId)
  dirty = true
  void scheduleSync(orca, SYNC_DELAY)
}

/** 读取一个工作区的 git 信息。远程 host（ssh:/runtime:…）上没有本机 git 可读：跳过并返回占位。 */
async function gitInfoFor(ws: WorkspaceRow): Promise<GitInfo> {
  const hostId = ws.hostId ?? null
  if (hostId !== 'local' && hostId !== null) return NO_GIT
  const epochAtStart = gitEpoch
  const readStartedAt = Date.now()
  const hit = gitCache.get(ws.id)
  if (hit && hit.branch === ws.branch && Date.now() - hit.at < (hit.placeholder ? GIT_PLACEHOLDER_TTL_MS : GIT_CACHE_TTL_MS)) {
    // 分支没变不代表提交没变（push 后开 PR、PR 被合并/关闭都不会动分支名）：
    // 重新读一次 HEAD（本地、便宜，2s 时限），哈希变了就整条失效重读。
    const head = await runGit(ws.path, ['rev-parse', 'HEAD'], HEAD_RECHECK_TIMEOUT_MS)
    if (head === hit.headSha) return hit.git
  }
  // 先读 remoteUrl（本地命令，快）：整体限时超时时保留这部分结果（#3），不丢已读数据。
  const remoteUrl = await runGit(ws.path, ['config', '--get', 'remote.origin.url'], HEAD_RECHECK_TIMEOUT_MS)
  type GitReadResult = GitInfo & { timedOut?: boolean }
  const result = await Promise.race<GitReadResult>([
    readGitInfo(ws.path, ws.branch),
    new Promise<GitReadResult>((resolve) =>
      setTimeout(
        () =>
          resolve({ remoteUrl, branch: ws.branch, headSha: null, pr: null, prChecked: false, timedOut: true }),
        GIT_READ_TIMEOUT_MS
      )
    )
  ])
  const git: GitInfo = result.timedOut ? { remoteUrl, branch: ws.branch, headSha: null, pr: null, prChecked: false } : result
  // 写-删竞争：读取期间缓存被失效（事件/刷新）则丢弃本次写入，让失效生效。
  if (gitEpoch !== epochAtStart) return git
  if (result.timedOut) {
    // 超时占位：TTL 更短；写前校验并发构建是否已写入更新的条目（#3），不覆盖。
    const existing = gitCache.get(ws.id)
    if (existing && existing.at > readStartedAt) return git
    const head = await runGit(ws.path, ['rev-parse', 'HEAD'], HEAD_RECHECK_TIMEOUT_MS)
    if (gitEpoch !== epochAtStart) return git
    gitCache.set(ws.id, { branch: ws.branch, headSha: head, git, at: Date.now(), placeholder: true })
  } else {
    gitCache.set(ws.id, { branch: ws.branch, headSha: git.headSha, git, at: Date.now(), placeholder: false })
  }
  return git
}

/**
 * 取一个工作区的 agent。host API 1.10 起 agents.list 才有 workspaceId 参数：
 * - 1.10+：优先用事件学到的内部 workspaceId（与参数同空间），没有就用 workspace.list 的行 id
 *   兜底（本机 1.10 实测两种都接受）；都失败就记入 warnings，不静默吞掉。
 * - <1.10：无法按工作区取 agent，直接不显示，buildSnapshot 会加一条总提示。
 */
async function fetchAgents(
  orca: OrcaWorkerApi,
  w: WorkspaceRow,
  warnings: string[]
): Promise<{ agents: AgentRow[] } | null> {
  if (orca.api.minor < 10) return null
  const mapped = wsIdByListId.get(w.id)
  const candidates = mapped ? [mapped, w.id] : [w.id]
  try {
    // 并行竞速（#12）：一个挂起的候选不拖慢构建；先到先得。
    return await Promise.any(
      candidates.map((id) =>
        withHostTimeout<{ agents: AgentRow[] }>(orca, 'agents.list', { workspaceId: id }, '读取 agent 状态')
      )
    )
  } catch {
    warnings.push(`无法读取「${w.name}」的 agent 状态（agents.list 调用被拒或超时）`)
    return null
  }
}

type WorkspaceListResult = { workspaces: WorkspaceRow[]; truncated: boolean; statusTruncated?: boolean }
type ProjectListResult = { projects: ProjectRow[]; truncated: boolean }
type ReadContextResult = {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
} | null

/**
 * 解析当前聚焦工作区对应的 workspace.list 行 id。
 * 优先用事件学到的映射（聚焦内部 workspaceId → 行 id）；映射不到（事件没带 listId）时
 * 用 workspace.readContext 的 branch + displayName 匹配行（启发式兜底；readContext 无 path
 * 字段，同名同分支的 worktree 可能误配——已知局限）。readContext 失败进 warnings（#9）。
 */
async function resolveFocusRowId(
  orca: OrcaWorkerApi,
  rows: WorkspaceRow[],
  warnings: string[]
): Promise<string | null> {
  if (!focusedWsId) return null
  // listIdByWsId 是 workspaceId（内部）→ 行 id（workspaceListId）方向。
  const mapped = listIdByWsId.get(focusedWsId)
  if (mapped) return mapped
  const ctx = await withHostTimeout<ReadContextResult>(orca, 'workspace.readContext', {}, '读取聚焦工作区').catch(
    () => null
  )
  if (!ctx) {
    warnings.push('聚焦工作区解析失败（workspace.readContext 不可用），「只看本次」模式可能漏掉聚焦工作区')
    return null
  }
  if (!ctx.branch) return null
  const row = rows.find((w) => w.branch === ctx.branch && w.name === ctx.displayName)
  return row?.id ?? null
}

/** 同项目多工作树选「最新创建」：创建时间登记表（事件接收时间）优先，
 *  无登记回退 lastActivityAt 近似；都无（极端）按路径稳定排序。 */
function pickNewest(rows: WorkspaceRow[]): WorkspaceRow {
  return [...rows].sort((a, b) => {
    const ta = createdRegistry.get(a.id) ?? a.status?.lastActivityAt ?? 0
    const tb = createdRegistry.get(b.id) ?? b.status?.lastActivityAt ?? 0
    if (ta !== tb) return tb - ta // 新在前
    return a.path.localeCompare(b.path) // 稳定回退
  })[0]
}

/** 读一遍所有数据，组成快照。workspace.list 整读失败会抛出来（转成错误事件）；
 *  project.list 失败降级为 warnings（与 agents.list 一致），不触发清空面板。 */
async function buildSnapshot(orca: OrcaWorkerApi): Promise<CardsSnapshot> {
  // workspace.list 是主干数据：失败（含超时）直接抛，由调用方转成错误事件，不静默空面板。
  const list =
    (await withHostTimeout<WorkspaceListResult>(
      orca,
      'workspace.list',
      orca.api.minor >= 7 ? { includeStatus: true } : {},
      '读取工作区列表'
    )) ?? { workspaces: [], truncated: false }
  const warnings: string[] = []
  let projectsResult: ProjectListResult = { projects: [], truncated: false }
  if (orca.host.has('project.list')) {
    try {
      projectsResult =
        (await withHostTimeout<ProjectListResult>(orca, 'project.list', {}, '读取项目列表')) ?? {
          projects: [],
          truncated: false
        }
    } catch (err) {
      warnings.push(`项目列表读取失败（${err instanceof Error ? err.message : String(err)}），folder 型工作区无法判断是否仓库`)
    }
  }
  const projectById = new Map<string, ProjectRow>(projectsResult.projects.map((p: ProjectRow) => [p.id, p]))

  // 只展示仓库：worktree 全部算；folder 工作区只有它属于 git 项目才算。
  let wanted = list.workspaces.filter((w: WorkspaceRow) => {
    if (w.kind === 'worktree') return true
    const project = w.projectId ? projectById.get(w.projectId) : null
    return project?.kind === 'git'
  })
  // folder 工作区因项目信息不可用/截断而静默消失时给提示。
  const hiddenFolders = list.workspaces.filter(
    (w: WorkspaceRow) => w.kind === 'folder' && w.projectId && !projectById.has(w.projectId)
  )
  if (hiddenFolders.length > 0) {
    warnings.push(`有 ${hiddenFolders.length} 个 folder 型工作区因项目列表不可用/截断而无法确认是否为仓库，已过滤`)
  }

  // 「只看本次」过滤：聚焦工作区 ∪ 状态 working/permission ∪ unread。
  if (mode === 'focus' && wanted.length > 0) {
    const focusRowId = await resolveFocusRowId(orca, list.workspaces, warnings)
    // 「只看本次」显示集合（四类并集）：
    // 1. 聚焦工作区（若为 git 仓库）；2. 状态 working/permission；3. unread；
    // 4. 最近活动窗口（lastActivityAt 在 activityWindowMs 内）——主人的开发对话常发生在文件夹工作区
    // （非 git 仓库，不产生卡片），工作区空闲时靠窗口信号展示近期活跃的仓库。
    // 不包含 'active' 与 terminalCount>0——Orca 几乎每个工作区都保留已打开的终端
    // （terminalCount>0 是常态、'active' 仅表示有终端），包含它们等于放开过滤（主人实测 bug 1）。
    const now = Date.now()
    wanted = wanted.filter(
      (w: WorkspaceRow) =>
        w.id === focusRowId ||
        w.status?.state === 'working' ||
        w.status?.state === 'permission' ||
        Boolean(w.status?.unread) ||
        (w.status?.lastActivityAt != null && now - w.status.lastActivityAt <= activityWindowMs)
    )
  }

  if (orca.api.minor < 10 && wanted.length > 0) {
    warnings.push('当前 Orca host API 低于 1.10：无法按工作区读取 agent 状态，卡片不显示 agent（已知局限）')
  }
  // 同项目多工作树合并（focus 与 all 一致）：只渲染该项目「最新创建」的工作树，
  // 其余折叠为计数；项目可见性由 wanted（过滤后）决定——任一工作树命中过滤即显示该项目。
  const projectRows = new Map<string, WorkspaceRow[]>()
  for (const w of list.workspaces) {
    if (w.projectId) {
      const arr = projectRows.get(w.projectId)
      if (arr) arr.push(w)
      else projectRows.set(w.projectId, [w])
    }
  }
  const chosenByProject = new Map<string, WorkspaceRow>()
  const projectCount = new Map<string, number>()
  for (const [pid, rows] of projectRows) {
    chosenByProject.set(pid, pickNewest(rows))
    projectCount.set(pid, rows.length)
  }
  const visibleProjects = new Set<string>()
  for (const w of wanted) if (w.projectId) visibleProjects.add(w.projectId)
  const renderRows: WorkspaceRow[] = []
  const renderedIds = new Set<string>()
  for (const w of wanted) {
    if (!w.projectId) {
      renderRows.push(w) // projectId 为 null 自成一组，不合并
      renderedIds.add(w.id)
      continue
    }
    const chosen = chosenByProject.get(w.projectId)!
    if (chosen.id === w.id && !renderedIds.has(chosen.id)) {
      renderRows.push(chosen)
      renderedIds.add(chosen.id)
    }
  }
  // 选中工作树本身不满足过滤但项目可见（其他工作树命中）：仍渲染选中工作树。
  for (const [pid, chosen] of chosenByProject) {
    if (visibleProjects.has(pid) && !renderedIds.has(chosen.id)) {
      renderRows.push(chosen)
      renderedIds.add(chosen.id)
    }
  }

  const cards = await Promise.all(
    renderRows.map(async (w: WorkspaceRow) => {
      // agent 与 git 并行读取：git 慢不阻塞 agent、agent 慢不阻塞 git。
      const [agents, git] = await Promise.all([fetchAgents(orca, w, warnings), gitInfoFor(w)])
      const project = w.projectId ? projectById.get(w.projectId) ?? null : null
      const card = toCard(w, project, agents, git)
      if (w.projectId) card.foldedCount = (projectCount.get(w.projectId) ?? 1) - 1
      return card
    })
  )

  const snap: CardsSnapshot = {
    groups: buildGroups(cards),
    truncated: Boolean(list.truncated) || Boolean(list.statusTruncated) || Boolean(projectsResult.truncated),
    warnings,
    mode,
    updatedAt: Date.now(),
    oversizedBytes: null
  }
  // 请求响应路径的体积提示（#14）：超限时面板显示「已暂停自动更新」。
  const bytes = snapshotBytes(snap)
  if (bytes > POST_MAX_BYTES) snap.oversizedBytes = bytes
  return snap
}

export default function activate(orca: OrcaWorkerApi): void {
  // 恢复工作树创建时间登记表（storage:own；重启不丢）。后台完成，不阻塞事件 handler 注册
  // （mountWorker 不等 async activate，事件可能在 storage await 完成前投递）。
  void (async () => {
    const stored = await orca.storage.get(CREATED_REGISTRY_KEY).catch(() => null)
    if (Array.isArray(stored)) {
      for (const entry of stored as [string, number][]) {
        if (typeof entry[0] === 'string' && typeof entry[1] === 'number') createdRegistry.set(entry[0], entry[1])
      }
    }
  })()
  generation++ // 每次激活换代：停用前在途的构建结果作废
  // 有正在同步的（事件触发后去抖中）就等它，避免返回过期快照。
  orca.panels.handle('cards.get', async (input?: { mode?: CardMode; activityWindowHours?: number }) => {
    const win = input?.activityWindowHours
    const windowChanged = win !== undefined && win > 0 && win * 3600_000 !== activityWindowMs
    if (windowChanged) activityWindowMs = win * 3600_000
    const nextMode = input?.mode
    const modeChanged = nextMode !== undefined && nextMode !== mode
    if (modeChanged) mode = nextMode
    if (modeChanged || windowChanged) {
      // 面板打开时带来持久化的 mode / 活动窗口：与当前不同就按新设置强制重读。
      return freshBuild(orca, false)
    }
    if (pendingRebuild) {
      pendingRebuild = false // 上次强制返回时遗留的事件：立即重建（#12）
      return freshBuild(orca, false)
    }
    return pending ?? last ?? scheduleSync(orca, 0)
  })

  // 切换显示范围：设置 mode 并强制按新模式重读（不走 pending，避免拿到旧 mode 的结果）。
  // 失败时 handleSyncError 会清 last + 发 cards.error，面板明确看到快照与 mode 不符（#1）。
  orca.panels.handle(
    'cards.setMode',
    async ({ mode: m, activityWindowHours }: { mode: CardMode; activityWindowHours?: number }) => {
      const windowChanged =
        activityWindowHours !== undefined &&
        activityWindowHours > 0 &&
        activityWindowHours * 3600_000 !== activityWindowMs
      if (windowChanged) activityWindowMs = activityWindowHours * 3600_000
      if (mode === m) {
        if (windowChanged || pendingRebuild) {
          pendingRebuild = false
          return freshBuild(orca, false)
        }
        return pending ?? last ?? scheduleSync(orca, 0)
      }
      mode = m
      return freshBuild(orca, false)
    }
  )

  // 手动刷新：强制一轮新构建，不走 pending——在途构建可能基于预清理的旧缓存；发布检查缓存一起重查。
  orca.panels.handle('cards.refresh', () => {
    releaseCache.clear()
    return freshBuild(orca, true)
  })

  // 发布检查（只读 git）：面板展开卡片区块时触发；成功结果缓存 60s，失败不缓存。
  // 命中先过卡片查找；缓存键带分支与规则指纹（#4）：行 id 复用/规则改动/分支切换不返回旧结果。
  orca.panels.handle('release.check', async ({ workspaceId, rules }: { workspaceId: string; rules: ReleaseRules }) => {
    const card = last?.groups.flatMap((g) => g.cards).find((c) => c.workspaceId === workspaceId)
    if (!card) throw new Error(`找不到工作区：${workspaceId}`)
    if (card.remoteHost) {
      // 远程 host 工作区没有本机 git 可读。
      const unavailable: ReleaseCheck = {
        checkedAt: Date.now(),
        configChanges: null,
        migrations: null,
        remoteSync: null,
        mergeStates: [],
        conflicts: null,
        errors: [`远程工作区（${card.remoteHost}），无法在本地执行发布检查`]
      }
      return unavailable
    }
    const key = `${workspaceId}|${card.branch ?? ''}|${JSON.stringify(rules)}`
    const hit = releaseCache.get(key)
    if (hit && Date.now() - hit.at < RELEASE_CACHE_TTL_MS) return hit.result
    // 总预算（#13）：30s 内返回，超时给明确结果而非无限转圈。
    const result = await Promise.race([
      runReleaseCheck(card.path, card.branch, rules),
      new Promise<ReleaseCheck>((resolve) =>
        setTimeout(
          () =>
            resolve({
              checkedAt: Date.now(),
              configChanges: null,
              migrations: null,
              remoteSync: null,
              mergeStates: [],
              conflicts: null,
              errors: ['发布检查超时（30s），请重试']
            }),
          30_000
        )
      )
    ])
    if (result.errors.length === 0) releaseCache.set(key, { result, at: Date.now() })
    return result
  })

  // 新工作区出现：记住它的两个 id（供 agents.list 查询），登记创建时间（合并排序用），重新读。
  orca.events.on('workspace.created', (payload) => {
    rememberIds(payload.workspaceId, payload.workspaceListId)
    const key = payload.workspaceListId ?? payload.workspaceId
    if (key) {
      createdRegistry.set(key, Date.now())
      void orca.storage.set(CREATED_REGISTRY_KEY, [...createdRegistry.entries()]).catch(() => {})
    }
    scheduleResync(orca, { workspaceId: payload.workspaceId, workspaceListId: payload.workspaceListId })
  })

  // 工作区删除：清掉它的 git 缓存与 id 映射、创建登记，以及发布检查缓存（#4）。
  orca.events.on('workspace.removed', (payload) => {
    forgetWorkspace(payload.workspaceId, payload.workspaceListId)
    const key = payload.workspaceListId ?? payload.workspaceId
    if (key && createdRegistry.delete(key)) {
      void orca.storage.set(CREATED_REGISTRY_KEY, [...createdRegistry.entries()]).catch(() => {})
    }
    for (const k of releaseCache.keys()) {
      if (k.startsWith(`${payload.workspaceId}|`) || (payload.workspaceListId && k.startsWith(`${payload.workspaceListId}|`))) {
        releaseCache.delete(k)
      }
    }
    scheduleResync(orca, { workspaceId: payload.workspaceId, workspaceListId: payload.workspaceListId })
  })

  orca.events.on('agent.status.changed', (payload) => {
    rememberIds(payload.workspaceId, payload.workspaceListId)
    // 只有 agent 收工（done，常常意味着 PR 已开）才清该工作区的 git 缓存重查 PR；
    // 其他状态迁移只重读（不清缓存，活跃 agent 的缓存保持热，#7）。
    if (payload.state === 'done' || payload.mainAgent?.state === 'done') {
      scheduleResync(orca, { workspaceId: payload.workspaceId, workspaceListId: payload.workspaceListId })
    } else {
      scheduleResync(orca)
    }
  })

  // 焦点工作区变化 / 终端开合：记录聚焦 id 并重读；只失效聚焦工作区的缓存
  // （context 有 workspaceId；映射缺失才兜底全清），终端开合不再清空全部缓存（#6）。
  // 订阅时先收到当前 context，所以聚焦 id 一开始就有值。
  orca.events.on('workspace.changed', (payload) => {
    focusedWsId = payload.context?.workspaceId ?? null
    scheduleResync(orca, { workspaceId: payload.context?.workspaceId ?? null, workspaceListId: null })
  })
}

export function deactivate(): void {
  generation++ // 使在途构建过期
  buildSeq++
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  if (pending) {
    // 去抖等待中的请求也要结算：reject 而不是永远挂起。
    pendingReject?.(new Error('multi-repo-cards: worker stopped'))
    pendingReject = null
  }
  // 计时器已触发、构建在途（可能卡在 host/git 调用上）：全部结算（#8），面板不再转圈。
  for (const reject of inFlightRejects) reject(new Error('multi-repo-cards: worker stopped'))
  inFlightRejects.clear()
  pending = null
  last = null
  dirty = false
  pendingRebuild = false
  mode = 'focus'
  activityWindowMs = 12 * 3600_000
  focusedWsId = null
  gitCache.clear()
  gitEpoch++
  releaseCache.clear()
  listIdByWsId.clear()
  wsIdByListId.clear()
}

/** 测试专用：当前 git 缓存条目数。 */
export function _gitCacheSizeForTest(): number {
  return gitCache.size
}

/** 测试专用：当前发布检查缓存条目数。 */
export function _releaseCacheSizeForTest(): number {
  return releaseCache.size
}
