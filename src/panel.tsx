// 多仓库任务卡片：components 面板。无 DOM / hooks，状态全部放在 atoms；
// 时间一律用 RelativeTime（Orca 自己走时），不轮询。
import {
  atom,
  Badge,
  Box,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { CardGroup, CardMode, CardsSnapshot, ReleaseCheck, ReleaseRules, RepoCard } from './types'
import {
  DEFAULT_CONFIG_PATTERNS_STR,
  DEFAULT_MAIN_BRANCH_STR,
  DEFAULT_MIGRATION_PATTERNS_STR,
  DEFAULT_TARGET_BRANCHES_STR
} from './defaults'

const snapshot = atom<CardsSnapshot | null>(null)
const error = atom<string | null>(null)
const refreshing = atom(false)
const oversized = atom<{ cards: number; bytes: number } | null>(null)
/** 显示范围：只看本次（聚焦 + 活跃）/ 显示全部；持久化在插件级（跨面板运行保留）。 */
const mode = atom<CardMode>('mode', 'focus', { persist: 'plugin' })
/** 发布检查结果缓存：workspaceId → ReleaseCheck | 'loading' | 'failed'（面板侧）。 */
const releaseChecks = atom<Record<string, ReleaseCheck | 'loading' | 'failed'>>({})
/** 发布检查结果在面板侧的有效期（与 worker 缓存 TTL 一致）：过期后重新展开会重查（#8）。 */
const RELEASE_CHECK_TTL_MS = 60_000
/** 快照 mode 与持久化选择不一致（worker 重启回退）时提示，但不自动纠正（#10：避免双面板互相纠正的活锁）。 */
const modeMismatch = atom(false)
/** 发布检查规则（面板内设置区 + persist；权限不变约束下不使用 contributes.settings）。 */
const activityWindowHoursStr = atom('activityWindowHours', '12', { persist: 'plugin' })
const targetBranchesStr = atom('targetBranches', DEFAULT_TARGET_BRANCHES_STR, { persist: 'plugin' })
const mainBranchStr = atom('mainBranch', DEFAULT_MAIN_BRANCH_STR, { persist: 'plugin' })
const configPatternsStr = atom('configPatterns', DEFAULT_CONFIG_PATTERNS_STR, { persist: 'plugin' })
const migrationPatternsStr = atom('migrationPatterns', DEFAULT_MIGRATION_PATTERNS_STR, { persist: 'plugin' })

function splitList(value: string, fallback: string[]): string[] {
  const items = value.split(',').map((s) => s.trim()).filter(Boolean)
  return items.length > 0 ? items : fallback
}

function rulesFromSettings(): ReleaseRules {
  return {
    targetBranches: splitList(read(targetBranchesStr), ['dev', 'test']),
    mainBranch: read(mainBranchStr).trim() || 'main',
    configPatterns: splitList(read(configPatternsStr), []),
    migrationPatterns: splitList(read(migrationPatternsStr), [])
  }
}

const STATUS_LABEL: Record<RepoCard['status'], string> = {
  working: '进行中',
  'pr-open': 'PR 已开',
  done: '完成',
  idle: '空闲' // 无 agent 在跑（active/inactive 或仅开着终端）
}

const STATUS_TONE: Record<RepoCard['status'], 'accent' | 'warning' | 'success' | 'neutral'> = {
  working: 'accent',
  'pr-open': 'warning',
  done: 'success',
  idle: 'neutral'
}

const AGENT_STATE_LABEL: Record<string, string> = {
  working: '工作中',
  blocked: '受阻',
  waiting: '等待输入',
  done: '已完成'
}

/** 项目色：从项目名确定性映射到 4 种彩色主题 tone（亮/暗主题都由 Orca 提供）。
 *  components 面板没有自定义颜色 API（无 style/className），只有语义 Tone；
 *  项目超过 4 个时颜色会重复——已知局限（REPORT 说明）。 */
const PROJECT_TONES = ['accent', 'success', 'warning', 'danger'] as const
function projectTone(name: string): (typeof PROJECT_TONES)[number] {
  let h = 5381
  for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0
  return PROJECT_TONES[h % PROJECT_TONES.length]
}

/** 把请求响应的快照写入面板状态（含体积提示，#14）。 */
function applySnapshot(answer: CardsSnapshot): void {
  set(snapshot, answer)
  set(error, null)
  set(oversized, answer.oversizedBytes !== null ? { cards: answer.groups.reduce((n, g) => n + g.cards.length, 0), bytes: answer.oversizedBytes } : null)
}

async function refresh(): Promise<void> {
  set(refreshing, true)
  try {
    const answer = await plugin.request('cards.refresh')
    applySnapshot(answer)
  } catch (err) {
    set(error, err instanceof Error ? err.message : String(err))
  } finally {
    set(refreshing, false)
  }
}

async function switchMode(next: CardMode): Promise<void> {
  set(mode, next) // persist: 'plugin' 自动保存
  set(refreshing, true)
  try {
    const answer = await plugin.request('cards.setMode', { mode: next, activityWindowHours: windowHours() })
    applySnapshot(answer)
    set(modeMismatch, false)
  } catch (err) {
    set(error, err instanceof Error ? err.message : String(err))
  } finally {
    set(refreshing, false)
  }
}

/** 打开时先拿一份快照（带上持久化的显示范围），之后靠 worker 的 cards.changed 推送。 */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('cards.changed', (payload) => {
      set(snapshot, payload.snapshot)
      set(error, null)
      set(oversized, null)
      // 快照 mode 与持久化选择不一致（如 worker 重启回退默认 focus）时只提示、不自动纠正
      // （#10：双面板各自纠正会互相触发、无终止地 freshBuild/post/request）。
      set(modeMismatch, payload.snapshot.mode !== read(mode))
    }),
    plugin.on('cards.error', (payload) => {
      // 协议契约：worker 已把旧快照作废（last=null）——面板清空显示，转错误态（#5）。
      set(error, payload.message)
      set(snapshot, null)
    }),
    plugin.on('cards.oversized', (payload) => {
      set(oversized, payload)
    })
  )
  void plugin
    .request('cards.get', { mode: read(mode), activityWindowHours: windowHours() })
    .then(
      (answer) => applySnapshot(answer),
      (err: unknown) => set(error, err instanceof Error ? err.message : String(err))
    )
}

/** 面板设置的活动窗口（小时），无效值回退默认 12。 */
function windowHours(): number {
  const n = Number(read(activityWindowHoursStr))
  return Number.isFinite(n) && n > 0 ? n : 12
}

function openPr(url: string): void {
  void shell.openExternal(url).catch(() => {
    // 用户取消或窗口不可用：保持静默，不产生未处理 rejection。
  })
}

/** 发布检查内容：展开时请求 worker（结果缓存 60s，失败下次展开重试）。 */
function ReleaseCheckSection({ card }: { card: RepoCard }) {
  const checks = read(releaseChecks)
  const entry = checks[card.workspaceId]
  return (
    <Collapsible
      title="发布检查"
      description="配置变更 / 迁移 / 远端同步 / 合并状态 / 冲突模拟（只读 git 检查）"
      onChange={(open) => {
        if (!open) return
        const current = checks[card.workspaceId]
        if (current === 'loading') return // 正在请求中
        // 失败条目允许重试；成功条目 TTL 过期后展开也重查（#8）。
        const stale =
          typeof current === 'object' && current !== null && Date.now() - current.checkedAt > RELEASE_CHECK_TTL_MS
        if (typeof current === 'object' && current !== null && !stale) return
        set(releaseChecks, { ...read(releaseChecks), [card.workspaceId]: 'loading' })
        void plugin
          .request('release.check', { workspaceId: card.workspaceId, rules: rulesFromSettings() })
          .then(
            (result) => set(releaseChecks, { ...read(releaseChecks), [card.workspaceId]: result }),
            () => set(releaseChecks, { ...read(releaseChecks), [card.workspaceId]: 'failed' })
          )
      }}
    >
      {entry === undefined || entry === 'loading' ? (
        <Spinner label="正在执行发布检查…" />
      ) : entry === 'failed' ? (
        <Text muted size="xs">
          发布检查失败，请重新展开重试。
        </Text>
      ) : (
        <Stack gap="sm">
          {entry.errors.length > 0 && (
            <Callout tone="warning" title="部分检查失败">
              {entry.errors.join('；')}
            </Callout>
          )}
          <Row gap="xs" align="start" wrap>
            <Text muted size="xs">
              配置变更
            </Text>
            {entry.configChanges === null ? (
              <Text size="xs">—</Text>
            ) : entry.configChanges.length === 0 ? (
              <Text size="xs">无</Text>
            ) : (
              <Stack gap="xs">
                {entry.configChanges.map((c) => (
                  <Stack key={c.file} gap="xs">
                    <Text size="xs">{c.file}</Text>
                    {c.snippet !== '' && <Code block>{c.snippet}</Code>}
                  </Stack>
                ))}
              </Stack>
            )}
          </Row>
          <Row gap="xs" align="start" wrap>
            <Text muted size="xs">
              迁移项
            </Text>
            {entry.migrations === null ? (
              <Text size="xs">—</Text>
            ) : entry.migrations.length === 0 ? (
              <Text size="xs">无</Text>
            ) : (
              <Stack gap="xs">
                {entry.migrations.map((m) => (
                  <Text key={m} size="xs">
                    {m}
                  </Text>
                ))}
              </Stack>
            )}
          </Row>
          <Row gap="xs" align="start" wrap>
            <Text muted size="xs">
              远端同步
            </Text>
            {entry.remoteSync === null ? (
              <Text size="xs">—</Text>
            ) : entry.remoteSync.status === 'none' ? (
              <Text size="xs">—（无远端）</Text>
            ) : entry.remoteSync.status === 'synced' ? (
              <Badge tone="success">已同步</Badge>
            ) : entry.remoteSync.status === 'ahead' ? (
              <Badge tone="warning">{`未推送 · ahead ${entry.remoteSync.ahead}`}</Badge>
            ) : (
              <Badge tone="danger">{`落后远端 · behind ${entry.remoteSync.behind}`}</Badge>
            )}
          </Row>
          <Row gap="xs" align="start" wrap>
            <Text muted size="xs">
              合并状态
            </Text>
            {entry.mergeStates.length === 0 ? (
              <Text size="xs">—</Text>
            ) : (
              <Stack gap="xs">
                {entry.mergeStates.map((m) => (
                  <Row key={m.target} gap="xs" align="center">
                    <Text size="xs">{m.target}</Text>
                    {!m.checked ? (
                      <Text size="xs">—</Text>
                    ) : m.state === 'merged-synced' ? (
                      <Badge tone="success">已合并（远端同步）</Badge>
                    ) : m.state === 'merged-unpushed' ? (
                      <Badge tone="warning">已合并（本地未推送）</Badge>
                    ) : (
                      <Badge tone="neutral">未合并</Badge>
                    )}
                  </Row>
                ))}
              </Stack>
            )}
          </Row>
          <Row gap="xs" align="start" wrap>
            <Text muted size="xs">
              冲突模拟
            </Text>
            {entry.conflicts === null ? (
              <Text size="xs">—</Text>
            ) : entry.conflicts.files.length === 0 ? (
              <Badge tone="success">无冲突</Badge>
            ) : (
              <Stack gap="xs">
                <Badge tone="danger">{`与主分支有冲突（${entry.conflicts.files.length}）`}</Badge>
                {entry.conflicts.files.map((f) => (
                  <Text key={f} size="xs">
                    {f}
                  </Text>
                ))}
              </Stack>
            )}
          </Row>
        </Stack>
      )}
    </Collapsible>
  )
}

function RepoCardView({ card }: { card: RepoCard }) {
  const agent = card.agent
  const agentLabel = agent
    ? `${agent.name ?? 'agent'} · ${AGENT_STATE_LABEL[agent.state ?? ''] ?? agent.state ?? ''}`
    : '—'
  return (
    <Box background="card" radius="md" border padding="md" gap="sm">
      <Row justify="between" align="start" gap="sm">
        <Stack gap="xs">
          <Row gap="xs" align="center" wrap>
            <Badge tone={projectTone(card.projectName)}>{card.projectName}</Badge>
            {card.workspaceName !== card.projectName && (
              <Text muted size="xs">
                {card.workspaceName}
              </Text>
            )}
            {card.foldedCount > 0 && <Badge tone="neutral">{`+${card.foldedCount} 个工作树（旧）`}</Badge>}
          </Row>
          <Text muted size="xs" truncate>
            {card.path}
          </Text>
        </Stack>
        <Badge tone={STATUS_TONE[card.status]}>{STATUS_LABEL[card.status]}</Badge>
      </Row>
      <Separator />
      <Stack gap="xs">
        <Row gap="xs" align="start" wrap>
          <Text muted size="xs">
            仓库地址
          </Text>
          <Text size="xs" truncate>
            {card.remoteUrl ?? '—'}
          </Text>
        </Row>
        <Row gap="xs" align="start" wrap>
          <Text muted size="xs">
            分支
          </Text>
          <Text size="xs">
            {card.branch ?? '—'}
          </Text>
        </Row>
        <Row gap="xs" align="start" wrap>
          <Text muted size="xs">
            负责 agent
          </Text>
          <Text size="xs">
            {agentLabel}
          </Text>
        </Row>
      </Stack>
      <Row gap="sm" align="center" wrap>
        {card.prUrl !== null && (
          <Link onPress={() => openPr(card.prUrl!)}>PR #{card.prNumber}</Link>
        )}
        {card.needsHuman && <Badge tone="danger">需人工处理</Badge>}
        {card.remoteHost !== null && <Text muted size="xs">{`远程工作区（${card.remoteHost}）`}</Text>}
        {card.remoteUrl !== null && !card.prChecked && <Text muted size="xs">PR 状态未知</Text>}
        {card.lastActivityAt !== null && <RelativeTime at={card.lastActivityAt} muted />}
        {agent?.stateStartedAt != null && (
          <Text muted size="xs">
            自 <RelativeTime at={agent.stateStartedAt} />
          </Text>
        )}
      </Row>
      <ReleaseCheckSection card={card} />
    </Box>
  )
}

function GroupView({ group }: { group: CardGroup }) {
  return (
    <Stack gap="md">
      <Box background="muted" radius="md" padding="xs" paddingX="sm">
        <Row gap="xs" align="center">
          <Text muted size="xs" weight="semibold">
            {group.kind === 'task' ? '任务' : '项目'}
          </Text>
          <Text
            weight="semibold"
            truncate
            tone={group.kind === 'project' ? projectTone(group.title) : undefined}
          >
            {group.title}
          </Text>
          <Badge tone="neutral">{group.cards.length}</Badge>
        </Row>
      </Box>
      <Stack gap="md">
        {group.cards.map((card) => (
          <RepoCardView key={card.workspaceId} card={card} />
        ))}
      </Stack>
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const msg = read(error)
  const busy = read(refreshing)
  const big = read(oversized)
  const currentMode = read(mode)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>多仓库任务卡片</Heading>
        <Row gap="xs" align="center">
          {data !== null && <Badge tone="accent">{data.groups.length} 组</Badge>}
          <IconButton
            icon="refresh"
            label="刷新"
            tooltip="重新读取工作区与 git 信息"
            onPress={() => void refresh()}
            disabled={busy}
          />
        </Row>
      </Row>
      <Row justify="between" align="center" wrap>
        <Select
          label="显示范围"
          labelHidden
          value={currentMode}
          options={[
            { value: 'focus', label: '只看本次' },
            { value: 'all', label: '显示全部' }
          ]}
          onChange={(value) => void switchMode(value as CardMode)}
          disabled={busy}
        />
        {data !== null && currentMode === 'focus' && (
          <Text muted size="xs">
            只看本次任务（聚焦 + 进行中/待处理/未读的工作区）
          </Text>
        )}
      </Row>
      <Collapsible
        title="发布检查设置"
        description="目标分支、主分支与配置/迁移文件模式（逗号分隔 glob）；只读 git 检查，不 fetch、不推送"
      >
        <Stack gap="sm">
          <Input
            label="最近活动窗口（小时）"
            labelHidden
            placeholder="12"
            value={read(activityWindowHoursStr)}
            onChange={(value) => set(activityWindowHoursStr, value)}
          />
          <Input
            label="目标分支"
            labelHidden
            placeholder="dev,test"
            value={read(targetBranchesStr)}
            onChange={(value) => set(targetBranchesStr, value)}
          />
          <Input
            label="主分支"
            labelHidden
            placeholder="main"
            value={read(mainBranchStr)}
            onChange={(value) => set(mainBranchStr, value)}
          />
          <Textarea
            label="配置文件模式"
            labelHidden
            rows={3}
            placeholder=".env,config/**,application*.yml,…"
            value={read(configPatternsStr)}
            onChange={(value) => set(configPatternsStr, value)}
          />
          <Textarea
            label="迁移文件模式"
            labelHidden
            rows={3}
            placeholder="db/migrations/**,*.up.sql,…"
            value={read(migrationPatternsStr)}
            onChange={(value) => set(migrationPatternsStr, value)}
          />
        </Stack>
      </Collapsible>
      {msg !== null && (
        <Callout tone="danger" title="读取失败">
          {msg}
        </Callout>
      )}
      {big !== null && (
        <Callout tone="warning" title="卡片过多，自动更新已暂停">
          {`共 ${big.cards} 张卡片，快照约 ${Math.round(big.bytes / 1024)} KiB，超出面板自动推送上限；请点击「刷新」手动获取最新数据。`}
        </Callout>
      )}
      {read(modeMismatch) && (
        <Text muted size="xs">
          显示范围与设置不一致（worker 可能已重启回退默认），请重新切换。
        </Text>
      )}
      {data === null ? (
        msg !== null ? null : <Spinner label="正在读取仓库卡片…" /> // 错误横幅已显示时不再转圈
      ) : (
        <Stack gap="md">
          {data.warnings.length > 0 && (
            <Callout tone="warning" title="部分数据未读取">
              {data.warnings.join('；')}
            </Callout>
          )}
          {data.truncated && (
            <Callout tone="warning" title="列表被截断">
              工作区或项目列表超过 Orca 返回上限，部分仓库未显示。
            </Callout>
          )}
          {data.groups.length === 0 ? (
            data.mode === 'focus' ? (
              <EmptyState
                title="当前没有活跃任务"
                description="聚焦工作区或切换「显示全部」后，这里会按任务 / 项目显示仓库卡片。"
                icon="blocks"
              />
            ) : (
              <EmptyState
                title="还没有仓库卡片"
                description="打开或创建 Git 仓库的 Orca worktree 后，这里会按任务 / 项目显示每个仓库的卡片。"
                icon="blocks"
              />
            )
          ) : (
            <Stack gap="lg">
              {data.groups.map((group) => (
                <GroupView key={group.key} group={group} />
              ))}
            </Stack>
          )}
        </Stack>
      )}
      <Separator />
      <Text muted size="xs">
        分组：agent 带已派发任务则按任务，其余按项目。仓库地址与 PR 状态读自 worktree 的 git（remote
        origin 与 PR refs），其余来自 Orca 工作区状态；点击「刷新」重新读取。
      </Text>
      {data !== null && (
        <Text muted size="xs">
          最后更新：<RelativeTime at={data.updatedAt} />
        </Text>
      )}
    </Stack>
  )
}
