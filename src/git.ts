// Git 数据读取：只在 worker（Node）里运行。host API 不提供仓库地址与 PR 信息，
// 所以从 worktree 的 git 读取：remote origin、HEAD 分支/哈希、开放 PR（ls-remote）。
import { execFile } from 'node:child_process'

/** 解析出的远端：host + owner/repo，非默认端口时带 port。 */
export type Remote = { host: string; owner: string; repo: string; port?: number }

/** 一次 git 读取的结果。pr 为 null 时可能只是没匹配到（prChecked 为 true）。 */
export type GitInfo = {
  remoteUrl: string | null
  branch: string | null
  headSha: string | null
  /** 本地 HEAD 对应某条 PR 的 head ref；open 表示该 PR 的 merge ref 存在（确认开放）。 */
  pr: { number: number; url: string; open: boolean } | null
  /** 是否真的对远端做过 PR 检查（ls-remote 成功才算；失败/超时为 false）。 */
  prChecked: boolean
}

/** 远程工作区（ssh:/runtime: 等 host）没有本机 git 可读时的占位。 */
export const NO_GIT: GitInfo = { remoteUrl: null, branch: null, headSha: null, pr: null, prChecked: false }

/** 在 repo 里跑一条 git 命令；任何失败（路径不存在、超时、git 缺失、输出超 maxBuffer）都返回 null。
 *  注意：成功但无输出的命令返回 ''（与失败返回 null 区分，调用方据此判断成功与否）。 */
export function runGit(repo: string, args: string[], timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repo, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) resolve(null)
        else resolve(stdout.trim())
      }
    )
  })
}

/** 解析 git remote URL（https / ssh / scp 形式，非默认端口保留），返回 host、owner、repo；无法解析返回 null。 */
export function parseRemoteUrl(raw: string | null): Remote | null {
  if (!raw) return null
  let url = raw.trim().replace(/\/+$/, '')
  if (!url) return null
  url = url.replace(/\.git$/, '')
  const scp = url.match(/^git@([^:]+):(?:(\d+):)?(.+)$/)
  const proto = url.match(/^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/)
  const host = scp ? scp[1] : proto ? proto[1] : null
  const port = scp ? (scp[2] ? Number(scp[2]) : undefined) : proto ? (proto[2] ? Number(proto[2]) : undefined) : undefined
  const path = scp ? scp[3] : proto ? proto[3] : null
  if (!host || !path) return null
  const segs = path.split('/').filter(Boolean)
  if (segs.length < 2) return null
  const remote: Remote = { host: host.toLowerCase(), owner: segs[0], repo: segs.slice(1).join('/') }
  // 默认端口（ssh 22 / http 80 / https 443）不保留：生成 https://host:443/... 浏览器会拒（#10）。
  if (port && port !== 22 && port !== 80 && port !== 443) remote.port = port
  return remote
}

function webBase(remote: Remote): string {
  const host = remote.port ? `${remote.host}:${remote.port}` : remote.host
  return `https://${host}/${remote.owner}/${remote.repo}`
}

/** PR URL 的路径形态。 */
export type PrStyle = 'pull' | 'pulls' | 'merge_requests' | 'pull_requests'

const PR_PATH: Record<PrStyle, string> = {
  pull: 'pull',
  pulls: 'pulls',
  merge_requests: '-/merge_requests',
  pull_requests: 'pull-requests'
}

/** 已知托管方的 URL 形态：GitHub 用 /pull/N；Gitee / Gitea / Forgejo（含 codeberg）用 /pulls/N；
 *  GitLab 用 /-/merge_requests/N；Bitbucket 用 /pull-requests/N。 */
export function prStyleForHost(host: string): PrStyle | null {
  if (host === 'github.com') return 'pull'
  if (host === 'gitee.com' || host === 'codeberg.org') return 'pulls'
  if (host === 'gitlab.com' || host === 'gitlab.cn') return 'merge_requests'
  if (host === 'bitbucket.org') return 'pull_requests'
  return null
}

/** 未知托管方：从 ls-remote 的 ref 命名空间推断 URL 形态（自建 GitLab/Gitea/Forgejo/GHE 等都适用）。
 *  局限：refs/pull/* 无法区分 GitHub 的 /pull 与 Gitea 的 /pulls，按最常见形态（GitHub 式）推断。 */
export function prStyleFromRefs(refs: string): PrStyle | null {
  if (/\trefs\/merge-requests\//.test(refs)) return 'merge_requests'
  if (/\trefs\/pull-requests\//.test(refs)) return 'pull_requests'
  if (/\trefs\/pull\//.test(refs)) return 'pull'
  return null
}

export function prUrlFor(remote: Remote, number: number, style: PrStyle): string {
  return `${webBase(remote)}/${PR_PATH[style]}/${number}`
}

/**
 * 从一次 ls-remote 的输出里找 headSha 对应的 PR。输出同时含 head 与 merge ref：
 * - head ref 在 PR 合并/关闭后仍存在，所以「本地 HEAD 匹配 head ref」只说明曾开过 PR；
 * - merge ref 只在 PR 开放且可合并时存在，合并或关闭后会消失——用它的存在判定 open。
 * 同一 HEAD sha 可能对应多条 PR（比如从同一分支开了两个）：优先返回确认开放的（带 merge ref），
 * 避免闭合的低号 PR 压过共享同一 sha 的开放 PR。
 * Bitbucket 的 PR head ref 是 refs/pull-requests/N/from（而非 /head），按 head 等价处理（#11）。
 * 局限：有冲突（不可合并）的 PR 没有 merge ref，会漏判为未开放；链接仍会给出，可自行核实。
 * SHA 正则兼容 40 位（SHA-1）与 64 位（SHA-256 对象格式仓库）。
 */
const PR_REF_LINE =
  /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/(?:pull|merge-requests|pull-requests)\/(\d+)\/(head|merge|from)$/

export function findOpenPr(
  refs: string | null,
  headSha: string,
  remote: Remote,
  style: PrStyle | null
): { number: number; url: string; open: boolean } | null {
  if (!refs || !style) return null
  const byNumber = new Map<number, { headSha: string; hasMerge: boolean }>()
  for (const line of refs.split('\n')) {
    const m = line.match(PR_REF_LINE)
    if (!m) continue
    const n = Number(m[2])
    const cur = byNumber.get(n) ?? { headSha: '', hasMerge: false }
    if (m[3] === 'head' || m[3] === 'from') cur.headSha = m[1]
    else cur.hasMerge = true
    byNumber.set(n, cur)
  }
  const matches: { n: number; hasMerge: boolean }[] = []
  for (const [n, ref] of byNumber) {
    if (ref.headSha === headSha) matches.push({ n, hasMerge: ref.hasMerge })
  }
  if (matches.length === 0) return null
  const best = matches.find((m) => m.hasMerge) ?? matches[0]
  return { number: best.n, url: prUrlFor(remote, best.n, style), open: best.hasMerge }
}

/**
 * 读取一个 worktree 的 git 信息。knownBranch 由 host API 提供（避免多跑一条命令）；
 * PR 检测对任意可解析的远端都跑（URL 形态可从 ref 命名空间推断）：
 * - ls-remote 按 6 个单模式并行查询（head/merge × pull/pull-requests/merge-requests），
 *   单次输出最小化，巨仓（单命名空间 13 万+ PR）也不易超 maxBuffer（#15）；
 * - 全部成功（含空结果）才置 prChecked=true，失败/超时与「查过、无 PR」可区分。
 */
export async function readGitInfo(repo: string, knownBranch: string | null): Promise<GitInfo> {
  const remoteUrl = await runGit(repo, ['config', '--get', 'remote.origin.url'])
  const remote = parseRemoteUrl(remoteUrl)
  const branch = knownBranch ?? (await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']))
  const headSha = await runGit(repo, ['rev-parse', 'HEAD'])
  let pr: GitInfo['pr'] = null
  let prChecked = false
  if (remote && headSha) {
    const patterns = [
      'refs/pull/*/head',
      'refs/pull/*/merge',
      // Bitbucket 的 PR head ref 是 refs/pull-requests/N/from（#11）。
      'refs/pull-requests/*/from',
      'refs/pull-requests/*/merge',
      'refs/merge-requests/*/head',
      'refs/merge-requests/*/merge'
    ]
    const results = await Promise.all(
      patterns.map((pattern) => runGit(repo, ['ls-remote', 'origin', pattern], 5000))
    )
    if (results.every((r) => r !== null)) {
      prChecked = true
      const refs = results.filter((r): r is string => r !== null).join('\n')
      const style = prStyleForHost(remote.host) ?? prStyleFromRefs(refs)
      pr = findOpenPr(refs, headSha, remote, style)
    }
  }
  return { remoteUrl, branch, headSha, pr, prChecked }
}
