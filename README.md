# 多仓库任务卡片（multi-repo-cards）

Orca 桌面端右侧边栏面板：把一个开发任务涉及的多个仓库（每个仓库一个 Orca worktree）显示为卡片，
并随工作区与 agent 状态实时更新。

## 功能

- **卡片展示**：项目名、仓库地址（git remote origin）、worktree 路径、当前分支、负责 agent、
  状态（进行中 / PR 已开 / 完成 / 未开始，另有「需人工处理」标记）、PR 链接、最近活动
- **默认只看本次**：只显示本次任务用到的项目——聚焦工作区 ∪ 状态为进行中/待处理（working/permission）的
  工作区 ∪ 有未读（unread）的工作区；可在面板顶部切换「只看本次 / 显示全部」，选择会持久化
- **按任务 / 项目分组**：agent 带已派发任务（`agents.list` 的 `task.title`）则按任务分组，
  没有可靠任务归属数据的仓库按项目分组
- **实时更新**：订阅 workspace / agent 事件，去抖重读并推送；时间用 `RelativeTime`，不做轮询
- **PR 检测**：git `ls-remote` 比对本地 HEAD 与 PR 的 head/merge ref（GitHub `refs/pull/*`、
  GitLab `refs/merge-requests/*`、Bitbucket `refs/pull-requests/*`），合并或关闭的 PR 不再误报为「PR 已开」
- **发布检查**：每张卡片可展开「发布检查」区块（只读 git，不 fetch/推送）：相对目标分支的配置变更
  与 diff 摘录、新增迁移文件、远端同步（ahead/behind）、各目标分支合并状态、与主分支的冲突模拟
  （`git merge-tree`）；目标分支/主分支/文件模式可在面板设置区配置（默认 dev、test、main）

## 数据来源

| 字段 | 来源 |
|---|---|
| 工作区 / 分支 / 状态 / 最近活动 | Orca host API `workspace.list`（`includeStatus`） |
| 项目名 | Orca host API `project.list` |
| 负责 agent / 已派发任务 | Orca host API `agents.list`（host API 1.10 起按工作区查询） |
| 仓库地址 / PR 链接 | 读 worktree 的 git（`remote.origin.url`、`ls-remote`） |

权限为最小只读集：`workspace:read` + `agent:read`。

## 安装

插件发布到 GitHub 仓库后，可用 Orca 的插件安装命令从该仓库安装：

```sh
orca plugin install <github 仓库地址>
```

安装后需要在 Orca 的 Settings → Plugins 中批准（插件会明确列出申请的权限）。

## 开发

```sh
orca plugin test .        # 跑 src/*.test.ts(x)
orca plugin check .       # 按 src/panel.check.ts 的场景渲染面板
orca plugin validate .    # 校验清单
orca plugin inspect .     # 查看贡献与权限
npx tsc -p .              # 类型检查（.orca/types 由 orca plugin types . 生成）
```

`src/` 由 Orca 直接转译加载，没有构建步骤。Orca 按安装来源命名 publisher
（GitHub/GitLab owner，或文件夹的 `local`）。

## 许可

[MIT](LICENSE)
