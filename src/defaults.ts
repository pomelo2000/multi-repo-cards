// 发布检查默认规则：面板与 worker 共享（面板环境不能 import release.ts——它有 Node 依赖）。
// 面板以逗号分隔字符串持久化（与模式开关风格一致），worker 通过请求收到结构化规则。
import type { ReleaseRules } from './types'

export const DEFAULT_RELEASE_RULES: ReleaseRules = {
  targetBranches: ['dev', 'test'],
  mainBranch: 'main',
  configPatterns: [
    '.env',
    '.env.*',
    'config.*',
    'config/**',
    'application*.yml',
    'application*.yaml',
    'application*.properties',
    'application*.xml',
    'application*.json',
    'bootstrap*.yml',
    'bootstrap*.yaml',
    'settings.*',
    'values*.yaml',
    'values*.yml'
  ],
  migrationPatterns: [
    'db/migrations/**',
    'migrations/**',
    'prisma/migrations/**',
    'alembic/versions/**',
    'flyway/**',
    '**/migrate/**',
    '*.up.sql'
  ]
}

export const DEFAULT_TARGET_BRANCHES_STR = DEFAULT_RELEASE_RULES.targetBranches.join(',')
export const DEFAULT_MAIN_BRANCH_STR = DEFAULT_RELEASE_RULES.mainBranch
export const DEFAULT_CONFIG_PATTERNS_STR = DEFAULT_RELEASE_RULES.configPatterns.join(',')
export const DEFAULT_MIGRATION_PATTERNS_STR = DEFAULT_RELEASE_RULES.migrationPatterns.join(',')
