// git 读取的单元测试：URL 解析与 ls-remote 匹配是纯函数；readGitInfo 用真实临时 git 仓库验证
// （git init + 提交，无远端 → 不触发网络）。ls-remote 成功路径需要真实 URL 远端，
// 离线测试只覆盖其纯逻辑（findOpenPr）与失败路径（无远端/路径不存在 → prChecked false）。
import { assert, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findOpenPr, parseRemoteUrl, prStyleForHost, prStyleFromRefs, prUrlFor, readGitInfo } from './git'

test('parseRemoteUrl handles https, ssh and scp forms', () => {
  assert.deepEqual(parseRemoteUrl('https://github.com/acme/web-portal.git'), {
    host: 'github.com',
    owner: 'acme',
    repo: 'web-portal'
  })
  assert.deepEqual(parseRemoteUrl('git@github.com:acme/web-portal.git'), {
    host: 'github.com',
    owner: 'acme',
    repo: 'web-portal'
  })
  assert.deepEqual(parseRemoteUrl('ssh://git@gitlab.com:2222/acme/api.git'), {
    host: 'gitlab.com',
    owner: 'acme',
    repo: 'api',
    port: 2222
  })
  assert.deepEqual(parseRemoteUrl('https://gitlab.com/acme/api'), {
    host: 'gitlab.com',
    owner: 'acme',
    repo: 'api'
  })
  assert.deepEqual(parseRemoteUrl('https://gitee.com/acme/tools/'), {
    host: 'gitee.com',
    owner: 'acme',
    repo: 'tools'
  })
  assert.equal(parseRemoteUrl(null), null)
  assert.equal(parseRemoteUrl(''), null)
  assert.equal(parseRemoteUrl('not a url'), null)
})

test('parseRemoteUrl 保留非默认端口（自建托管方）', () => {
  assert.deepEqual(parseRemoteUrl('https://gitlab.internal:8443/acme/api.git'), {
    host: 'gitlab.internal',
    owner: 'acme',
    repo: 'api',
    port: 8443
  })
  assert.deepEqual(parseRemoteUrl('ssh://git@gitlab.internal:2222/acme/api.git'), {
    host: 'gitlab.internal',
    owner: 'acme',
    repo: 'api',
    port: 2222
  })
  assert.deepEqual(parseRemoteUrl('git@gitlab.internal:8443:acme/api.git'), {
    host: 'gitlab.internal',
    owner: 'acme',
    repo: 'api',
    port: 8443
  })
  assert.deepEqual(parseRemoteUrl('https://github.com/acme/web.git'), {
    host: 'github.com',
    owner: 'acme',
    repo: 'web'
  })
  assert.equal(
    prUrlFor({ host: 'gitlab.internal', owner: 'acme', repo: 'api', port: 8443 }, 7, 'merge_requests'),
    'https://gitlab.internal:8443/acme/api/-/merge_requests/7'
  )
})

test('prStyleForHost 已知托管方与 prUrlFor 形态', () => {
  assert.equal(prStyleForHost('github.com'), 'pull')
  assert.equal(prStyleForHost('gitee.com'), 'pulls')
  assert.equal(prStyleForHost('codeberg.org'), 'pulls')
  assert.equal(prStyleForHost('gitlab.com'), 'merge_requests')
  assert.equal(prStyleForHost('gitlab.cn'), 'merge_requests')
  assert.equal(prStyleForHost('bitbucket.org'), 'pull_requests')
  assert.equal(prStyleForHost('git.example.com'), null) // 自建：交给 ref 命名空间推断
  assert.equal(prUrlFor({ host: 'gitee.com', owner: 'acme', repo: 'tools' }, 5, 'pulls'), 'https://gitee.com/acme/tools/pulls/5')
  assert.equal(prUrlFor({ host: 'github.com', owner: 'acme', repo: 'web' }, 12, 'pull'), 'https://github.com/acme/web/pull/12')
  assert.equal(
    prUrlFor({ host: 'gitlab.selfhosted.dev', owner: 'acme', repo: 'api' }, 7, 'merge_requests'),
    'https://gitlab.selfhosted.dev/acme/api/-/merge_requests/7'
  )
})

test('prStyleFromRefs 从未知托管方的 ref 命名空间推断 URL 形态', () => {
  const refs = ['a'.repeat(40) + '\trefs/pull/1/head', 'b'.repeat(40) + '\trefs/pull/2/merge'].join('\n')
  assert.equal(prStyleFromRefs(refs), 'pull')
  assert.equal(prStyleFromRefs('c'.repeat(40) + '\trefs/merge-requests/9/head'), 'merge_requests')
  assert.equal(prStyleFromRefs('c'.repeat(40) + '\trefs/pull-requests/9/head'), 'pull_requests')
  assert.equal(prStyleFromRefs(''), null)
})

test('findOpenPr: head ref 匹配 + merge ref 存在才算开放', () => {
  const remote = { host: 'github.com', owner: 'acme', repo: 'web' }
  const sha11 = 'a'.repeat(40)
  const sha12 = 'b'.repeat(40)
  const sha13 = 'c'.repeat(40)
  // #11 只有 head（如已关闭/合并、或不可合并），#12 有 head + merge（开放可合并），#13 无 head。
  const refs = [
    `${sha11}\trefs/pull/11/head`,
    `${sha12}\trefs/pull/12/head`,
    `${sha12}\trefs/pull/12/merge`,
    `${sha13}\trefs/pull/13/merge`
  ].join('\n')
  assert.deepEqual(findOpenPr(refs, sha12, remote, 'pull'), {
    number: 12,
    url: 'https://github.com/acme/web/pull/12',
    open: true
  })
  // 只有 head ref（PR 可能已合并/关闭）：给出链接但 open=false。
  assert.deepEqual(findOpenPr(refs, sha11, remote, 'pull'), {
    number: 11,
    url: 'https://github.com/acme/web/pull/11',
    open: false
  })
  assert.equal(findOpenPr(refs, 'd'.repeat(40), remote, 'pull'), null)
  assert.equal(findOpenPr(null, sha12, remote, 'pull'), null)
  assert.equal(findOpenPr(refs, sha12, remote, null), null) // 推断不出形态就不给链接
  // 成功但无输出的 ls-remote（''）等价于没有 PR。
  assert.equal(findOpenPr('', sha12, remote, 'pull'), null)

  // 同一 HEAD sha 对应多条 PR：优先返回确认开放的（带 merge ref），闭合的低号 PR 不压过它。
  const sameShaRefs = [
    `${sha12}\trefs/pull/5/head`, // 5 号已闭合（只有 head ref）
    `${sha12}\trefs/pull/9/head`,
    `${sha12}\trefs/pull/9/merge` // 9 号开放
  ].join('\n')
  assert.deepEqual(findOpenPr(sameShaRefs, sha12, remote, 'pull'), {
    number: 9,
    url: 'https://github.com/acme/web/pull/9',
    open: true
  })

  // GitLab：merge_requests 的 head/merge。
  const gitlab = { host: 'gitlab.com', owner: 'acme', repo: 'api' }
  const mrRefs = [
    `${sha12}\trefs/merge-requests/7/head`,
    `${sha12}\trefs/merge-requests/7/merge`
  ].join('\n')
  assert.deepEqual(findOpenPr(mrRefs, sha12, gitlab, 'merge_requests'), {
    number: 7,
    url: 'https://gitlab.com/acme/api/-/merge_requests/7',
    open: true
  })

  // SHA-256 对象格式仓库（64 位哈希）也匹配。
  const sha64 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const sha64refs = `${sha64}\trefs/pull/21/head\n${sha64}\trefs/pull/21/merge`
  assert.deepEqual(findOpenPr(sha64refs, sha64, remote, 'pull'), {
    number: 21,
    url: 'https://github.com/acme/web/pull/21',
    open: true
  })
})

test('readGitInfo reads branch and head from a real repo without a remote', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrc-git-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], { cwd: dir })

    const info = await readGitInfo(dir, null)
    assert.equal(info.remoteUrl, null)
    assert.equal(info.branch, 'feat/x')
    assert.ok(/^[0-9a-f]{40}$/.test(info.headSha ?? ''))
    assert.equal(info.pr, null)
    assert.equal(info.prChecked, false) // 没有远端，不做 PR 检查

    // knownBranch 由 host 提供时不再跑 git branch 命令
    const viaKnown = await readGitInfo(dir, 'feat/x')
    assert.equal(viaKnown.branch, 'feat/x')

    // 路径不存在：快速失败而不是抛错，prChecked 保持 false（不是「查过、无 PR」）。
    const missing = await readGitInfo(join(dir, 'no-such-dir'), null)
    assert.equal(missing.remoteUrl, null)
    assert.equal(missing.branch, null)
    assert.equal(missing.prChecked, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseRemoteUrl 默认端口不保留，非默认端口保留', () => {
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com:22/acme/web.git'), {
    host: 'github.com',
    owner: 'acme',
    repo: 'web'
  })
  assert.deepEqual(parseRemoteUrl('https://github.com:443/acme/web.git'), {
    host: 'github.com',
    owner: 'acme',
    repo: 'web'
  })
  assert.deepEqual(parseRemoteUrl('https://gitlab.internal:8443/acme/api.git'), {
    host: 'gitlab.internal',
    owner: 'acme',
    repo: 'api',
    port: 8443
  })
})

test('findOpenPr: Bitbucket 用 refs/pull-requests/N/from 作 head 等价', () => {
  const bb = { host: 'bitbucket.org', owner: 'acme', repo: 'web' }
  const sha = 'b'.repeat(40)
  const refs = `${sha}	refs/pull-requests/4/from
${sha}	refs/pull-requests/4/merge`
  assert.deepEqual(findOpenPr(refs, sha, bb, 'pull_requests'), {
    number: 4,
    url: 'https://bitbucket.org/acme/web/pull-requests/4',
    open: true
  })
})
