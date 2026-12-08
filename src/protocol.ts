// 面板 <-> worker 契约：src/panel.tsx 与 src/worker.ts 都读它。
import type { CardMode, CardsSnapshot, ReleaseCheck, ReleaseRules } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** 面板打开时的初始快照；worker 没缓存过就现取。mode / 活动窗口变化时强制按新设置重读。 */
    'cards.get': { input: { mode?: CardMode; activityWindowHours?: number }; output: CardsSnapshot }
    /** 切换显示范围（只看本次 / 全部）：设置 worker 的 mode 并按新模式重读。 */
    'cards.setMode': { input: { mode: CardMode; activityWindowHours?: number }; output: CardsSnapshot }
    /** 手动刷新：清掉 git 缓存强制重读一遍，返回新快照。 */
    'cards.refresh': { output: CardsSnapshot }
    /** 发布检查：对一个仓库执行只读 git 检查（结果缓存约 60s；失败不缓存）。 */
    'release.check': { input: { workspaceId: string; rules: ReleaseRules }; output: ReleaseCheck }
  }
  interface PluginPanelEvents {
    /** 每次重新读取后推给所有打开的 panel。 */
    'cards.changed': { snapshot: CardsSnapshot }
    /** 事件触发的重新读取失败：旧快照已失效，面板显示错误；下一次成功会清除。 */
    'cards.error': { message: string }
    /** 快照超过面板推送上限（256 KiB）：不静默丢弃，面板提示改用「刷新」手动获取。 */
    'cards.oversized': { cards: number; bytes: number }
  }
}
