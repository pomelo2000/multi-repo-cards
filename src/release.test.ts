// 发布检查逻辑单测：全部用真实临时 git 仓库（本地操作，不触网）。
// 远端引用用 git update-ref refs/remotes/origin/<branch> 模拟（插件只读本地已知的远端引用）。
import { assert, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_RELEASE_RULES } from './defaults'
import { extractConflictFiles, globToRegExp, parseLegacyMergeTree, runReleaseCheck } from './release'

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

function commit(dir: string, file: string, content: string, msg: string): string {
  const full = join(dir, file)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', msg])
  return git(dir, ['rev-parse', 'HEAD'])
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mrc-rel-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  return dir
}

/** 造一个「远端」：update-ref 本地 refs/remotes/origin/<branch>（插件不 fetch，只看本地远端引用）。 */
function remoteRef(dir: string, branch: string, sha: string): void {
  git(dir, ['update-ref', `refs/remotes/origin/${branch}`, sha])
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

/** 基础仓库：main 从 base 分叉（改 .env），dev 从 base；feat 从 dev 前进并改 .env + 新增迁移。 */
function buildScenarioRepo(): { dir: string; devSha: string; mainSha: string; featBase: string } {
  const dir = makeRepo()
  git(dir, ['remote', 'add', 'origin', 'https://example.com/acme/web.git'])
  commit(dir, '.env', 'A=1\n', 'base env')
  commit(dir, 'db/migrations/001.sql', 'create table t1;\n', 'base migration')
  commit(dir, 'src/main.ts', '// base\n', 'base code')
  const baseSha = git(dir, ['rev-parse', 'HEAD'])

  git(dir, ['checkout', '-q', '-b', 'main'])
  commit(dir, '.env', 'A=1\nB=main\n', 'main env')
  const mainSha = git(dir, ['rev-parse', 'HEAD'])

  git(dir, ['checkout', '-q', '-b', 'dev', baseSha])
  commit(dir, 'src/main.ts', '// dev\n', 'dev code')
  const devSha = git(dir, ['rev-parse', 'HEAD'])

  git(dir, ['checkout', '-q', '-b', 'feat', devSha])
  commit(dir, '.env', 'A=1\nB=feat\n', 'feat env')
  commit(dir, 'db/migrations/002.sql', 'create table t2;\n', 'feat migration')
  commit(dir, 'src/main.ts', '// feat\n', 'feat code')
  const featSha = git(dir, ['rev-parse', 'HEAD'])

  remoteRef(dir, 'main', mainSha)
  remoteRef(dir, 'dev', devSha)
  remoteRef(dir, 'feat', featSha) // feat 已推送
  // feat 在推送后又提交一个（未推送）：HEAD 领先 origin/feat。
  const featBase = featSha
  commit(dir, 'src/extra.ts', '// extra\n', 'unpushed')
  return { dir, devSha, mainSha, featBase }
}

test('globToRegExp 支持 **、*、?', () => {
  assert.ok(globToRegExp('config/**').test('config/app.yml'))
  assert.ok(globToRegExp('config/**').test('config/nested/app.yml'))
  assert.ok(!globToRegExp('config/**').test('src/config/app.yml'))
  assert.ok(globToRegExp('.env.*').test('.env.local'))
  assert.ok(!globToRegExp('.env.*').test('.env'))
  assert.ok(globToRegExp('application*.yml').test('application-prod.yml'))
  assert.ok(globToRegExp('*.up.sql').test('db/001.up.sql'))
  assert.ok(globToRegExp('**/migrate/**').test('a/b/migrate/c/x.sql'))
  assert.ok(!globToRegExp('*.up.sql').test('db/001.down.sql'))
})

test('发布检查：ahead、配置变更摘录、迁移项、未合并、有冲突', async () => {
  const { dir, mainSha } = buildScenarioRepo()
  try {
    const result = await runReleaseCheck(dir, 'feat', DEFAULT_RELEASE_RULES)
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors))

    // 远端同步：feat 推送后又提交一个 → ahead 1。
    assert.equal(result.remoteSync?.status, 'ahead')
    assert.equal(result.remoteSync?.ahead, 1)

    // 配置变更：相对 origin/dev 只列出 .env（src/main.ts 不在 patterns）。
    assert.deepEqual(result.configChanges?.map((c) => c.file), ['.env'])
    const snippet = result.configChanges?.[0]?.snippet ?? ''
    assert.ok(snippet.includes('+B=feat'), snippet)
    assert.ok(snippet.length <= 400) // 摘录截断（20 行内）

    // 迁移项：新增的 db/migrations/002.sql。
    assert.deepEqual(result.migrations, ['db/migrations/002.sql'])

    // 合并状态（对比对象 origin/dev）：feat 未合入 dev。
    const devState = result.mergeStates.find((m) => m.target === 'dev')
    assert.equal(devState?.checked, true)
    assert.equal(devState?.state, 'not-merged')
    // test 目标没有远端引用 → checked false。
    const testState = result.mergeStates.find((m) => m.target === 'test')
    assert.equal(testState?.checked, false)

    // 冲突模拟：feat 与 main 都改了 .env。
    assert.ok(result.conflicts !== null)
    assert.deepEqual(result.conflicts?.files, ['.env'])
    void mainSha
  } finally {
    cleanup(dir)
  }
})

test('发布检查：已合并且远端同步 / 已合并但本地未推送 / behind', async () => {
  const { dir, devSha } = buildScenarioRepo()
  try {
    // dev 分支：devSha 即 dev 的提交；把本地 HEAD 放回 feat 推送点并模拟「已合入 dev」。
    // 场景 1（merged-synced）：本地分支 dev-local 指向 devSha（feat 的祖先已被 dev 包含）。
    git(dir, ['checkout', '-q', '-b', 'dev-local', devSha])
    git(dir, ['update-ref', 'refs/remotes/origin/dev-local', devSha])
    const synced = await runReleaseCheck(dir, 'dev-local', DEFAULT_RELEASE_RULES)
    const devState = synced.mergeStates.find((m) => m.target === 'dev')
    assert.equal(devState?.state, 'merged-synced')
    assert.equal(synced.remoteSync?.status, 'synced')
    assert.equal(synced.conflicts?.files.length ?? -1, 0) // dev-local 与 main 无冲突（没改 .env）

    // 场景 2（merged-unpushed）：feat 已合入 dev（dev 包含 feat 的提交），但 feat 本地领先 origin/feat。
    git(dir, ['checkout', '-q', '-b', 'feat2', 'feat'])
    // feat2 的祖先链：feat2 的提交在 dev 之前（dev 是 feat2 的后代？）——构造：dev 包含 feat2 的提交：
    // 把 origin/dev 更新为包含 feat2 的 sha（dev 分支 = feat2 + 1 提交，模拟「已合并」）。
    const feat2Sha = git(dir, ['rev-parse', 'HEAD'])
    git(dir, ['checkout', '-q', '-b', 'dev2', feat2Sha])
    commit(dir, 'src/dev2.ts', '// dev2\n', 'dev2 merge')
    const dev2Sha = git(dir, ['rev-parse', 'HEAD'])
    remoteRef(dir, 'dev', dev2Sha) // origin/dev 现在包含 feat2 的全部提交
    git(dir, ['update-ref', 'refs/remotes/origin/feat2', feat2Sha]) // feat2 的远端是旧 sha
    const unpushed = await runReleaseCheck(dir, 'feat2', DEFAULT_RELEASE_RULES)
    const state = unpushed.mergeStates.find((m) => m.target === 'dev')
    assert.equal(state?.state, 'merged-unpushed') // 已合入 dev 但 feat2 本地领先远端
    assert.equal(unpushed.remoteSync?.status, 'ahead')
    assert.equal(unpushed.remoteSync?.ahead, 1)

    // 场景 3（behind）：本地落后远端。
    git(dir, ['checkout', '-q', 'feat'])
    const localSha = git(dir, ['rev-parse', 'HEAD'])
    commit(dir, 'src/behind.ts', '// behind\n', 'remote ahead')
    const remoteSha = git(dir, ['rev-parse', 'HEAD'])
    git(dir, ['checkout', '-q', localSha])
    remoteRef(dir, 'feat', remoteSha)
    const behind = await runReleaseCheck(dir, 'feat', DEFAULT_RELEASE_RULES)
    assert.equal(behind.remoteSync?.status, 'behind')
    assert.equal(behind.remoteSync?.behind, 1)
  } finally {
    cleanup(dir)
  }
})

test('发布检查：无远端时显示 — 并给出错误说明', async () => {
  const dir = makeRepo()
  try {
    commit(dir, '.env', 'A=1\n', 'base')
    git(dir, ['checkout', '-q', '-b', 'dev'])
    git(dir, ['checkout', '-q', '-b', 'feat', 'dev'])
    commit(dir, '.env', 'A=2\n', 'feat env')
    // 没有 remote.origin.url。
    const result = await runReleaseCheck(dir, 'feat', DEFAULT_RELEASE_RULES)
    assert.equal(result.remoteSync?.status, 'none')
    assert.equal(result.configChanges, null)
    assert.ok(result.errors.some((e) => e.includes('origin')), JSON.stringify(result.errors))
  } finally {
    cleanup(dir)
  }
})

test('发布检查：无冲突时 conflicts.files 为空', async () => {
  const dir = makeRepo()
  try {
    git(dir, ['remote', 'add', 'origin', 'https://example.com/acme/web.git'])
    commit(dir, '.env', 'A=1\n', 'base env')
    const base = git(dir, ['rev-parse', 'HEAD'])
    git(dir, ['checkout', '-q', '-b', 'main'])
    commit(dir, '.env', 'A=1\nB=main\n', 'main env')
    const mainSha = git(dir, ['rev-parse', 'HEAD'])
    git(dir, ['checkout', '-q', '-b', 'feat', base])
    commit(dir, 'src/main.ts', '// feat\n', 'feat code') // 只改代码文件
    remoteRef(dir, 'main', mainSha)
    remoteRef(dir, 'dev', base)
    const result = await runReleaseCheck(dir, 'feat', DEFAULT_RELEASE_RULES)
    assert.deepEqual(result.conflicts, { files: [], failed: false })
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
  } finally {
    cleanup(dir)
  }
})

test('发布检查：merge-base 失败（fatal）不渲染「已合并」', async () => {
  const { dir } = buildScenarioRepo()
  try {
    // 本地分支不存在：merge-base/merge-tree 都 fatal（128）——失败项绝不能显示通过态。
    const result = await runReleaseCheck(dir, 'no-such-branch', DEFAULT_RELEASE_RULES)
    const devState = result.mergeStates.find((m) => m.target === 'dev')
    assert.equal(devState?.failed, true)
    assert.notEqual(devState?.state, 'merged-synced')
    assert.ok(result.errors.some((e) => e.includes('合并状态检查失败')), JSON.stringify(result.errors))
    assert.equal(result.conflicts?.failed, true)
    assert.ok(result.errors.some((e) => e.includes('冲突模拟失败')), JSON.stringify(result.errors))
  } finally {
    cleanup(dir)
  }
})

test('extractConflictFiles 识别多种 CONFLICT 格式', () => {
  const out = [
    'CONFLICT (content): Merge conflict in src/a.ts',
    'CONFLICT (modify/delete): src/b.ts deleted in HEAD and modified in abc123 as src/b.ts',
    'CONFLICT (rename/delete): src/c.ts deleted in HEAD and renamed in def456'
  ].join('\n')
  assert.deepEqual(extractConflictFiles(out), ['src/a.ts', 'src/b.ts', 'src/c.ts'])
  assert.deepEqual(extractConflictFiles('Auto-merging src/x.ts\n'), [])
})

test('parseLegacyMergeTree 解析旧式 changed in both 段', () => {
  const out = [
    'merged common ancestors:',
    '  abc',
    '',
    'changed in both:',
    '  base   100644 111 src/a.ts',
    '  our    100644 222 src/a.ts',
    '  their  100644 333 src/a.ts',
    '  "src/file with spaces.ts"'
  ].join('\n')
  assert.deepEqual(parseLegacyMergeTree(out), ['src/a.ts'])
  assert.deepEqual(parseLegacyMergeTree('nothing relevant'), [])
})

test('发布检查：分叉显示 diverged（ahead 与 behind 同时可见）', async () => {
  const { dir, featBase } = buildScenarioRepo()
  try {
    // 本地再提交一个；远端在 featBase 上开另一条线并推进。
    git(dir, ['checkout', '-q', 'feat'])
    commit(dir, 'src/local.ts', '// local\n', 'local only')
    git(dir, ['checkout', '-q', '-b', 'remote-line', featBase])
    commit(dir, 'src/remote.ts', '// remote\n', 'remote only')
    const remoteSha = git(dir, ['rev-parse', 'HEAD'])
    remoteRef(dir, 'feat', remoteSha)
    git(dir, ['checkout', '-q', 'feat'])
    const result = await runReleaseCheck(dir, 'feat', DEFAULT_RELEASE_RULES)
    assert.equal(result.remoteSync?.status, 'diverged')
    // buildScenarioRepo 里 feat 已有 1 个未推送提交（unpushed），加上本测试的 local.ts → ahead 2。
    assert.equal(result.remoteSync?.ahead, 2)
    assert.equal(result.remoteSync?.behind, 1)
  } finally {
    cleanup(dir)
  }
})

test('发布检查：detached HEAD 跳过远端对比项并提示', async () => {
  const { dir } = buildScenarioRepo()
  try {
    const sha = git(dir, ['rev-parse', 'feat'])
    git(dir, ['checkout', '-q', sha]) // detached HEAD
    const result = await runReleaseCheck(dir, 'HEAD', DEFAULT_RELEASE_RULES)
    assert.equal(result.remoteSync, null)
    assert.equal(result.mergeStates.length, 0)
    assert.equal(result.conflicts, null)
    assert.ok(result.errors.some((e) => e.includes('detached')), JSON.stringify(result.errors))
  } finally {
    cleanup(dir)
  }
})
