// Shared data shapes for the panel and the worker. No runtime imports: types only.

/** 卡片主状态：进行中 / PR 已开 / 完成 / 未开始。 */
export type RepoCardStatus = 'working' | 'pr-open' | 'done' | 'idle'

/** agent 状态（Orca host API 原样）。 */
export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

/** workspace.list 的一行（含 includeStatus 时的 status）。 */
export type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
  status?: {
    state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  } | null
}

/** project.list 的一行。 */
export type ProjectRow = {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
}

/** agents.list 的一行。 */
export type AgentRow = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentState
  stateStartedAt: number
  task?: { title: string } | null
  sessionId?: string | null
}

/** 一个仓库一张卡片。 */
export type RepoCard = {
  workspaceId: string
  /** 项目名（project.list）；缺省时回退到工作区名 / 路径末段。 */
  projectName: string
  workspaceName: string
  /** 仓库地址：git remote origin（host API 不提供，读 worktree 的 git）。 */
  remoteUrl: string | null
  /** worktree（工作区）路径。 */
  path: string
  /** 当前分支：host API 提供；为 null 时回退读 git。 */
  branch: string | null
  /** 负责 agent：agents.list 里最活跃的一个（working > blocked/waiting > done）。 */
  agent: { name: string | null; state: AgentState | null; stateStartedAt: number | null } | null
  /** 已派发任务标题（取自展示的 agent 的 task.title）；用于按任务分组。 */
  taskTitle: string | null
  status: RepoCardStatus
  /** agent 受阻 / 工作区 permission：需要人工处理。 */
  needsHuman: boolean
  /** 检测到的 PR 编号与链接（git refs/pull、refs/merge-requests）。 */
  prNumber: number | null
  prUrl: string | null
  /** 是否真的对远端做过 PR 检查（ls-remote 成功才算；失败/超时为 false）。 */
  prChecked: boolean
  /** 非本机 host（ssh:/runtime:…）时标出；远程工作区不做本机 git 读取。 */
  remoteHost: string | null
  /** workspace 状态里的最近活动时间。 */
  lastActivityAt: number | null
  /** 同项目被折叠（合并）的其他工作树数量：>0 时面板显示「+N 个工作树（旧）」。 */
  foldedCount: number
}

/** 一个分组：任务（agent 已派发任务）或项目。 */
export type CardGroup = {
  key: string
  kind: 'task' | 'project'
  title: string
  cards: RepoCard[]
}

/** 面板显示范围：只看本次（聚焦 + 活跃）或全部。 */
export type CardMode = 'focus' | 'all'

/** 发布检查规则（面板可编辑，随 release.check 请求携带；权限不变约束下不走 contributes.settings）。 */
export type ReleaseRules = {
  /** 发布目标分支（合并检查对象，默认 dev、test）。 */
  targetBranches: string[]
  /** 主分支（冲突模拟对象，默认 main）。 */
  mainBranch: string
  /** 配置类文件路径模式（glob）。 */
  configPatterns: string[]
  /** 迁移类文件路径模式（glob）。 */
  migrationPatterns: string[]
}

/** 一个仓库的发布检查结果。null 字段 = 该项检查失败或不可用（面板显示「—」）。 */
export type ReleaseCheck = {
  checkedAt: number
  /** 相对目标分支的配置变更：文件 + 新增/修改行摘录（每文件最多 20 行）。 */
  configChanges: { file: string; snippet: string }[] | null
  /** 相对目标分支新增的迁移文件。 */
  migrations: string[] | null
  /** 本地分支 vs origin/<branch>：一致 / ahead N / behind N / 分叉 / 无远端。 */
  remoteSync:
    | { status: 'synced' | 'ahead' | 'behind' | 'diverged' | 'none'; ahead: number; behind: number }
    | null
  /** 每个目标分支的合并状态（对比对象统一为远端引用 origin/<target>）。
   *  checked=false 且 failed=true = 检查失败（面板显示「—」+ errors），绝不渲染通过态。 */
  mergeStates: {
    target: string
    state: 'merged-synced' | 'merged-unpushed' | 'not-merged'
    checked: boolean
    failed?: boolean
  }[]
  /** 与 origin/<main> 的冲突模拟；null = 无主分支远端；files 空 = 无冲突。
   *  failed=true = 检查失败（面板显示「—」+ errors），绝不显示「无冲突」。 */
  conflicts: { files: string[]; failed: boolean } | null
  /** 失败的检查项说明（失败不缓存，下次展开重试）。 */
  errors: string[]
}

/** 面板一次渲染所需的完整快照。 */
export type CardsSnapshot = {
  groups: CardGroup[]
  /** workspace/project 列表被截断（超过 Orca 上限）时置 true，面板提示。 */
  truncated: boolean
  /** 部分数据读取失败但没让整次构建失败的说明（如某工作区 agent 读不到）。 */
  warnings: string[]
  /** 本次快照实际使用的显示范围（worker 重启后可能回退到默认值）。 */
  mode: CardMode
  /** 请求响应路径的体积提示（#14）：快照超过推送上限时的 UTF-8 字节数，否则 null。 */
  oversizedBytes: number | null
  updatedAt: number
}
