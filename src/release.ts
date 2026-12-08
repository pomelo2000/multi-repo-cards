// 发布检查：全部只读 git 操作（不 fetch、不 checkout、不 merge、不碰工作区）。
// 在 worker（Node）里运行；纯函数便于用真实临时仓库单测。
// 上线前决策工具：任何检查失败都绝不能渲染「通过/无冲突」——失败项显示「—」+ errors。
import { execFile } from 'node:child_process'
import type { ReleaseCheck, ReleaseRules } from './types'

export { DEFAULT_RELEASE_RULES } from './defaults'

/** 跑一条 git 命令，返回 { code, stdout, stderr }；进程级失败（路径不存在、超时等）返回 null。
 *  与 runGit 的区别：exit code 1 也是有效结果（merge-base 未合并、merge-tree 有冲突）。 */
export function runGitResult(
  repo: string,
  args: string[],
  timeoutMs = 10_000
): Promise<{ code: number; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repo, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : -1
          resolve({ code, stdout: (stdout ?? '').trim(), stderr: (stderr ?? '').trim() })
        } else {
          resolve({ code: 0, stdout: stdout.trim(), stderr: (stderr ?? '').trim() })
        }
      }
    )
  })
}

/** glob 转正则：** 匹配任意层级，* 匹配单层内任意，? 单字符。路径统一用 /。
 *  不含 / 的模式（如 *.up.sql、.env）自动匹配任意目录前缀——用户写这类模式通常意图是
 *  「任意位置的文件」。 */
export function globToRegExp(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  if (!pattern.includes('/')) re = '(?:.*/)?' + re
  return new RegExp('^' + re + '$')
}

function matchesAny(file: string, patterns: string[]): boolean {
  return patterns.some((p) => globToRegExp(p).test(file))
}

/** 远端引用是否可解析（origin/<ref> 存在）。 */
async function hasRemoteRef(repo: string, ref: string): Promise<boolean> {
  const r = await runGitResult(repo, ['rev-parse', '--verify', '-q', `origin/${ref}`])
  return r !== null && r.code === 0
}

/** 配置变更：相对目标分支的变更文件按 configPatterns 过滤，逐个取新增/修改行摘录（最多 20 行）。
 *  各文件的 diff 并行执行（避免 20 个文件串行各 10s）。 */
async function checkConfigChanges(
  repo: string,
  target: string,
  patterns: string[]
): Promise<{ file: string; snippet: string }[] | null> {
  const list = await runGitResult(repo, ['diff', '--name-only', `origin/${target}`])
  if (list === null || list.code !== 0) return null
  const files = list.stdout.split('\n').filter(Boolean).filter((f) => matchesAny(f, patterns))
  const diffs = await Promise.all(
    files.map(async (file) => {
      const diff = await runGitResult(repo, ['diff', '-U0', `origin/${target}`, '--', file])
      if (diff === null || diff.code !== 0) return null
      const lines = diff.stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      return { file, snippet: lines.slice(0, 20).join('\n') }
    })
  )
  return diffs.filter((d): d is { file: string; snippet: string } => d !== null)
}

/** 迁移项：相对目标分支新增（diff-filter=A）的迁移类文件。 */
async function checkMigrations(repo: string, target: string, patterns: string[]): Promise<string[] | null> {
  const list = await runGitResult(repo, ['diff', '--diff-filter=A', '--name-only', `origin/${target}`])
  if (list === null || list.code !== 0) return null
  return list.stdout.split('\n').filter(Boolean).filter((f) => matchesAny(f, patterns))
}

/** 远端同步：本地分支 vs origin/<branch>（不 fetch，只比对本地已知的远端引用）。
 *  分叉（ahead>0 且 behind>0）单独显示；rev-list 失败视为检查失败（返回 null），不渲染状态。 */
async function checkRemoteSync(repo: string, branch: string | null): Promise<{
  status: 'synced' | 'ahead' | 'behind' | 'diverged' | 'none'
  ahead: number
  behind: number
} | null> {
  if (!branch) return null
  const remote = await runGitResult(repo, ['config', '--get', 'remote.origin.url'])
  if (remote === null || remote.code !== 0 || remote.stdout === '') {
    return { status: 'none', ahead: 0, behind: 0 } // 无 origin 远端
  }
  const head = await runGitResult(repo, ['rev-parse', 'HEAD'])
  const origin = await runGitResult(repo, ['rev-parse', `origin/${branch}`])
  if (head === null || origin === null || origin.code !== 0) {
    return { status: 'none', ahead: 0, behind: 0 } // 本地分支还没有远端（未推送）
  }
  if (head.stdout === origin.stdout) return { status: 'synced', ahead: 0, behind: 0 }
  const ahead = await runGitResult(repo, ['rev-list', '--count', `origin/${branch}..HEAD`])
  const behind = await runGitResult(repo, ['rev-list', '--count', `HEAD..origin/${branch}`])
  if (ahead === null || ahead.code !== 0 || behind === null || behind.code !== 0) return null // 失败，不渲染状态
  const aheadN = Number(ahead.stdout) || 0
  const behindN = Number(behind.stdout) || 0
  if (aheadN > 0 && behindN > 0) return { status: 'diverged', ahead: aheadN, behind: behindN }
  return { status: aheadN > 0 ? 'ahead' : 'behind', ahead: aheadN, behind: behindN }
}

/**
 * 合并状态（对比对象统一为远端引用 origin/<target>，避免本地未推送的合并造成误判）：
 * - `git merge-base --is-ancestor <本地分支> origin/<target>`：退出码 0 = 已合并，1 = 未合并；
 *   其他任何失败（超时 -1、fatal 128、进程失败 null）都是检查失败（failed=true，「—」），
 *   绝不落入「已合并」分支渲染通过态（#1）。
 * - 已合并后再比对本地分支与 origin/<branch>：一致 = 已合并且远端同步，否则 = 已合并但本地未推送。
 */
async function checkMergeState(
  repo: string,
  branch: string | null,
  target: string
): Promise<{
  target: string
  state: 'merged-synced' | 'merged-unpushed' | 'not-merged'
  checked: boolean
  failed?: boolean
}> {
  if (!branch || !(await hasRemoteRef(repo, target))) {
    return { target, state: 'not-merged', checked: false }
  }
  const merged = await runGitResult(repo, ['merge-base', '--is-ancestor', branch, `origin/${target}`])
  if (merged === null || (merged.code !== 0 && merged.code !== 1)) {
    return { target, state: 'not-merged', checked: false, failed: true }
  }
  if (merged.code === 1) return { target, state: 'not-merged', checked: true }
  // 已合并：本地分支是否已同步到远端（origin/<branch> 与 HEAD 一致）。
  const head = await runGitResult(repo, ['rev-parse', 'HEAD'])
  const origin = await runGitResult(repo, ['rev-parse', `origin/${branch}`])
  if (head === null || origin === null || origin.code !== 0) {
    // 已合并但无法确认远端同步：不渲染通过态。
    return { target, state: 'not-merged', checked: false, failed: true }
  }
  if (head.stdout === origin.stdout) return { target, state: 'merged-synced', checked: true }
  return { target, state: 'merged-unpushed', checked: true }
}

/** 从 merge-tree 输出（stdout+stderr 合并）提取冲突文件。 */
export function extractConflictFiles(output: string): string[] {
  const files: string[] = []
  for (const line of output.split('\n')) {
    const m = line.match(/^CONFLICT \([^)]+\): (.+)$/)
    if (!m) continue
    // content 冲突："CONFLICT (content): Merge conflict in <file>"
    // modify/delete / rename 冲突：文件名在描述开头（"<file> deleted in ..."）
    const inner = m[1]
    const inFile = inner.match(/Merge conflict in (.+)/)?.[1]
    const firstToken = inner.match(/^([^ ]+)/)?.[1]
    const file = inFile ?? firstToken
    if (file && !files.includes(file)) files.push(file)
  }
  return files
}

/** 旧式（git < 2.38）merge-tree 输出的 "changed in both" 段解析：stage 行（base/our/their）带文件名。 */
export function parseLegacyMergeTree(output: string): string[] {
  const idx = output.indexOf('changed in both')
  if (idx === -1) return []
  const files: string[] = []
  for (const line of output.slice(idx).split('\n')) {
    const m = line.trim().match(/^(?:base|our|their)\s+\d+\s+[0-9a-f]+\s+(.+)$/)
    if (m && !files.includes(m[1])) files.push(m[1])
  }
  return files
}

/**
 * 冲突模拟：git merge-tree --write-tree（git 2.38+），旧版本回退旧式三树调用。
 * 只有明确「合并成功（退出码 0）」才返回无冲突；冲突但解析不出文件、或真正失败
 * （超时/128/不可合并 ref）都返回 failed=true（「—」+ errors），绝不显示「无冲突」（#3）。
 */
async function checkConflicts(
  repo: string,
  branch: string | null,
  mainBranch: string
): Promise<{ files: string[]; failed: boolean } | null> {
  if (!branch || !(await hasRemoteRef(repo, mainBranch))) return null // 无主分支远端 → 「—」
  const version = await runGitResult(repo, ['--version'])
  const m = version?.stdout.match(/git version (\d+)\.(\d+)/)
  const major = m ? Number(m[1]) : 0
  const minor = m ? Number(m[2]) : 0
  const newStyle = major > 2 || (major === 2 && minor >= 38)
  if (newStyle) {
    const r = await runGitResult(repo, ['merge-tree', '--write-tree', branch, `origin/${mainBranch}`])
    if (r === null || (r.code !== 0 && r.code !== 1)) return { files: [], failed: true }
    if (r.code === 0) return { files: [], failed: false } // 明确无冲突
    const files = extractConflictFiles(r.stdout + '\n' + r.stderr)
    if (files.length === 0) return { files: [], failed: true } // 有冲突但解析不出文件：失败而非无冲突
    return { files, failed: false }
  }
  // 旧式（git < 2.38）：git merge-tree <base> origin/<main> <branch>（三树语义，缺参必然 usage 错误）。
  const base = await runGitResult(repo, ['merge-base', `origin/${mainBranch}`, branch])
  if (base === null || base.code !== 0) return { files: [], failed: true }
  const r = await runGitResult(repo, ['merge-tree', base.stdout, `origin/${mainBranch}`, branch])
  if (r === null || r.code !== 0) return { files: [], failed: true }
  return { files: parseLegacyMergeTree(r.stdout), failed: false }
}

/** 对仓库跑一遍完整发布检查。所有失败项进 errors 且对应字段为 null，不阻塞其余项。
 *  无 origin 远端时优先短路：根因提示优先于逐项失败提示（#7）。 */
export async function runReleaseCheck(
  repo: string,
  branch: string | null,
  rules: ReleaseRules
): Promise<ReleaseCheck> {
  const errors: string[] = []
  const target = rules.targetBranches[0] ?? 'dev' // 配置/迁移相对第一个目标分支
  const remote = await runGitResult(repo, ['config', '--get', 'remote.origin.url'])
  const hasOrigin = remote !== null && remote.code === 0 && remote.stdout !== ''

  if (!hasOrigin) {
    // 无 origin 远端：remoteSync 显示「—（无远端）」属正常；其余依赖远端的项统一一条根因提示。
    return {
      checkedAt: Date.now(),
      configChanges: null,
      migrations: null,
      remoteSync: { status: 'none', ahead: 0, behind: 0 },
      mergeStates: [],
      conflicts: null,
      errors: ['仓库没有 origin 远端，配置/迁移/合并/冲突检查不可用']
    }
  }

  const detached = branch === 'HEAD' // detached HEAD：远端对比项没有有意义的本地分支（#14）

  const configChanges = await checkConfigChanges(repo, target, rules.configPatterns)
  if (configChanges === null) errors.push(`配置变更检查失败（相对 origin/${target}）`)

  const migrations = await checkMigrations(repo, target, rules.migrationPatterns)
  if (migrations === null) errors.push(`迁移检查失败（相对 origin/${target}）`)

  const remoteSync = detached ? null : await checkRemoteSync(repo, branch)
  if (remoteSync === null) errors.push('远端同步检查失败')
  if (detached) errors.push('处于 detached HEAD（无本地分支），远端同步/合并/冲突检查不可用')

  const mergeStates: ReleaseCheck['mergeStates'] = []
  if (!detached) {
    for (const t of rules.targetBranches) {
      const state = await checkMergeState(repo, branch, t)
      mergeStates.push(state)
      if (state.failed) errors.push(`合并状态检查失败（origin/${t}）`)
    }
  }

  const conflicts = detached ? null : await checkConflicts(repo, branch, rules.mainBranch)
  if (conflicts?.failed) errors.push(`冲突模拟失败（相对 origin/${rules.mainBranch}）`)

  return {
    checkedAt: Date.now(),
    configChanges,
    migrations,
    remoteSync,
    mergeStates,
    conflicts,
    errors
  }
}
