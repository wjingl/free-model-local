/**
 * free-model-local — DSH 客户端半身（浏览器端设置页）。
 *
 * 插件管理器 → 本插件行 → 「配置」页输出四个真实数据区块：
 *  1. 概览：服务模式 / 假接口 / 管理控制台 / 目录同步 / 账号接入 / 当前链规模；
 *  2. 候选链路：总代理背后的逐条候选（渠道、可用性、TTFT、冷却）与单模型实测；
 *  3. 渠道账号：供应商接入、账号、限流窗口（只读，登录/签到在管理控制台）；
 *  4. 模型目录：全部原始模型 + 整理组 + 是否在链上 + 可用性筛选；
 *  5. 设置：总代理策略 / 手写链（选择器 + 预览 + 无效项回显）/ 选择器可见性 / 高级项。
 *
 * 数据面：host 半身 provide('freeModelLocal') + typert.register；这里 $mount 同一套
 * descriptors 后经 ctx.remote.freeModelLocal.* 取数。控件全部自写（不 import 宿主包），
 * 颜色只用 --dsw-alias-* / --dsw-specific-* token。
 *
 * 封装格式照抄 DSH client bundle 约定（window.__ModuleLoader__.load + 模块表），
 * React 由宿主提供（factory 的 require 解析）。
 */
window.__ModuleLoader__.load({ id: 'dsh-free-model-local', factory: (require) => {
  const modules = {
    'client/index.js': {
      imports: {},
      run(module, exports, require) {
        'use strict'
        const React = require('react')
        const el = React.createElement
        const Fragment = React.Fragment

        /* 水位 ratio 可能 >1（上报窗口按 head 取法报得保守，真实 prompt 会比它大）。
           直接写「水位 234%」读起来像 bug，所以 >100% 时改说「已超上报窗口」。 */
        const policyWaterText = policy => {
          const ratio = Number(policy?.ratio)
          if (!Number.isFinite(ratio) || ratio <= 0) return ''
          const pct = Math.round(ratio * 100)
          return ratio >= 1 ? `已超上报窗口（${pct}%）` : `${pct}%`
        }

        /* 「立即压缩」的目标比例：只落浏览器本地（localStorage），不写宿主配置 ——
           它是「这一次想压多狠」的手柄，不是全局默认；但刷新页面不该把它丢掉。 */
        const COMPACT_TARGET_KEY = 'free-model-local:compactTarget'
        const COMPACT_TARGET_DEFAULT = '0.45'
        const clampCompactTarget = value => {
          const parsed = Number.parseFloat(String(value ?? ''))
          if (!Number.isFinite(parsed)) return null
          return String(Math.max(0.1, Math.min(0.9, Math.round(parsed * 100) / 100)))
        }
        const readCompactTarget = () => {
          try {
            const store = typeof window !== 'undefined' ? window.localStorage : null
            const raw = store ? store.getItem(COMPACT_TARGET_KEY) : null
            return clampCompactTarget(raw) ?? COMPACT_TARGET_DEFAULT
          } catch { return COMPACT_TARGET_DEFAULT }
        }
        const writeCompactTarget = value => {
          const clamped = clampCompactTarget(value)
          if (clamped === null) return
          try {
            const store = typeof window !== 'undefined' ? window.localStorage : null
            if (store) store.setItem(COMPACT_TARGET_KEY, clamped)
          } catch { /* 隐私模式/存储配额满：静默降级，不影响压缩本身 */ }
        }

        /* 状态轮询：页面可见时每 5 秒拉一次 status，隐藏时停。
           抽成独立函数是为了可测：start 必须幂等（重复调用不叠第二个定时器），
           stop 必须把定时器清干净，不给宿主留泄漏的轮询。 */
        const STATUS_POLL_INTERVAL_MS = 5000
        const createStatusPoller = ({
          host, onStatus, intervalMs = STATUS_POLL_INTERVAL_MS,
          setTimer = setInterval, clearTimer = clearInterval,
          isVisible = () => true,
        } = {}) => {
          let timer = null
          let running = false
          let inFlight = false
          const stop = () => {
            running = false
            if (timer !== null) { clearTimer(timer); timer = null }
          }
          const tick = async () => {
            if (!running || inFlight) return
            if (!isVisible()) return
            inFlight = true
            try {
              const next = await host.status()
              if (running && typeof onStatus === 'function') onStatus(next)
            } catch { /* 轮询失败不打扰用户：下一轮再试 */ }
            finally { inFlight = false }
          }
          const start = () => {
            if (running) return          // 幂等：重复 start 不会再挂第二个定时器
            running = true
            timer = setTimer(tick, intervalMs)
          }
          return { start, stop, tick, isRunning: () => running }
        }

        /* 同一个 host 可能同时挂出两处 Page（插件行页 + 设置侧栏页）：
           共用一个轮询器，别把 status 拉两遍；每个 Page 各自订阅，人走干净。 */
        const isDocumentHidden = () => typeof document !== 'undefined' && document?.visibilityState === 'hidden'
        const statusPollers = new WeakMap()
        const acquireStatusPoller = (host, onStatus, options = {}) => {
          let entry = statusPollers.get(host)
          if (entry === undefined) {
            const subscribers = new Set()
            const poller = createStatusPoller({
              setTimer: options.setTimer,
              clearTimer: options.clearTimer,
              isVisible: options.isVisible ?? (() => !isDocumentHidden()),
              host,
              onStatus: next => { for (const fn of [...subscribers]) { try { fn(next) } catch { } } },
            })
            const onVisibility = () => { if (isDocumentHidden()) poller.stop(); else poller.start() }
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('visibilitychange', onVisibility)
            }
            entry = { poller, subscribers, onVisibility }
            statusPollers.set(host, entry)
          }
          entry.subscribers.add(onStatus)
          entry.poller.start()
          return () => {
            entry.subscribers.delete(onStatus)
            if (entry.subscribers.size === 0) {
              entry.poller.stop()
              if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('visibilitychange', entry.onVisibility)
              }
              statusPollers.delete(host)
            }
          }
        }

        /* ── remote 契约（必须与 host index.js 的 REMOTE_DESCRIPTORS 完全一致） ── */

        const jsonCodec = (name, parse = value => value) => ({
          mode: 'strict', typeSymbol: `dsh-free-model-local#${name}`, create: () => ({ parse }),
        })
        const parseTokenList = value => {
          if (!Array.isArray(value)) throw new Error('expected string[]')
          return value.map(token => String(token))
        }
        const parseModelId = value => {
          if (typeof value !== 'string' || value.trim() === '') throw new Error('expected model id')
          return value.trim()
        }
        const method = (name, parameters = [], cancellable = false) => ({
          id: `dsh-free-model-local#freeModelLocal/${name}`,
          service: 'freeModelLocal', namespace: 'freeModelLocal', method: name,
          invocation: { kind: 'direct' },
          result: jsonCodec(`${name[0].toUpperCase()}${name.slice(1)}Result`),
          parameters: parameters.map(parameter => ({
            name: parameter.name, wire: parameter.name, source: 'json', codec: jsonCodec(parameter.type, parameter.parse),
          })),
          ...(cancellable ? { cancellation: { parameter: 'signal' } } : {}),
        })
        const REMOTE = {
          package: 'dsh-free-model-local',
          descriptors: [
            method('status'),
            method('catalog'),
            method('accounts'),
            method('refreshCatalog', [], true),
            method('testModel', [{ name: 'model', type: 'ModelId', parse: parseModelId }], true),
            method('previewChain', [{ name: 'tokens', type: 'TokenList', parse: parseTokenList }]),
          ],
        }

        /* ── 主题 token 样式（明暗主题都只靠宿主变量） ─────────────────────── */

        const STYLES = `
.fml-root{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary)}
.fml-hero{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:flex-start;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.fml-title{font-size:15px;font-weight:600;letter-spacing:.2px}
.fml-sub{color:var(--dsw-alias-label-secondary);font-size:12px}
.fml-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fml-col{display:flex;flex-direction:column;gap:8px}
.fml-tabs{display:flex;gap:2px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1)}
.fml-tab{appearance:none;background:none;border:0;border-bottom:2px solid transparent;padding:8px 10px;margin-bottom:-1px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;border-radius:6px 6px 0 0}
.fml-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.fml-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.fml-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.fml-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:12px;display:flex;flex-direction:column;gap:8px;min-width:0}
.fml-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.fml-card-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.4px}
.fml-kv{display:flex;justify-content:space-between;gap:12px;min-width:0}
.fml-kv > span:first-child{color:var(--dsw-alias-label-secondary);flex:none}
.fml-kv > span:last-child{text-align:right;min-width:0;overflow-wrap:anywhere}
.fml-badge{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 8px;font-size:11px;line-height:18px;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base)}
.fml-badge[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.fml-badge[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.fml-badge[data-tone="err"]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.fml-badge[data-tone="brand"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.fml-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.fml-dot[data-tone="ok"]{background:var(--dsw-alias-state-success-primary)}
.fml-dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary)}
.fml-dot[data-tone="err"]{background:var(--dsw-alias-state-error-primary)}
.fml-list{display:flex;flex-direction:column;gap:6px}
.fml-item{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);min-width:0}
.fml-item[data-active="true"]{border-color:var(--dsw-alias-brand-primary)}
.fml-item.fml-dragging{opacity:.4;cursor:grabbing}
.fml-item.fml-drop-target{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px var(--dsw-alias-brand-primary,.2)}
.fml-index{flex:none;width:22px;height:22px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.fml-grow{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.fml-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;overflow-wrap:anywhere}
.fml-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 12px;font-size:12px;line-height:20px;cursor:pointer;white-space:nowrap}
.fml-btn:hover{border-color:var(--dsw-alias-brand-primary)}
.fml-btn:disabled{opacity:.45;cursor:default}
.fml-btn[data-primary="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.fml-btn[data-small="true"]{padding:1px 8px;font-size:11px;line-height:18px;border-radius:6px}
.fml-input,.fml-select,.fml-textarea{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px;padding:6px 8px;outline:none}
.fml-input:focus,.fml-select:focus,.fml-textarea:focus{border-color:var(--dsw-alias-brand-primary)}
.fml-input:disabled,.fml-textarea:disabled{opacity:.55}
.fml-textarea{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;min-height:116px;resize:vertical;line-height:1.7}
.fml-num{max-width:90px}
.fml-note{color:var(--dsw-alias-label-secondary);font-size:12px}
.fml-warn{color:var(--dsw-alias-state-warn-primary);font-size:12px}
.fml-err{color:var(--dsw-alias-state-error-primary);font-size:12px}
.fml-ok{color:var(--dsw-alias-state-success-primary);font-size:12px}
.fml-idle{color:var(--dsw-alias-state-idle-primary);font-size:12px}
.fml-section-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.4px;margin:2px 0}
.fml-switch{display:flex;align-items:center;gap:10px;cursor:pointer}
.fml-switch[data-disabled="true"]{opacity:.55;cursor:default}
.fml-switch-track{position:relative;width:34px;height:20px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);flex:none;transition:background .15s,border-color .15s}
.fml-switch-track[data-on="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.fml-switch-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s;box-shadow:0 0 0 1px var(--dsw-alias-border-l1)}
.fml-switch-track[data-on="true"] .fml-switch-knob{transform:translateX(14px)}
.fml-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.fml-field-label{font-size:12px;color:var(--dsw-alias-label-primary)}
.fml-icon{padding:0 8px;min-width:30px;line-height:24px}
.fml-file{display:inline-flex;align-items:center;cursor:pointer}
.fml-ok{color:var(--dsw-alias-state-success-primary);font-size:12px}
.fml-scroll{overflow-x:auto}
.fml-table{width:100%;border-collapse:collapse;font-size:12px;min-width:560px}
.fml-table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap;background:var(--dsw-alias-bg-layer-1)}
.fml-table td{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:top}
.fml-table tr:hover td{background:var(--dsw-alias-bg-layer-1)}
.fml-empty{padding:22px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px}
.fml-divider{height:1px;background:var(--dsw-alias-border-l1);margin:2px 0}
.fml-adv{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:0 12px}
.fml-adv summary{cursor:pointer;padding:10px 0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.fml-adv-body{display:flex;flex-direction:column;gap:10px;padding:0 0 12px}
.fml-preview{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);padding:10px;display:flex;flex-direction:column;gap:6px}
.fml-src{display:flex;gap:8px;align-items:baseline;font-size:12px}
.fml-foot{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.6}
.fml-credit{display:inline-flex;align-items:baseline;gap:4px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-variant-numeric:tabular-nums}
.fml-credit strong{font-size:13px;color:var(--dsw-alias-label-primary)}
.fml-credit span{font-size:11px;color:var(--dsw-alias-label-secondary)}
.fml-credit[data-empty="true"]{opacity:.6}
.fml-credit-packs{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.fml-live{display:inline-flex;align-items:center;gap:4px;flex:0 1 auto;width:auto;max-width:100%;min-width:0;padding:1px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;vertical-align:middle}
.fml-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:14px;line-height:1}
.fml-icon-btn:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary)}
.fml-icon-btn[data-state='ok']{color:var(--dsw-specific-success,#3fb950)}
.fml-icon-btn[data-state='fail']{color:var(--dsw-specific-danger,#f85149)}
.fml-icon-btn:disabled{cursor:progress;opacity:.7}
.fml-icon-glyph{display:block;font-size:15px;line-height:1}
.fml-pagebar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:0 0 10px}
.fml-pagebar-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.fml-pagebar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fml-pagebar-note{font-size:11px;color:var(--dsw-alias-label-secondary);max-width:36ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fml-live-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-specific-success,#3fb950);flex:none}
.fml-live-working{border-color:var(--dsw-specific-success,#3fb950)}
.fml-live-other .fml-live-dot{background:var(--dsw-alias-label-tertiary,#8b949e)}
.fml-live-name{min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis}
.fml-live-working .fml-live-dot{animation:fml-pulse 1.4s ease-in-out infinite}
.fml-live-flag{font-size:11px;padding:0 4px;border-radius:6px;background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.16));color:var(--dsw-alias-label-secondary)}
@keyframes fml-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.fml-live-channel{color:var(--dsw-alias-label-secondary)}
.fml-live-sep{opacity:.5}
.fml-live-name{color:var(--dsw-alias-label-primary);white-space:nowrap}
/* 会话头部要和标题抢横向空间：按标题行宽度分级收敛，完整模型名始终在 title 提示里。
   原则是会话标题优先——胶囊绝不挤压标题，也绝不溢出到右侧栏。 */
@container (max-width: 900px){
  .fml-live{max-width:12rem}
}
@container (max-width: 680px){
  .fml-live{max-width:10rem}
}
@container (max-width: 560px){
  .fml-live{max-width:9rem}
  .fml-live-name,.fml-live-sep{display:none}
}
@container (max-width: 460px){
  .fml-live{max-width:6rem;padding:1px 6px;gap:3px}
  .fml-live-flag{display:none}
}
@container (max-width: 320px){
  .fml-live{max-width:2rem;padding:1px 4px}
  .fml-live-channel,.fml-live-sep,.fml-live-name,.fml-live-flag{display:none}
}
/* ── 输入区助手：历史提示词浮层 + 队列徽标 ───────────────────────────── */
.fml-assist{position:relative;display:inline-flex;align-items:center;gap:2px}
.fml-queue-btn{border-color:var(--dsw-alias-border-l1)}
.fml-continue-btn:hover{color:var(--dsw-specific-accent,#4c8dff)}
.fml-badge-num{font-size:11px;font-weight:600;line-height:1;padding:1px 4px;border-radius:999px;background:var(--dsw-specific-accent,#4c8dff);color:#fff;font-variant-numeric:tabular-nums}
.fml-hist{position:fixed;z-index:10000;bottom:96px;display:flex;flex-direction:column;max-height:min(46vh,360px);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 12px 32px rgba(0,0,0,.18);overflow:hidden}
.fml-hist-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
.fml-hist-hint{opacity:.75}
.fml-hist-list{display:flex;flex-direction:column;overflow-y:auto;padding:4px}
.fml-hist-item{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:8px;cursor:pointer;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-primary)}
.fml-hist-item:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.14))}
.fml-hist-item-active{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.16));box-shadow:inset 2px 0 0 var(--dsw-specific-accent,#4c8dff)}
.fml-hist-idx{flex:none;width:16px;text-align:right;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.fml-hist-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fml-hist-uses{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.fml-assist-note{position:absolute;right:0;bottom:calc(100% + 6px);width:max-content;max-width:min(80vw,30rem);padding:4px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary);box-shadow:0 4px 12px rgba(0,0,0,.12)}
.fml-drag-item{display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);cursor:grab}
.fml-drag-item:active{cursor:grabbing}
.fml-drag-handle{color:var(--dsw-alias-label-secondary);flex:none}
.fml-credit-packs span{white-space:nowrap}
.fml-pkg{font-size:11px;color:var(--dsw-alias-label-secondary)}
.fml-group{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.fml-group-head{display:flex;align-items:center;gap:8px;justify-content:space-between;padding:8px 10px;cursor:pointer;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1)}
.fml-group-head:hover{background:var(--dsw-alias-bg-overlay)}
.fml-group-name{font-weight:600;font-size:12px}
.fml-group-meta{font-size:11px;color:var(--dsw-alias-label-secondary)}
.fml-group-body{padding:0}
.fml-table[data-density="tight"] td{padding:4px 8px}
.fml-modal{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);padding:16px}
.fml-modal-card{width:min(680px,100%);max-height:82vh;overflow:auto;display:flex;flex-direction:column;gap:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:16px;box-shadow:0 12px 40px rgba(0,0,0,.25)}
/* ── 侧边栏密度（可在设置页关闭）：压缩「插件 / 自动化任务 / roost」这类
   面板条目，以及工作区会话列表的标题行与行高，把纵向空间还给主工作区。
   选择器用 [class*="_xxx"] 匹配 CSS Module 的类名后缀，不依赖哈希前缀，
   DSH 升级换前缀也照样命中；整组规则限定在侧边栏列内，不波及正文。
   开关走根属性 data-fml-compact-sidebar，由设置页即时切换，不必重载。 ─── */
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_panelList"]{gap:0 !important;margin-bottom:4px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_logoRow"]{height:34px !important;margin-bottom:2px !important;padding:2px 0 2px 4px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_brandName"]{height:20px !important;font-size:15px !important;line-height:20px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_topStrip"]{height:32px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_panelRow"]{min-height:26px !important;padding:2px 8px !important;line-height:18px !important;font-size:13px !important;gap:6px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_panelTitle"]{font-size:13px !important;line-height:18px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_panelGlyph"] svg{width:14px !important;height:14px !important}
/* 只压「新会话」这个按钮本身：类名 _newSession 同时是 _newSessionLabel /
   _newSessionContent / _newSessionLabelMask 的前缀，用 [class*=…] 会连带压到内层
   文字容器（内层被塞进固定 height/padding 后字样就会偏移）。限定 button 即可。 */
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] button[class*="_newSession"]{height:28px !important;margin:0 2px 6px !important;padding:0 10px !important;font-size:13px !important;line-height:18px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_newSessionContent"]{gap:5px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_newSessionLabel"]{font-size:13px !important;line-height:18px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_sectionHeader"]{height:24px !important;margin:0 0 2px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_sectionLabel"]{line-height:16px !important;font-size:11px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_projectRow"]{height:26px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_sessionRow"]{height:26px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_title"]{font-size:13px !important;line-height:18px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_renameInput"]{font-size:13px !important;line-height:18px !important}
html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_footArea"] [class*="_panelRow"]{min-height:24px !important}
`

        /* ── 小工具 ────────────────────────────────────────────────────────── */

        const AVAILABILITY = {
          listed: { label: '可用', tone: 'ok' },
          healthy: { label: '可用', tone: 'ok' },
          throttled: { label: '限流', tone: 'warn' },
          'region-blocked': { label: '地区受限', tone: 'err' },
          unknown: { label: '未知', tone: '' },
        }
        const POLICY_LABEL = { auto: '自动（账号 → Kilo → 匿名）', accounts: '仅渠道账号', public: '仅公共车道', custom: '手写链路' }

        const availabilityOf = value => AVAILABILITY[value] ?? AVAILABILITY.unknown

        const PROVIDER_LABELS = {
          trae: 'TRAE', buddy: 'CodeBuddy', codebuddy: 'CodeBuddy', minimax: 'MiniMax',
          opencode: 'OpenCode', workbuddy: 'WorkBuddy', loomy: 'Loomy', lobsterai: 'LobsterAI',
          codearts: 'CodeArts', qoder: 'Qoder', qodercn: 'Qoder CN', cline: 'Cline',
          zcode: 'ZCode', raccoon: 'Raccoon',
        }
        const providerLabel = id => PROVIDER_LABELS[id] ?? String(id ?? '')

        // 浏览器 OAuth 登录（account.create → loginUrl → login.poll）支持的渠道；
        // OpenCode 单独处理（匿名通道 / sk- key），不走 account.create。
        const OAUTH_PROVIDERS = [
          'trae', 'buddy', 'workbuddy', 'codebuddy', 'codearts', 'lobsterai',
          'qoder', 'qodercn', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini',
        ]

        function fmtNumber(value) {
          const number = Number(value) || 0
          if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`
          if (number >= 1000) return `${Math.round(number / 1000)}K`
          return String(number)
        }

        /* 积分是「钱」，不能沿用 token 的 K/M 进位——37 积分被写成 "0" 就是用户以为没领到的直接原因。
           这里只保留两位小数（37.0356 → 37.04），大额仍按千分位展开。 */
        function fmtCredit(value) {
          const number = Number(value) || 0
          if (!Number.isFinite(number)) return '0'
          if (Math.abs(number) >= 1000) return number.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
          const rounded = Math.round(number * 100) / 100
          return String(rounded)
        }

        function fmtDuration(ms) {
          const value = Number(ms) || 0
          if (value <= 0) return '0 秒'
          if (value < 60_000) return `${Math.ceil(value / 1000)} 秒`
          if (value < 3_600_000) return `${Math.round(value / 60_000)} 分钟`
          if (value < 86_400_000) return `${(value / 3_600_000).toFixed(1)} 小时`
          return `${(value / 86_400_000).toFixed(1)} 天`
        }

        function fmtAgo(ms) {
          const value = Number(ms) || 0
          if (value <= 0) return '从未'
          return `${fmtDuration(Date.now() - value)}前`
        }

        /** 只到天：积分包到期日这种粒度用不到时分。 */
        function fmtDay(ms) {
          const value = Number(ms) || 0
          if (value <= 0) return ''
          try {
            return new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
          } catch { return '' }
        }

        function fmtClock(ms) {
          const value = Number(ms) || 0
          if (value <= 0) return '—'
          try {
            return new Date(value).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
          } catch { return String(value) }
        }

        /* ── 基础控件（自写；markup/行为对齐宿主） ─────────────────────────── */

        function Badge({ text, tone = '', dot = false }) {
          return el('span', { className: 'fml-badge', 'data-tone': tone },
            dot ? el('span', { className: 'fml-dot', 'data-tone': tone }) : null,
            text)
        }

        function Switch({ checked, onChange, label, hint, disabled = false }) {
          return el('div', {
            className: 'fml-switch', 'data-disabled': disabled ? 'true' : 'false',
            role: 'switch', 'aria-checked': checked === true, tabIndex: disabled ? -1 : 0,
            onClick: () => { if (!disabled) onChange(!checked) },
            onKeyDown: event => {
              if (disabled) return
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onChange(!checked) }
            },
          },
          el('span', { className: 'fml-switch-track', 'data-on': checked === true ? 'true' : 'false' },
            el('span', { className: 'fml-switch-knob' })),
          el('span', { className: 'fml-col', style: { gap: 0 } },
            el('span', null, label),
            hint ? el('span', { className: 'fml-note' }, hint) : null))
        }

        function Field({ label, hint, children }) {
          return el('label', { className: 'fml-field' },
            el('span', { className: 'fml-field-label' }, label),
            children,
            hint ? el('span', { className: 'fml-note' }, hint) : null)
        }

        function KV({ label, children }) {
          return el('div', { className: 'fml-kv' }, el('span', null, label), el('span', null, children))
        }

        function Card({ title, extra, children }) {
          return el('div', { className: 'fml-card' },
            el('div', { className: 'fml-card-head' },
              el('span', { className: 'fml-card-title' }, title),
              extra ?? null),
            children)
        }

        function ErrorLine({ text }) {
          return text ? el('div', { className: 'fml-err' }, text) : null
        }

        /* ── 标签页 ────────────────────────────────────────────────────────── */

        const TABS = [
          ['overview', '概览'],
          ['chain', '候选链路'],
          ['accounts', '渠道账号'],
          ['models', '模型目录'],
          ['settings', '设置'],
        ]

        function Tabs({ value, onChange }) {
          return el('div', { className: 'fml-tabs', role: 'tablist' },
            TABS.map(([id, label]) => el('button', {
              key: id, role: 'tab', className: 'fml-tab', 'data-active': value === id ? 'true' : 'false',
              'aria-selected': value === id, onClick: () => onChange(id),
            }, label)))
        }

        /* ── 概览 ──────────────────────────────────────────────────────────── */

        function OverviewTab({ status, catalog, accounts, busy, onRefresh, onRestart, onOpenConsole, onSwitch }) {
          if (status === null) return el('div', { className: 'fml-empty' }, '正在读取本地服务状态…')
          const modeLabel = status.mode === 'local' ? '随宿主进程运行' : status.mode === 'attached' ? '挂接已有服务' : status.mode === 'remote' ? '共联独立服务' : '未启动'
          const modeTone = status.mode === 'off' ? 'err' : status.mode === 'remote' ? 'warn' : 'ok'
          const channelState = status.channels?.state ?? 'unknown'
          const chain = status.chain ?? { links: [] }
          const catalogRows = new Map((catalog?.rows ?? []).map(row => [row.id, row]))
          const firstLinks = (chain.links ?? []).slice(0, 6)
          return el(Fragment, null,
            el('div', { className: 'fml-hero' },
              el('div', { className: 'fml-col', style: { gap: 4 } },
                el('div', { className: 'fml-row' },
                  el('span', { className: 'fml-title' }, '本地免费总代理'),
                  el('span', { className: 'fml-sub' }, `v${status.version || '—'}`),
                  status?.build?.stale === true
                    ? el('span', { className: 'fml-badge', 'data-tone': 'warn', title: '磁盘上的插件文件比宿主正在跑的代码新：点右上角 ⟳ 全局刷新才会装上' }, '代码已改，待刷新')
                    : null,
                  el('span', { className: 'fml-badge', 'data-tone': modeTone }, el('span', { className: 'fml-dot', 'data-tone': modeTone }), modeLabel)),
                el('div', { className: 'fml-sub' }, `假接口 ${status.url || '—'}　·　端口 ${status.port || '—'}　·　数据目录 ${status.dataDir || '—'}`),
                el('div', { className: 'fml-sub' }, `宿主进程 ${status.pid || '—'}　·　已运行 ${fmtDuration(status.uptimeMs)}　·　目录同步 ${fmtAgo(status.catalogSyncedAt)}`)),
              el('div', { className: 'fml-row' },
                el('button', { className: 'fml-btn', 'data-primary': 'true', onClick: onOpenConsole, disabled: !status.managementUrl }, '打开管理控制台'),
                el('button', { className: 'fml-btn', onClick: onRefresh, disabled: busy === 'refresh' }, busy === 'refresh' ? '刷新中…' : '刷新状态'),
                el('button', { className: 'fml-btn', onClick: onRestart, disabled: busy === 'restart', title: '重新拉起本地服务与渠道 worker（改过 core 或 worker.mjs 后需要）' }, busy === 'restart' ? '重启中…' : '重启本地服务'))),
            el('div', { className: 'fml-grid' },
              el(Card, {
                title: '账号接入',
                extra: el('button', { className: 'fml-btn', 'data-small': 'true', onClick: () => onSwitch('accounts') }, '明细'),
              },
              el(KV, { label: '渠道账号' }, `${status.counts?.accountsEnabled ?? 0} 启用 / ${status.counts?.accounts ?? 0} 总计`),
              el(KV, { label: '渠道状态' }, el(Badge, { text: channelState === 'ready' ? '就绪' : channelState, tone: channelState === 'ready' ? 'ok' : 'warn', dot: true })),
              el(KV, { label: '供应商' }, accounts?.totals ? `${accounts.totals.providers} 个 / ${accounts.totals.models} 模型` : '读取中…'),
              accounts?.error ? el('div', { className: 'fml-warn' }, accounts.error) : null),
              el(Card, {
                title: '总代理候选',
                extra: el('button', { className: 'fml-btn', 'data-small': 'true', onClick: () => onSwitch('chain') }, '链路'),
              },
              el(KV, { label: '链规模' }, `${(chain.links ?? []).length} / ${chain.maxChain ?? '—'} 条`),
              el(KV, { label: '策略' }, POLICY_LABEL[chain.policy] ?? chain.policy),
              chain.configured ? el(KV, { label: '配置' }, chain.fallback === true ? el('span', { className: 'fml-warn' }, '回退自动') : '手写') : null,
              chain.warnings?.length ? el('div', { className: 'fml-warn' }, `${chain.warnings.length} 条链路告警`) : null),
              el(Card, { title: '模型目录' },
              el(KV, { label: '原始 / 整理' }, `${status.counts?.raw ?? 0} / ${status.counts?.curated ?? 0}`),
              el(KV, { label: '整理组 / 车道' }, `${status.counts?.groups ?? 0} / ${status.counts?.lanes ?? 0}`),
              el(KV, { label: '可用性' }, `可用 ${status.availability?.listed ?? 0} · 限流 ${status.availability?.throttled ?? 0} · 受限 ${status.availability?.['region-blocked'] ?? 0}`),
              el('div', { className: 'fml-note' }, `探测 ${fmtAgo(status.probedAt)}`)),
              el(Card, { title: '运行状态' },
              el(KV, { label: '最近刷新' }, fmtAgo(status.lastRefreshAt)),
              el(KV, { label: '本地冷却' }, `${status.cooling?.length ?? 0} 条`),
              el(KV, { label: '额度窗口' }, `${status.accountLimits?.length ?? 0} 条`),
              el(KV, { label: '情报时间' }, status.scheduling?.intelAt ? fmtAgo(status.scheduling.intelAt) : '尚未采集'),
              status.lastRefreshError ? el('div', { className: 'fml-warn' }, status.lastRefreshError) : el('div', { className: 'fml-ok' }, '数据面正常'))),
            (status.accountLimits?.length ?? 0) > 0 || (status.channelHealth ?? []).some(item => item.level > 0)
              ? el('div', { className: 'fml-card' },
                el('div', { className: 'fml-card-head' },
                  el('span', { className: 'fml-card-title' }, '额度窗口与渠道健康'),
                  el('span', { className: 'fml-sub' }, '来自账号池的官方限流与余额，智能调度据此排序')),
                (status.channelHealth ?? []).filter(item => item.level > 0).map(item => el('div', { key: item.channel, className: 'fml-item' },
                  el('span', { className: 'fml-mono' }, item.channel),
                  el('div', { className: 'fml-grow' }, el('span', { className: 'fml-sub' }, '该渠道当前不参与优先调度')),
                  el(Badge, { text: item.label, tone: 'warn' }))),
                (status.accountLimits ?? []).map(item => el('div', { key: item.id, className: 'fml-item' },
                  el('span', { className: 'fml-mono' }, item.id),
                  el('div', { className: 'fml-grow' }, el('span', { className: 'fml-sub' }, `额度窗口剩 ${fmtDuration(item.remainingMs)}（至 ${fmtClock(item.until)}）`)),
                  el(Badge, { text: '已避开', tone: 'warn' }))))
              : null,
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-card-head' },
                el('span', { className: 'fml-card-title' }, '当前链路顺序'),
                el('span', { className: 'fml-sub' }, '提交前静默 25 秒自动换下一候选；按失败原因分档冷却')),
              firstLinks.length === 0
                ? el('div', { className: 'fml-empty' }, '链为空：服务可能尚未同步目录，或没有任何可用候选。')
                : el('div', { className: 'fml-list' }, firstLinks.map((id, index) => {
                  const row = catalogRows.get(id)
                  const availability = availabilityOf(row?.availability)
                  return el('div', { key: id, className: 'fml-item' },
                    el('span', { className: 'fml-index' }, String(index + 1)),
                    el('div', { className: 'fml-grow' },
                      el('span', { className: 'fml-mono' }, id),
                      el('span', { className: 'fml-sub' }, row ? `${row.channel} · ${row.name}` : '目录中暂无明细')),
                    availability.tone !== '' ? el(Badge, { text: availability.label, tone: availability.tone }) : null)
                })),
              (chain.links?.length ?? 0) > firstLinks.length
                ? el('div', { className: 'fml-note' }, `其余 ${chain.links.length - firstLinks.length} 条见「候选链路」页`)
                : null,
              chain.warnings?.length ? el('div', { className: 'fml-warn' }, `链路告警：${chain.warnings.join('；')}`) : null))
        }

        /* ── 候选链路 ──────────────────────────────────────────────────────── */

        function ChainTab({ status, catalog, busy, onRefresh, onSwitch, onTest, tests }) {
          if (status === null) return el('div', { className: 'fml-empty' }, '正在读取链路…')
          const chain = status.chain ?? { links: [] }
          const rows = new Map((catalog?.rows ?? []).map(row => [row.id, row]))
          return el('div', { className: 'fml-col', style: { gap: 12 } },
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, `候选链 ${(chain.links ?? []).length} 条`),
                  el('span', { className: 'fml-sub' }, `${POLICY_LABEL[chain.policy] ?? chain.policy}　·　上限 ${chain.maxChain ?? '—'} 条　·　${chain.configured ? (chain.fallback ? '手写全部未命中，已回退自动' : '来自设置页手写') : '由可用性自动排序'}`)),
                el('div', { className: 'fml-row' },
                  el('button', { className: 'fml-btn', onClick: () => onSwitch('settings') }, '编辑链路'),
                  el('button', { className: 'fml-btn', onClick: onRefresh, disabled: busy === 'refresh' }, busy === 'refresh' ? '刷新中…' : '重新探测'))),
              chain.warnings?.length
                ? el('div', { className: 'fml-warn' }, chain.warnings.map((warning, index) => el('div', { key: index }, `· ${warning}`)))
                : null,
              chain.sources?.length
                ? el('div', { className: 'fml-note' }, `解析来源：${chain.sources.map(source => `${source.token}${source.count > 0 ? `(${source.count})` : source.error ? '(未命中)' : ''}`).join('　')}`)
                : null),
            (chain.links ?? []).length === 0
              ? el('div', { className: 'fml-empty' }, '链为空。请在「设置」里填写候选或检查目录同步。')
              : el('div', { className: 'fml-list' }, chain.links.map((id, index) => {
                const row = rows.get(id)
                const availability = availabilityOf(row?.availability)
                const test = tests?.[id]
                return el('div', { key: id, className: 'fml-item', 'data-active': (status.cooling ?? []).some(item => item.id === id) ? 'false' : 'false' },
                  el('span', { className: 'fml-index' }, String(index + 1)),
                  el('div', { className: 'fml-grow' },
                    el('div', { className: 'fml-row' },
                      el('span', { className: 'fml-mono' }, id),
                      row ? el('span', { className: 'fml-badge' }, row.channel) : null,
                      availability.tone !== '' ? el(Badge, { text: availability.label, tone: availability.tone }) : null,
                      row?.coolingUntil ? el(Badge, { text: `冷却 ${fmtDuration(row.coolingUntil - Date.now())}`, tone: 'warn' }) : null),
                    el('span', { className: 'fml-sub' },
                      row
                        ? `${row.name}　·　上下文 ${fmtNumber(row.contextWindow)}　·　${row.ttftMs ? `TTFT ${row.ttftMs}ms` : 'TTFT 未探测'}　·　${row.vision ? '支持图片' : '仅文本'}`
                        : '目录中暂无明细（下次刷新补齐）'),
                    test?.result
                      ? el('div', { className: test.result.ok ? 'fml-ok' : 'fml-err' },
                        test.result.ok
                          ? `实测通过 ${test.result.latencyMs ? `· ${test.result.latencyMs}ms` : ''}${test.result.text ? `　“${test.result.text.slice(0, 60)}”` : ''}`
                          : `实测失败：${test.result.error || '无响应'}`)
                      : null,
                    test?.error ? el('div', { className: 'fml-err' }, test.error) : null),
                  el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    disabled: test?.busy === true,
                    onClick: () => onTest(id),
                  }, test?.busy ? '测试中…' : '实测'))
              })),
            el('div', { className: 'fml-foot' },
              '规则：候选按「提交前静默 25 秒」换路（思考增量不算提交）。失败按原因分档冷却 —— 额度用尽 / 限流 45 分钟、模型下架或地区受限 6 小时、账号未激活 20 分钟、上游断流 15 分钟（已提交过则压到 3 分钟继续续写）。账号级额度窗口（官方明确封到某时刻的模型）在智能调度开启时会一直避开，不会白撞。上游断流后用「尾部引用」换路续写（只带已写内容的结尾，不让新模型重写前半段）；秒回空流这种不花钱的空尝试另外计额度，不会把后面真正能用的候选挡在门外。开启粘性领路后，真正跑通的候选会被钉在链首（同渠道复用能吃满上游前缀缓存，换渠道等于重新编码整段上下文），只有它冷却 / 余额为 0 / 连续失败 2 次才让位给同档下一条。全链都不通时保留已产出的回答并如实说明，不伪造额度。'))
        }

        /* ── 渠道账号登录（在设置页内完成，不跳控制台） ───────────────────── */

        // 浏览器 OAuth：account.create 返回 {accountId, loginUrl} → 打开登录页 → login.poll 轮询。
        // 服务端登录流程在后台跑，凭据就绪 poll 才返回 done；未完成是 {done:false}。
        function OAuthLogin({ host, provider, onDone }) {
          const [phase, setPhase] = React.useState('idle')
          const [error, setError] = React.useState('')
          const [session, setSession] = React.useState(null)
          const busy = phase === 'creating' || phase === 'waiting'
          const start = async () => {
            setPhase('creating')
            setError('')
            try {
              const created = await host.createAccount(provider)
              const accountId = created?.accountId
              const loginUrl = created?.loginUrl
              if (typeof accountId !== 'string' || accountId === '') throw new Error('服务端没有返回 accountId')
              if (typeof loginUrl === 'string' && loginUrl !== '') {
                try { window.open(loginUrl, '_blank', 'noopener') } catch { /* 弹窗被拦截时仍可手动复制 */ }
              }
              setSession({ accountId, loginUrl: typeof loginUrl === 'string' ? loginUrl : '' })
              setPhase('waiting')
            } catch (caught) {
              setError(String(caught?.message ?? caught))
              setPhase('idle')
            }
          }
          React.useEffect(() => {
            if (phase !== 'waiting' || session === null) return undefined
            let alive = true
            const poll = async () => {
              try {
                const result = await host.pollLogin(session.accountId, provider)
                if (!alive) return
                if (result?.done === true) {
                  if (result.success === true) {
                    setPhase('done')
                    // 带上 provider：登录成功后要立刻只给这个渠道补签到
                    onDone(`${providerLabel(provider)} 账号已接入`, provider)
                  } else {
                    setError(String(result?.error ?? '登录未完成，请重试'))
                    setPhase('idle')
                  }
                }
              } catch (caught) {
                if (alive) setError(String(caught?.message ?? caught))
              }
            }
            void poll()
            const timer = setInterval(poll, 2500)
            return () => { alive = false; clearInterval(timer) }
          }, [phase, session, provider])
          return el('div', { className: 'fml-col', style: { gap: 6 } },
            el('div', { className: 'fml-row' },
              el('button', {
                className: 'fml-btn', 'data-small': 'true', 'data-primary': 'true',
                disabled: busy, onClick: start,
              }, busy ? (phase === 'creating' ? '创建登录…' : '等待浏览器登录…') : '登录 / 添加账号')),
            session?.loginUrl
              ? el('div', { className: 'fml-col', style: { gap: 4 } },
                el('span', { className: 'fml-note' }, '已在新窗口打开登录页；若被浏览器拦截，点下面链接手动打开。'),
                el('a', { href: session.loginUrl, target: '_blank', rel: 'noopener noreferrer', className: 'fml-mono fml-sub' }, session.loginUrl))
              : null,
            phase === 'waiting' ? el('span', { className: 'fml-note' }, '请在浏览器里完成授权，回到这里会自动显示结果（每 2.5 秒检查一次）。') : null,
            error ? el('span', { className: 'fml-err' }, error) : null)
        }

        // OpenCode：官方免费模型不需要账号，服务端只有「匿名通道」与「sk- API Key」两种接入方式，
        // 没有 OAuth 登录。匿名通道的限额按出口 IP 计算（换身份/指纹不增加配额）。
        function OpenCodeLogin({ host, onDone }) {
          const [busy, setBusy] = React.useState('')
          const [error, setError] = React.useState('')
          const [apiKey, setApiKey] = React.useState('')
          const [proxy, setProxy] = React.useState('')
          const [proxyNote, setProxyNote] = React.useState('')
          const addAnonymous = async () => {
            setBusy('anon')
            setError('')
            try {
              const value = await host.opencodeAddAnonymous('')
              onDone(`已添加 OpenCode 匿名通道${value?.accountId ? `（${value.accountId}）` : ''}`, 'opencode')
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally { setBusy('') }
          }
          const addKey = async () => {
            const key = apiKey.trim()
            if (key === '') { setError('请粘贴 sk- 开头的 OpenCode API Key'); return }
            setBusy('key')
            setError('')
            try {
              const value = await host.opencodeAddAccount(key, '')
              onDone(`已添加 OpenCode API Key 账号${value?.accountId ? `（${value.accountId}）` : ''}`, 'opencode')
              setApiKey('')
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally { setBusy('') }
          }
          const testProxy = async () => {
            const url = proxy.trim()
            if (url === '') { setProxyNote('先填写代理地址，例如 http://127.0.0.1:7890'); return }
            setBusy('proxy')
            setProxyNote('')
            try {
              const value = await host.opencodeTestProxy(url)
              setProxyNote(typeof value?.latencyMs === 'number' ? `代理可用，延迟 ${value.latencyMs}ms` : '代理可用')
            } catch (caught) {
              setProxyNote(`代理不可用：${String(caught?.message ?? caught)}`)
            } finally { setBusy('') }
          }
          return el('div', { className: 'fml-col', style: { gap: 8 } },
            el('div', { className: 'fml-row' },
              el('button', {
                className: 'fml-btn', 'data-small': 'true', 'data-primary': 'true',
                disabled: busy !== '', onClick: addAnonymous,
              }, busy === 'anon' ? '添加中…' : '添加免费匿名通道'),
              el('span', { className: 'fml-sub' }, '无需登录、无需 API Key；免费模型限流按出口 IP 计算。')),
            el('div', { className: 'fml-row', style: { alignItems: 'flex-start' } },
              el('input', {
                className: 'fml-input', style: { maxWidth: 320 }, type: 'password',
                value: apiKey, placeholder: 'sk- 开头的 OpenCode API Key（可选，用于付费模型）',
                onChange: event => setApiKey(event.target.value),
              }),
              el('button', {
                className: 'fml-btn', 'data-small': 'true', disabled: busy !== '', onClick: addKey,
              }, busy === 'key' ? '添加中…' : '添加 API Key 账号')),
            el('div', { className: 'fml-col', style: { gap: 4 } },
              el('span', { className: 'fml-note' }, '匿名通道 429 = 当前出口 IP 的免费额度已用完，不是没登录；扩容需要给匿名槽配不同出口 IP 的代理。'),
              el('div', { className: 'fml-row' },
                el('input', {
                  className: 'fml-input', style: { maxWidth: 320 }, value: proxy,
                  placeholder: '代理地址（可选，例如 http://127.0.0.1:7890）',
                  onChange: event => setProxy(event.target.value),
                }),
                el('button', {
                  className: 'fml-btn', 'data-small': 'true', disabled: busy !== '', onClick: testProxy,
                }, busy === 'proxy' ? '测试中…' : '测试代理')),
              proxyNote ? el('span', { className: 'fml-note' }, proxyNote) : null),
            error ? el('span', { className: 'fml-err' }, error) : null)
        }

        function LoginOverlay({ host, providers, onClose, onDone }) {
          const [provider, setProvider] = React.useState('opencode')
          const [note, setNote] = React.useState('')
          // 登录成功 → 立刻给这个渠道补签到 → 把签到结果（领了几个、到账多少、解了几条封印）显示在浮层里。
          // 以前这里只回一句「账号已接入」就结束，用户得自己再点一次「立即签到」才拿到当天的分。
          const [claim, setClaim] = React.useState(null)
          const [claimBusy, setClaimBusy] = React.useState(false)
          const options = React.useMemo(() => {
            const known = [...OAUTH_PROVIDERS, 'opencode']
            const extra = (providers ?? []).map(item => item.id).filter(id => !known.includes(id))
            return [...known, ...extra]
          }, [providers])
          const finish = (text, newProvider) => {
            setNote(text)
            if (typeof onDone === 'function') onDone(newProvider ?? '')
            const target = typeof newProvider === 'string' && newProvider !== '' ? newProvider : provider
            if (typeof host?.checkinAfterLogin !== 'function') { setNote(text); return }
            setClaimBusy(true)
            setClaim(null)
            void host.checkinAfterLogin(target).then(value => {
              setClaim(value ?? { ran: true })
              const counts = value?.counts ?? {}
              const gained = Number(value?.balanceProof?.gained ?? 0)
              const bits = [`${providerLabel(target)} 已签到`]
              if (Number(counts.claimed ?? 0) > 0) bits.push(`领取 ${counts.claimed} 个账号`)
              if (gained > 0) bits.push(`到账 +${gained}`)
              const revived = Number(value?.revived?.cleared ?? 0)
              if (revived > 0) bits.push(`解除 ${revived} 条额度封印`)
              setNote(bits.join(' · '))
            }).catch(caught => {
              setClaim({ error: String(caught?.message ?? caught) })
            }).then(() => { setClaimBusy(false) })
          }
          return el('div', { className: 'fml-modal', onClick: event => { if (event.target === event.currentTarget) onClose() } },
            el('div', { className: 'fml-modal-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, '登录 / 添加渠道账号'),
                  el('span', { className: 'fml-sub' }, '直接在设置页完成：浏览器 OAuth 或 OpenCode 免费匿名通道。')),
                el('button', { className: 'fml-btn fml-icon', onClick: onClose, 'aria-label': '关闭' }, '×')),
              el('div', { className: 'fml-field' },
                el('span', { className: 'fml-field-label' }, '渠道'),
                el('select', {
                  className: 'fml-select', value: provider,
                  onChange: event => { setProvider(event.target.value); setNote('') },
                }, options.map(id => el('option', { key: id, value: id }, providerLabel(id))))),
              provider === 'opencode'
                ? el(OpenCodeLogin, { host, onDone: finish })
                : el(OAuthLogin, { host, provider, onDone: finish }),
              note ? el('div', { className: 'fml-ok' }, note) : null,
              claimBusy ? el('div', { className: 'fml-note' }, '正在给这个渠道签到并核对账号顺位…') : null,
              claim?.error ? el('div', { className: 'fml-err' }, `签到失败：${claim.error}（账号已接入，可在「账号」页手动「立即签到」）`) : null,
              claim !== null && claim?.error === undefined && claimBusy === false
                ? el('div', { className: 'fml-note' },
                  [
                    claim?.balanceProof?.ok === true
                      ? `余额核对：到账 +${Number(claim.balanceProof.gained ?? 0)}（${(claim.balanceProof.deltas ?? []).length} 个账号变化）`
                      : (claim?.balanceProof?.reason ?? '余额未核对'),
                    Array.isArray(claim?.balanced?.changed) && claim.balanced.changed.length > 0
                      ? `账号顺位已按额度轮流调整（${claim.balanced.changed.length} 个渠道）`
                      : (claim?.balanced?.note ?? ''),
                  ].filter(text => typeof text === 'string' && text !== '').join(' · '))
                : null,
              el('div', { className: 'fml-note' },
                '账号凭据保存在本地服务账号池（settings / data 目录），不会上传。loomy 的微信扫码与短信验证仍需在官方页面完成。')))
        }

        /* ── 渠道账号 ──────────────────────────────────────────────────────── */

        function AccountsTab({ status, accounts, credits, creditsBusy, busy, checkin, actionBusy, actionError, note, host, onLoginChanged, onRefresh, onRefreshCredits, onOpenConsole, onAction }) {
          const [loginOpen, setLoginOpen] = React.useState(false)
          const [drafts, setDrafts] = React.useState({})
          const [dragId, setDragId] = React.useState(null)
          const [dragOverIndex, setDragOverIndex] = React.useState(-1)
          const sourceLabel = accounts?.source === 'file' ? '账号包文件（管理面不可读）' : '管理面 RPC'
          const act = (kind, args) => { if (typeof onAction === 'function') onAction(kind, args) }
          const creditIndex = React.useMemo(() => {
            const map = new Map()
            for (const provider of credits?.providers ?? []) {
              for (const account of provider.accounts ?? []) map.set(account.id, account)
            }
            return map
          }, [credits])
          const providerCredit = providerId => (credits?.providers ?? []).find(provider => provider.id === providerId) ?? null
          const creditText = entry => {
            if (entry === undefined || entry === null) return el('span', { className: 'fml-credit', 'data-empty': 'true' }, el('strong', null, '—'), el('span', null, '积分待读取'))
            const total = Number(entry.total) || 0
            const unit = typeof entry.unit === 'string' && entry.unit !== '' ? entry.unit : '积分'
            const packages = Array.isArray(entry.packages) ? entry.packages : []
            const detail = packages.length === 0
              ? ''
              : packages.map(item => `${item.name} ${fmtCredit(item.remaining)}/${fmtCredit(item.total)}`).join('　')
            return el('span', { className: 'fml-credit', 'data-empty': total === 0 ? 'true' : 'false', title: detail || undefined },
              el('strong', null, fmtCredit(total)),
              el('span', null, unit))
          }
          /**
           * 积分包明细直接摊开显示（不靠悬停），最多 4 行。
           * 宿主已按「有余额优先、同档到期升序」排好并下发 packagesTotal，
           * 这里只负责标注到期日、把用光的包压暗，并用真实总数算「另 N 个包」。
           */
          const creditPackages = entry => {
            if (entry === undefined || entry === null) return null
            if (typeof entry.error === 'string' && entry.error !== '') return el('span', { className: 'fml-credit-packs fml-warn' }, entry.error)
            const packages = Array.isArray(entry.packages) ? entry.packages : []
            if (packages.length === 0) return null
            const total = Number(entry.packagesTotal) || packages.length
            const shown = packages.slice(0, 4)
            const rest = Math.max(0, total - shown.length)
            const restRemaining = Number(entry.packagesRestRemaining) || 0
            const active = Number(entry.packagesActive) || 0
            // 徽标余额 > 0、展开的四行却全是 0/100 时，必须点明钱在哪：
            // 否则用户只会看到「签到奖励 0/100 ×4」，以为积分根本没到账。
            const allShownEmpty = shown.length > 0 && shown.every(item => (Number(item.remaining) || 0) <= 0)
            const total0 = Number(entry.total) || 0
            return el('div', { className: 'fml-credit-packs' },
              shown.map((item, index) => {
                const remaining = Number(item.remaining) || 0
                const expiry = typeof fmtDay === 'function' ? fmtDay(item.expiresAt) : ''
                return el('span', { key: `${item.name}-${index}`, 'data-empty': remaining > 0 ? 'false' : 'true', style: remaining > 0 ? undefined : { opacity: 0.55 } },
                  `${item.name || '积分包'} ${fmtCredit(remaining)}/${fmtCredit(item.total)}${expiry ? ` · ${expiry}到期` : ''}`)
              }),
              rest > 0
                ? el('span', null, restRemaining > 0 ? `另 ${rest} 个包 · 含 ${fmtCredit(restRemaining)} 积分` : `另 ${rest} 个包`)
                : null,
              allShownEmpty && total0 > 0 && active > 0
                ? el('span', { className: 'fml-warn' }, `余额 ${fmtCredit(total0)} 在未展开的 ${active} 个包里`)
                : null)
          }
          const orderedIds = provider => (provider?.accounts ?? []).map(account => account.id)
          const moveAccount = (provider, index, delta) => {
            const ids = orderedIds(provider)
            const target = index + delta
            if (target < 0 || target >= ids.length) return
            const next = [...ids]
            const [moved] = next.splice(index, 1)
            next.splice(target, 0, moved)
            act('reorder', { provider: provider.id, orderedIds: next })
          }
          const onDragStart = (provider, accountId) => event => {
            setDragId(accountId)
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', accountId)
          }
          const onDragOver = index => event => {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            setDragOverIndex(index)
          }
          const onDragLeave = () => setDragOverIndex(-1)
          const onDrop = (provider, dropIndex) => event => {
            event.preventDefault()
            const fromId = event.dataTransfer.getData('text/plain')
            const ids = orderedIds(provider)
            const fromIndex = ids.indexOf(fromId)
            setDragId(null)
            setDragOverIndex(-1)
            if (fromIndex === -1 || fromIndex === dropIndex) return
            const next = [...ids]
            const [moved] = next.splice(fromIndex, 1)
            next.splice(dropIndex, 0, moved)
            act('reorder', { provider: provider.id, orderedIds: next })
          }
          const onDragEnd = () => { setDragId(null); setDragOverIndex(-1) }
          const saveNickname = account => {
            const draft = drafts[account.id]
            if (typeof draft !== 'string' || draft.trim() === '' || draft.trim() === account.nickname) return
            act('rename', { accountId: account.id, nickname: draft.trim() })
          }
          const checkinText = checkin === null
            ? '读取中…'
            : checkin.running
              ? '签到进行中'
              : checkin.ranToday
                ? `今日已签到（${fmtClock(checkin.lastAt)}）`
                : '今日尚未签到'
          const checkinCounts = checkin && typeof checkin.counts === 'object' && checkin.counts !== null ? checkin.counts : null
          const checkinAccounts = Array.isArray(checkin?.accounts) ? checkin.accounts : []
          const kindLabel = {
            claimed: '已领取',
            'already-claimed': '今日已领',
            inactive: '待开通',
            unsupported: '无接口',
            failed: '失败',
          }
          const kindTone = { claimed: 'ok', 'already-claimed': 'idle', inactive: 'warn', unsupported: 'idle', failed: 'err' }
          const channelAccounts = provider => checkinAccounts.filter(entry => entry.provider === provider)
          const checkinHeadline = checkin && typeof checkin.text === 'string' && checkin.text !== ''
            ? checkin.text
            : checkin?.lastResult
              ? (typeof checkin.lastResult === 'string' ? checkin.lastResult : JSON.stringify(checkin.lastResult).slice(0, 300))
              : ''
          return el('div', { className: 'fml-col', style: { gap: 12 } },
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, '每日签到（积分领取）'),
                  el('span', { className: 'fml-sub' }, `随 DSH 启动自动执行一次；跨天后由插件每 30 分钟补一次。当前：${checkinText}`)),
                el('div', { className: 'fml-row' },
                  el(Switch, {
                    label: '每日自动签到',
                    hint: checkin === null ? '读取中…' : (checkin.enabled ? '已开启' : '已关闭'),
                    checked: checkin?.enabled === true,
                    disabled: checkin === null || actionBusy === 'checkin',
                    onChange: next => act('checkin.toggle', { enabled: next }),
                  }),
                  el('button', {
                    className: 'fml-btn', disabled: actionBusy === 'checkin' || checkin?.running === true,
                    onClick: () => act('checkin.run'),
                  }, checkin?.running ? '签到中…' : '立即签到'))),
              checkinCounts
                ? el('div', { className: 'fml-row', style: { gap: 6, flexWrap: 'wrap' } },
                  el(Badge, { text: `本次领取 ${checkinCounts.claimed ?? 0}`, tone: (checkinCounts.claimed ?? 0) > 0 ? 'ok' : 'idle' }),
                  el(Badge, { text: `今日已领 ${checkinCounts.alreadyClaimed ?? 0}`, tone: 'idle' }),
                  (checkinCounts.inactive ?? 0) > 0 ? el(Badge, { text: `待开通 ${checkinCounts.inactive}`, tone: 'warn' }) : null,
                  (checkinCounts.failed ?? 0) > 0 ? el(Badge, { text: `失败 ${checkinCounts.failed}`, tone: 'err' }) : null,
                  (checkinCounts.unsupported ?? 0) > 0 ? el(Badge, { text: `无接口 ${checkinCounts.unsupported}`, tone: 'idle' }) : null)
                : null,
              checkin?.channels?.length
                ? el('div', { className: 'fml-col', style: { gap: 4 } },
                  checkin.channels.slice(0, 12).map((channel, index) => {
                    const rows = channelAccounts(channel.provider)
                    return el('div', { key: `${channel.provider}-${index}`, className: 'fml-col', style: { gap: 2 } },
                      el('span', { className: 'fml-sub' },
                        `${providerLabel(channel.provider)} · ${typeof channel.text === 'string' && channel.text !== '' ? channel.text : '完成'}`),
                      rows.length > 0
                        ? el('div', { className: 'fml-credit-packs' },
                          rows.map((entry, rowIndex) => el('span', { key: `${channel.provider}-${rowIndex}` },
                            el(Badge, { text: kindLabel[entry.kind] ?? entry.kind ?? '结果', tone: kindTone[entry.kind] ?? 'idle' }),
                            `${entry.nickname || entry.accountId || ''}${entry.message ? ` · ${entry.message}` : ''}`)))
                        : null)
                  }))
                : null,
              checkinHeadline ? el('div', { className: 'fml-note' }, `最近结果：${checkinHeadline}`) : null,
              checkin?.tail
                ? el('div', { className: 'fml-col', style: { gap: 3 } },
                  el('div', { className: 'fml-row', style: { gap: 6, flexWrap: 'wrap' } },
                    el(Badge, { text: '插件补漏', tone: 'ok' }),
                    el('span', { className: 'fml-sub' },
                      `逐渠道 claimAll · ${fmtClock(checkin.tail.at)}${checkin.tail.attempts > 1 ? ` · 第 ${checkin.tail.attempts} 次` : ''}`),
                    checkin.tail.counts
                      ? el(Badge, {
                        text: `本次领取 ${checkin.tail.counts.claimed ?? 0}`,
                        tone: (checkin.tail.counts.claimed ?? 0) > 0 ? 'ok' : 'idle',
                      })
                      : null,
                    checkin.tail.counts && (checkin.tail.counts.failed ?? 0) > 0
                      ? el(Badge, { text: `失败 ${checkin.tail.counts.failed}`, tone: 'err' })
                      : null),
                  el('div', { className: 'fml-credit-packs' },
                    checkin.tail.channels.slice(0, 12).map((entry, index) => el('span', { key: `tail-${index}` },
                      el(Badge, {
                        text: providerLabel(entry.provider),
                        tone: /无签到接口/.test(entry.text) ? 'idle' : (/失败|出错/.test(entry.text) ? 'err' : 'ok'),
                      }),
                      entry.text))))
                : null,
              checkin?.balanceProof
                ? el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-sub' },
                    checkin.balanceProof.ok === true
                      ? (checkin.balanceProof.deltas?.length
                        ? `余额核对：签到前后对比，真正到账 +${checkin.balanceProof.gained} 积分`
                        : '余额核对：签到前后余额没有变化（今天该领的都已经领过了）')
                      : `余额核对：${checkin.balanceProof.reason ?? '余额接口不可用'}`),
                  checkin.balanceProof.ok === true && checkin.balanceProof.deltas?.length
                    ? el('div', { className: 'fml-credit-packs' },
                      checkin.balanceProof.deltas.slice(0, 12).map((entry, index) => el('span', { key: `delta-${index}` },
                        el(Badge, { text: `${entry.delta > 0 ? '+' : ''}${entry.delta}`, tone: entry.delta > 0 ? 'ok' : 'warn' }),
                        `${entry.accountId}（${entry.before} → ${entry.after}）`)))
                    : null)
                : null,
              actionError ? el('div', { className: 'fml-err' }, actionError) : null,
              note ? el('div', { className: 'fml-ok' }, note) : null),
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, '渠道账号接入'),
                  el('span', { className: 'fml-sub' }, accounts === null ? '读取中…' : `${accounts.totals?.accounts ?? 0} 个账号（${accounts.totals?.enabled ?? 0} 启用）　·　数据来源：${sourceLabel}　·　读取于 ${fmtClock(accounts.fetchedAt)}`)),
                el('div', { className: 'fml-row' },
                  el('button', { className: 'fml-btn', onClick: onRefresh, disabled: busy === 'accounts' }, busy === 'accounts' ? '读取中…' : '重新读取'),
                  el('button', {
                    className: 'fml-btn', disabled: actionBusy === 'backup',
                    onClick: () => act('backup.export'),
                  }, '导出备份'),
                  el('label', { className: 'fml-btn fml-file' },
                    '导入备份',
                    el('input', {
                      type: 'file', accept: 'application/json,.json', style: { display: 'none' },
                      onChange: async event => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        if (file === undefined) return
                        const text = await file.text()
                        act('backup.import', { text, name: file.name })
                      },
                    })),
                  el('button', { className: 'fml-btn', 'data-primary': 'true', onClick: () => setLoginOpen(true) }, '登录新账号'))),
              accounts?.error ? el('div', { className: 'fml-warn' }, accounts.error) : null,
              el('div', { className: 'fml-note' }, '这里的启停、改名、排序都直接写服务端账号池：排序即自动选号的优先级。「登录新账号」在当前设置页完成浏览器 OAuth，OpenCode 直接添加免费匿名通道。')),
            accounts === null
              ? el('div', { className: 'fml-empty' }, '正在通过管理面读取账号…')
              : (accounts.providers ?? []).length === 0
                ? el('div', { className: 'fml-empty' }, '没有任何已接入的渠道账号。点上方「登录新账号」选择渠道，在设置页里完成 OAuth；OpenCode 直接添加免费匿名通道。')
                : el('div', { className: 'fml-list' }, accounts.providers.map(provider => el('div', { key: provider.id, className: 'fml-card' },
                  el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                    el('div', { className: 'fml-row' },
                      el('span', { style: { fontWeight: 600 } }, provider.label ?? provider.id),
                      el('span', { className: 'fml-badge fml-mono' }, provider.id),
                      el(Badge, {
                        text: `${provider.accounts.filter(item => item.enabled).length}/${provider.accounts.length} 启用`,
                        tone: provider.accounts.some(item => item.enabled) ? 'ok' : 'warn',
                        dot: true,
                      }),
                      providerCredit(provider.id) === null ? null : creditText(providerCredit(provider.id))),
                    el('div', { className: 'fml-row' },
                      el('span', { className: 'fml-sub' }, `${provider.status?.models?.total ?? 0} 个可用模型`),
                      el('button', {
                        className: 'fml-btn', disabled: creditsBusy === true,
                        onClick: onRefreshCredits, title: '直查上游刷新积分余额',
                      }, creditsBusy ? '积分刷新中…' : '刷新积分'),
                      el('button', {
                        className: 'fml-btn', disabled: actionBusy === `provider:${provider.id}` || provider.accounts.length === 0,
                        onClick: () => act('provider.reset', { provider: provider.id }),
                      }, '重置全部限流'))),
                  provider.error ? el('div', { className: 'fml-err' }, provider.error) : null,
                  provider.accounts.length === 0
                    ? el('div', { className: 'fml-note' }, '未登录账号（该供应商模型不会进入渠道账号候选）')
                    : el('div', { className: 'fml-list' }, provider.accounts.map((account, index) => el('div', {
                      key: account.id,
                      className: `fml-item${dragId === account.id ? ' fml-dragging' : ''}${dragOverIndex === index ? ' fml-drop-target' : ''}`,
                      draggable: true,
                      onDragStart: onDragStart(provider, account.id),
                      onDragOver: onDragOver(index),
                      onDragLeave: onDragLeave,
                      onDrop: onDrop(provider, index),
                      onDragEnd: onDragEnd,
                    },
                      el('div', { className: 'fml-grow' },
                        el('div', { className: 'fml-row' },
                          el('input', {
                            className: 'fml-input', style: { width: 180 }, value: drafts[account.id] ?? account.nickname,
                            'aria-label': '账号备注名',
                            onChange: event => setDrafts(previous => ({ ...previous, [account.id]: event.target.value })),
                            onBlur: () => saveNickname(account),
                            onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); saveNickname(account) } },
                          }),
                          el(Badge, { text: account.enabled ? '启用' : '停用', tone: account.enabled ? 'ok' : 'warn' }),
                          account.enabled ? el(Badge, { text: `第 ${account.order ?? index + 1} 顺位`, tone: index === 0 ? 'ok' : 'plain' }) : null,
                          account.enabled ? el('span', { className: 'fml-sub' }, `今日 ${fmtNumber((accounts?.usedToday ?? {})[account.id]?.inputTokens ?? 0)} tok`) : null,
                          account.refreshable ? el('span', { className: 'fml-badge' }, '可刷新') : null,
                          account.hasCredential ? el('span', { className: 'fml-badge' }, '有凭据') : el('span', { className: 'fml-badge' }, '无凭据'),
                          creditText(creditIndex.get(account.id))),
                        el('span', { className: 'fml-mono fml-sub' }, account.id),
                        creditPackages(creditIndex.get(account.id)),
                        account.rateLimits.length === 0
                          ? el('span', { className: 'fml-sub' }, '无限流窗口')
                          : el('div', { className: 'fml-col', style: { gap: 2 } },
                            account.rateLimits.map(limit => el('span', { key: limit.model, className: 'fml-warn' },
                              `限流 ${limit.model} · 剩 ${fmtDuration(limit.remainingMs)}（至 ${fmtClock(limit.until)}）`)))),
                      el('div', { className: 'fml-row' },
                        el('button', {
                          className: 'fml-btn fml-icon', title: '优先使用（上移）', disabled: index === 0 || actionBusy === `reorder:${provider.id}`,
                          onClick: () => moveAccount(provider, index, -1),
                        }, '↑'),
                        el('button', {
                          className: 'fml-btn fml-icon', title: '下移', disabled: index === provider.accounts.length - 1 || actionBusy === `reorder:${provider.id}`,
                          onClick: () => moveAccount(provider, index, 1),
                        }, '↓'),
                        el(Switch, {
                          label: '', checked: account.enabled, disabled: actionBusy === `account:${account.id}`,
                          onChange: next => act('account.toggle', { accountId: account.id, enabled: next }),
                        }),
                        el('button', {
                          className: 'fml-btn', disabled: actionBusy === `account:${account.id}`,
                          onClick: () => act('account.reset', { accountId: account.id }),
                        }, '重置限流')))
                    ))))),
            el('div', { className: 'fml-foot' }, '候选链只把「有账号且启用」的渠道模型放在最前；未登录渠道即使目录里有模型也不会被当成自有额度使用。'),
            el('div', { className: 'fml-foot' }, '顺位即服务端取号顺序：同渠道只会用到「第 1 顺位」那个账号，直到它被限流或额度见底。开启「额度轮流」后，插件只做一件事——保证第 1 顺位见底时，顶上来的那个是余额最多的可用账号；在用的账号不随便挪位，上游前缀缓存才不会每轮从头重编码。'),
            loginOpen
              ? el(LoginOverlay, {
                host, providers: accounts?.providers ?? [],
                onClose: () => setLoginOpen(false),
                onDone: () => { if (typeof onLoginChanged === 'function') onLoginChanged() },
                // LoginOverlay 自己会先补签到，这里只负责界面回读（账号 + 额度 + 签到状态）
              })
              : null)
        }

        /* ── 模型目录 ──────────────────────────────────────────────────────── */

        function ModelsTab({ status, catalog, busy, onRefresh, onTest, tests }) {
          const [query, setQuery] = React.useState('')
          const [filter, setFilter] = React.useState('all')
          const [collapsed, setCollapsed] = React.useState(() => new Set())
          if (catalog === null) return el('div', { className: 'fml-empty' }, '正在读取模型目录…')
          const rows = (catalog.rows ?? []).filter(row => {
            if (filter !== 'all' && row.availability !== filter) return false
            if (query.trim() === '') return true
            const needle = query.trim().toLowerCase()
            return row.id.toLowerCase().includes(needle) || String(row.name ?? '').toLowerCase().includes(needle) || row.channel.includes(needle)
          })
          const channelName = channel => channel === 'kilo'
            ? 'Kilo 公共池'
            : channel === 'anonymous' ? '匿名车道' : providerLabel(channel)
          const groupedRows = (() => {
            const buckets = new Map()
            for (const row of rows) {
              const channel = String(row.channel ?? 'unknown')
              if (!buckets.has(channel)) buckets.set(channel, { channel, rows: [], listed: 0, onChain: 0 })
              const bucket = buckets.get(channel)
              bucket.rows.push(row)
              if (row.availability === 'listed' || row.availability === 'healthy') bucket.listed += 1
              if (row.inChain === true) bucket.onChain += 1
            }
            return [...buckets.values()].sort((left, right) => {
              if (right.listed !== left.listed) return right.listed - left.listed
              return left.channel.localeCompare(right.channel)
            })
          })()
          return el('div', { className: 'fml-col', style: { gap: 12 } },
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, `模型目录 ${catalog.rows.length} 条`),
                  el('span', { className: 'fml-sub' }, `可用 ${catalog.counts?.listed ?? 0} · 限流 ${catalog.counts?.throttled ?? 0} · 地区受限 ${catalog.counts?.['region-blocked'] ?? 0} · 最近同步 ${fmtAgo(catalog.catalogSyncedAt)}`)),
                el('div', { className: 'fml-row' },
                  el('input', {
                    className: 'fml-input', style: { width: 170 }, placeholder: '搜索模型 / 渠道', value: query,
                    onChange: event => setQuery(event.target.value),
                  }),
                  el('select', { className: 'fml-select', style: { width: 118 }, value: filter, onChange: event => setFilter(event.target.value) },
                    el('option', { value: 'all' }, '全部可用性'),
                    el('option', { value: 'listed' }, '可用'),
                    el('option', { value: 'throttled' }, '限流'),
                    el('option', { value: 'region-blocked' }, '地区受限'),
                    el('option', { value: 'unknown' }, '未知')),
                  el('button', { className: 'fml-btn', onClick: onRefresh, disabled: busy === 'refresh' }, busy === 'refresh' ? '探测中…' : '重新探测'))),
              catalog.lastError ? el('div', { className: 'fml-warn' }, `最近一次目录刷新异常：${catalog.lastError}`) : null),
            rows.length === 0
              ? el('div', { className: 'fml-empty' }, '没有匹配的模型。')
              : el('div', { className: 'fml-col' }, groupedRows.map(group => el('div', { key: group.channel, className: 'fml-group' },
                el('div', {
                  className: 'fml-group-head',
                  onClick: () => {
                    setCollapsed(previous => {
                      const next = new Set(previous)
                      if (next.has(group.channel)) next.delete(group.channel)
                      else next.add(group.channel)
                      return next
                    })
                  },
                },
                  el('div', { className: 'fml-row' },
                    el('span', { className: 'fml-group-name' }, channelName(group.channel)),
                    el('span', { className: 'fml-badge fml-mono' }, group.channel),
                    el('span', { className: 'fml-group-meta' }, `${group.rows.length} 条`),
                    group.listed > 0
                      ? el(Badge, { text: `${group.listed} 可用`, tone: 'ok', dot: true })
                      : el(Badge, { text: '暂不可用', tone: 'warn', dot: true }),
                    group.onChain > 0 ? el(Badge, { text: `链上 ${group.onChain}`, tone: 'brand' }) : null),
                  el('span', { className: 'fml-group-meta' }, collapsed.has(group.channel) ? '展开' : '收起')),
                collapsed.has(group.channel)
                  ? null
                  : el('div', { className: 'fml-group-body' },
                    el('div', { className: 'fml-scroll' },
                      el('table', { className: 'fml-table', 'data-density': 'tight' },
                        el('thead', null, el('tr', null,
                          ['#', '模型', '可用性', '上下文', 'TTFT', '链上', '操作'].map(header => el('th', { key: header }, header)))),
                        el('tbody', null, group.rows.map(row => {
                          const availability = availabilityOf(row.availability)
                          const test = tests?.[row.id]
                          return el('tr', { key: row.id },
                            el('td', { className: 'fml-mono fml-sub' }, row.inChain ? String(row.chainIndex + 1) : '—'),
                            el('td', null,
                              el('div', { className: 'fml-mono' }, row.id),
                              el('div', { className: 'fml-sub' }, row.name),
                              test?.result
                                ? el('div', { className: test.result.ok ? 'fml-ok' : 'fml-err' }, test.result.ok ? `实测 ${test.result.latencyMs}ms` : (test.result.error || '失败'))
                                : null,
                              test?.error ? el('div', { className: 'fml-err' }, test.error) : null),
                            el('td', null, el(Badge, { text: availability.label, tone: availability.tone })),
                            el('td', { className: 'fml-mono' }, fmtNumber(row.contextWindow)),
                            el('td', { className: 'fml-mono' }, row.ttftMs ? `${row.ttftMs}ms` : '—'),
                            el('td', null, row.inChain ? el(Badge, { text: `#${row.chainIndex + 1}`, tone: 'brand' }) : el('span', { className: 'fml-sub' }, '—')),
                            el('td', null, el('button', {
                              className: 'fml-btn', 'data-small': 'true', disabled: test?.busy === true,
                              onClick: event => { event.stopPropagation(); onTest(row.id) },
                            }, test?.busy ? '…' : '实测')))
                        })))))))
            ),
            (catalog.groups ?? []).length > 0
              ? el('div', { className: 'fml-card' },
                el('span', { className: 'fml-card-title' }, `整理组 ${catalog.groups.length} 个（同名跨渠道聚合）`),
                el('div', { className: 'fml-list' }, catalog.groups.map(group => el('div', { key: group.id, className: 'fml-item' },
                  el('div', { className: 'fml-grow' },
                    el('span', { className: 'fml-mono' }, group.id),
                    el('span', { className: 'fml-sub' }, `${group.channels.join(' → ')}　·　${group.links.length} 个成员`)),
                  onTest ? el('button', { className: 'fml-btn', 'data-small': 'true', onClick: () => onTest(group.id) }, '整组实测') : null))))
              : null,
            el('div', { className: 'fml-foot' }, '「可用性」来自管理面探测结果（listed / throttled / region-blocked）；模型是否能真正回答以「实测」为准。'))
        }

        /* ── 设置 ──────────────────────────────────────────────────────────── */

        function readDraft(value) {
          return {
            proxyOnly: value?.proxyOnly !== false,
            chainPolicy: ['auto', 'accounts', 'public'].includes(value?.chainPolicy) ? value.chainPolicy : 'auto',
            maxChain: String(Number(value?.maxChain) > 0 ? Math.min(64, Number(value.maxChain)) : 12),
            links: Array.isArray(value?.links) ? value.links.join('\n') : '',
            showLanes: value?.showLanes === true,
            channelPriority: Array.isArray(value?.channelPriority) ? value.channelPriority.join(', ') : '',
            // 第二层：模型之间的顺序（模型优先于渠道）。留空 = 跟随 curator.json / 链序推导。
            modelPriority: Array.isArray(value?.modelPriority) ? value.modelPriority.join(', ') : '',
            dataDir: typeof value?.dataDir === 'string' ? value.dataDir : '',
            port: String(Number(value?.port) > 0 ? Number(value.port) : 0),
            forbidPaidChannels: value?.forbidPaidChannels !== false,
            showSwitchNotice: value?.showSwitchNotice !== false,
            smartScheduling: value?.smartScheduling !== false,
            rotateCandidates: value?.rotateCandidates !== false,
            strictPriority: value?.strictPriority !== false,
            autoBalanceAccounts: value?.autoBalanceAccounts !== false,
            thinkingDepth: typeof value?.thinkingDepth === 'number' ? value.thinkingDepth : 0,
            compactSidebar: value?.compactSidebar !== false,
            autoCompact: value?.autoCompact !== false,
            compactRatio: String(Number(value?.compactRatio) > 0 ? Number(value.compactRatio) : 0.55),
            compactRetainRatio: String(Number(value?.compactRetainRatio) > 0 ? Number(value.compactRetainRatio) : 0.2),
            milestoneCompact: value?.milestoneCompact !== false,
            milestoneRatio: String(Number(value?.milestoneRatio) > 0 ? Number(value.milestoneRatio) : 0.35),
            milestoneSteps: String(Number(value?.milestoneSteps) > 0 ? Number(value.milestoneSteps) : 6),
            contextWindowMode: ['head', 'lead', 'min', 'max'].includes(value?.contextWindowMode) ? value.contextWindowMode : 'head',
            // 只用于「立即压缩」按钮，不写进宿主配置：每次点都是当下这一压的目标；
            // 但要存在浏览器本地（localStorage），刷新页面后手柄不丢。
            compactTarget: readCompactTarget(),
          }
        }

        function tokenLines(text) {
          return String(text ?? '').split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#'))
        }

        /**
         * 把一次全局刷新的真实证据拼成人话。
         *
         * `plugins.reload` 只是「已排队」，真正发生了什么要看 `plugins.reloadStatus`：
         *  - clientChanged/clientChecked：调用前 vs 调用后逐条比 rev，只有 rev 真的换了才算重载；
         *  - reconcile.pending：hmr 认定磁盘变了、已计划替换的模块；
         *  - build.stale：本插件宿主半身跑的是不是磁盘上这份代码。
         */
        function describeReload(value, status) {
          const changed = Array.isArray(value?.clientChanged) ? value.clientChanged : (Array.isArray(value?.clientRebuilt) ? value.clientRebuilt : [])
          const checked = Number(value?.clientChecked ?? value?.count ?? 0)
          const parts = []
          parts.push(`客户端：${changed.length}/${checked || changed.length} 个 bundle 的 rev 真的变了并已热替换`)
          const running = Number(value?.running ?? 0)
          if (running > 0) parts.push(`${running} 个插件条目里的变更项重启、其余保持运行`)
          const pending = Array.isArray(status?.reconcile?.pending) ? status.reconcile.pending : []
          if (pending.length > 0) parts.push(`宿主已计划替换 ${pending.length} 个模块`)
          const warnings = Array.isArray(status?.reconcile?.warnings) ? status.reconcile.warnings : []
          if (warnings.length > 0) parts.push(`${warnings.length} 条告警`)
          if (status?.error) parts.push(`重载失败：${status.error}`)
          /*
           * 关键的一句：重载会把本插件自己重启，于是「重载到底装上没有」不能靠内存判断。
           * 宿主把每次重载的构建指纹落盘，新实例读回来跟自己的 LOADED_BUILD 比对：
           *   installed → 发起时磁盘和内存不同，而现在跑的就是磁盘那份 = 真的换上了
           *   ghost     → 发起时要求换新，现在跑的还是旧的 = 点了刷新但没生效
           *   adopted   → 这次重载发生在当前代码载入之前 = 当前代码就是它装进来的
           */
          const prev = status?.previous ?? null
          if (prev !== null && typeof prev === 'object') {
            if (prev.ghost === true) {
              parts.push('⚠ 上次重载没有真的装上（宿主仍是旧代码），需要重启 DSH')
            } else if (prev.installed === true) {
              parts.push('本插件宿主代码已换成磁盘上的新代码（重载确实装上了）')
            } else if (prev.adopted === true) {
              parts.push('本插件就是这一次重载装进来的实例')
            } else if (prev.asked === false) {
              parts.push('宿主文件没有变化，本轮只热替换了客户端')
            }
          } else {
            const build = status?.build ?? value?.build
            if (build && typeof build === 'object') {
              parts.push(build.stale === false ? '本插件宿主代码 = 磁盘上的新代码' : '本插件宿主仍是旧代码（磁盘已变，重载没装上）')
            }
          }
          const loadedAt = Number(status?.loadedAt ?? 0)
          if (loadedAt > 0) {
            const seconds = Math.max(0, Math.round((Date.now() - loadedAt) / 1000))
            parts.push(`当前实例载入于 ${seconds} 秒前`)
          }
          return parts.join('；')
        }

        function SettingsTab({ form, status, host, onSaved }) {
          const initial = React.useMemo(() => readDraft(form?.state?.value), [form?.state?.revision])
          const [draft, setDraft] = React.useState(initial)
          const [revision, setRevision] = React.useState(form?.state?.revision)
          const [busy, setBusy] = React.useState(false)
          const [message, setMessage] = React.useState('')
          const [preview, setPreview] = React.useState(null)
          const [previewError, setPreviewError] = React.useState('')
          const [reloadBusy, setReloadBusy] = React.useState(false)
          const [reloadNote, setReloadNote] = React.useState('')
          // 主动压缩：点按钮就**当场**压（后端在会话 log 上写原生压缩事务四连，不等下一轮）。
          // 只有拿不到当前会话或这一轮还在跑时，后端才会退回请求级排队 —— 那时如实回显「已排队」，
          // 其余情况都回显真实账目（省了多少 token、压了几条），账本同时在 status.compact.manual 里。
          const [compactBusy, setCompactBusy] = React.useState(false)
          const [compactNote, setCompactNote] = React.useState('')

          const reloadPlugins = async () => {
            if (reloadBusy) return
            setReloadBusy(true)
            setReloadNote('正在重载：客户端 bundle 重算 → 宿主只重启文件真变了的插件条目…')
            try {
              const result = await host.reloadPlugins()
              // 宿主侧重组是排队执行的（setTimeout 300ms + runExclusive），要等它落地再读证据
              let status = null
              if (typeof host.reloadStatus === 'function') {
                const deadline = Date.now() + 10_000
                for (;;) {
                  await new Promise(resolve => setTimeout(resolve, 350))
                  try { status = await host.reloadStatus() } catch { status = null }
                  if (status?.reconcile !== null && status?.reconcile !== undefined) break
                  if (status?.error !== '' && status?.error !== undefined && status?.error !== null) break
                  if (Date.now() > deadline) break
                }
              }
              setReloadNote(`已重载：${describeReload(result, status ?? { build: result?.build })}`)
            } catch (error) {
              setReloadNote(`热重载失败：${String(error?.message ?? error)}`)
            } finally {
              setReloadBusy(false)
            }
          }


          React.useEffect(() => {
            if (form?.state?.revision !== revision) {
              setRevision(form?.state?.revision)
              setDraft(readDraft(form.state.value))
              setMessage('')
            }
          }, [form?.state?.revision]) // eslint-disable-line react-hooks/exhaustive-deps

          const tokens = tokenLines(draft.links)
          const previewKey = tokens.join('\n')

          React.useEffect(() => {
            let cancelled = false
            const timer = setTimeout(() => {
              if (cancelled) return
              void host.previewChain(tokens).then(result => {
                if (!cancelled) { setPreview(result); setPreviewError('') }
              }).catch(error => {
                if (!cancelled) { setPreview(null); setPreviewError(String(error?.message ?? error)) }
              })
            }, 350)
            return () => { cancelled = true; clearTimeout(timer) }
          }, [previewKey])

          const ready = form?.state?.status === 'ready' && form?.state?.writable === true
          // ACP（billion-context）接管压缩时，本插件的开关只作说明，置灰避免误调
          const acpOwns = status?.compact?.services?.gate === true
          const dirty = JSON.stringify(draft) !== JSON.stringify(initial)

          const save = async () => {
            if (form === undefined || busy) return
            setBusy(true)
            setMessage('')
            try {
              const chainLimit = Math.max(1, Math.min(64, Math.trunc(Number(draft.maxChain) || 12)))
              const port = Math.max(0, Math.trunc(Number(draft.port) || 0))
              await form.mutate([
                { op: 'set', path: ['proxyOnly'], value: draft.proxyOnly },
                { op: 'set', path: ['chainPolicy'], value: draft.chainPolicy },
                { op: 'set', path: ['maxChain'], value: chainLimit },
                { op: 'set', path: ['links'], value: tokens },
                { op: 'set', path: ['showLanes'], value: draft.showLanes },
                { op: 'set', path: ['channelPriority'], value: draft.channelPriority.split(',').map(item => item.trim()).filter(item => item !== '') },
                { op: 'set', path: ['modelPriority'], value: draft.modelPriority.split(',').map(item => item.trim()).filter(item => item !== '') },
                { op: 'set', path: ['dataDir'], value: draft.dataDir.trim() },
                { op: 'set', path: ['port'], value: port },
                { op: 'set', path: ['forbidPaidChannels'], value: draft.forbidPaidChannels },
                { op: 'set', path: ['showSwitchNotice'], value: draft.showSwitchNotice },
                { op: 'set', path: ['smartScheduling'], value: draft.smartScheduling },
                { op: 'set', path: ['rotateCandidates'], value: draft.rotateCandidates },
                { op: 'set', path: ['strictPriority'], value: draft.strictPriority },
                { op: 'set', path: ['autoBalanceAccounts'], value: draft.autoBalanceAccounts },
                { op: 'set', path: ['thinkingDepth'], value: draft.thinkingDepth },
                { op: 'set', path: ['compactSidebar'], value: draft.compactSidebar },
                { op: 'set', path: ['autoCompact'], value: draft.autoCompact },
                { op: 'set', path: ['compactRatio'], value: Math.max(0.2, Math.min(0.95, Number(draft.compactRatio) || 0.55)) },
                { op: 'set', path: ['compactRetainRatio'], value: Math.max(0.05, Math.min(0.8, Number(draft.compactRetainRatio) || 0.2)) },
                { op: 'set', path: ['milestoneCompact'], value: draft.milestoneCompact },
                { op: 'set', path: ['milestoneRatio'], value: Math.max(0.1, Math.min(0.9, Number(draft.milestoneRatio) || 0.35)) },
                { op: 'set', path: ['milestoneSteps'], value: Math.max(1, Math.min(64, Math.trunc(Number(draft.milestoneSteps) || 6))) },
                { op: 'set', path: ['contextWindowMode'], value: draft.contextWindowMode },
              ], form.state.revision)
              setMessage('已保存。宿主重载插件后生效；返回「概览」刷新即可看到新链路。')
              if (typeof onSaved === 'function') onSaved()
            } catch (error) {
              setMessage(`保存失败：${String(error?.message ?? error)}`)
            } finally {
              setBusy(false)
            }
          }

          const restoreAuto = () => {
            setDraft(previous => ({ ...previous, links: '', chainPolicy: 'auto' }))
            setMessage('已恢复为自动候选（仍需点保存写入）。')
          }

          if (form === undefined) {
            // 设置页（settings.section）没有插件行表单：只读展示运行中的配置，
            // 编辑入口在 设置 → 插件 → 本地免费模型 → 行「Free Model Local」的配置页。
            const running = status?.settings ?? {}
            return el('div', { className: 'fml-col', style: { gap: 12 } },
              el('div', { className: 'fml-card' },
                el('span', { className: 'fml-card-title' }, '运行中的配置'),
                el('div', { className: 'fml-grid' },
                  el(KV, { label: '链策略' }, String(running.chainPolicy ?? '—')),
                  el(KV, { label: '候选上限' }, String(running.maxChain ?? '—')),
                  el(KV, { label: '手写链路' }, `${running.configuredLinks ?? 0} 行`),
                  el(KV, { label: '选择器' }, running.proxyOnly ? '仅总代理' : '列出全部整理组'),
                  el(KV, { label: '公共车道' }, running.showLanes ? '已列出' : '未列出'))),
              el('div', { className: 'fml-card' },
                el('span', { className: 'fml-card-title' }, '热重载'),
                el('div', { className: 'fml-sub' }, '改了本插件（或别的插件）的代码后，点这里让宿主重建正在运行的插件条目，不必重启 DSH。正在进行的对话不会被中断。'),
                el('div', { className: 'fml-row' },
                  el('button', { className: 'fml-btn', 'data-primary': 'true', onClick: () => { void reloadPlugins() }, disabled: reloadBusy }, reloadBusy ? '刷新中…' : '全局刷新（等价重启）')),
                reloadNote ? el('div', { className: reloadNote.startsWith('热重载失败') ? 'fml-err' : 'fml-ok' }, reloadNote) : null),
              el('div', { className: 'fml-card' },
                el('span', { className: 'fml-card-title' }, '修改配置'),
                el('div', { className: 'fml-sub' }, '本页只读。要改链路策略、候选上限或手写链路，请到 设置 → 插件 → 本地免费模型（Free Model Local）→ 行「free-model-local」右侧的配置按钮；那里有可保存的表单。'),
                el('div', { className: 'fml-foot' }, '配置是 volatile 的 patch 层字段：保存后宿主重载该插件即按新配置重建总代理链。')))
          }

          return el('div', { className: 'fml-col', style: { gap: 12 } },
            el('div', { className: 'fml-card' },
              el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                el('div', { className: 'fml-col', style: { gap: 2 } },
                  el('span', { className: 'fml-title' }, '总代理设置'),
                  el('span', { className: 'fml-sub' }, ready ? `当前修订 r${form.state.revision ?? '—'}　·　${dirty ? '有未保存修改' : '已与运行配置一致'}` : `表单状态：${form.state?.status ?? 'unknown'}${form.state?.writable === false ? '（只读）' : ''}`)),
                el('div', { className: 'fml-row' },
                  el('button', { className: 'fml-btn', onClick: restoreAuto, disabled: !ready || busy }, '恢复自动候选'),
                  el('button', { className: 'fml-btn', onClick: () => setDraft(initial), disabled: !dirty || busy }, '撤销修改'),
                  el('button', { className: 'fml-btn', 'data-primary': 'true', title: '保存配置（写入 patch 层，宿主重载后生效）', onClick: () => { void save() }, disabled: !ready || busy || !dirty }, busy ? '保存中…' : '保存配置'),
                  el('button', { className: 'fml-btn', onClick: () => { void reloadPlugins() }, disabled: reloadBusy }, reloadBusy ? '刷新中…' : '全局刷新'))),
              message ? el('div', { className: message.startsWith('保存失败') ? 'fml-err' : 'fml-ok' }, message) : null,
              reloadNote ? el('div', { className: reloadNote.startsWith('热重载失败') ? 'fml-err' : 'fml-ok' }, reloadNote) : null),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '选择器可见性'),
              el(Switch, {
                checked: draft.proxyOnly, disabled: !ready || busy,
                label: '只显示「本地免费总代理」',
                hint: '关闭后模型选择器会列出所有整理组与公共车道（高级用法）。',
                onChange: next => setDraft(previous => ({ ...previous, proxyOnly: next })),
              }),
              el(Switch, {
                checked: draft.showLanes, disabled: !ready || busy,
                label: '额外列出匿名 / Kilo 公共车道',
                hint: '公共池不是自有额度，可能限流或按地区不可用。',
                onChange: next => setDraft(previous => ({ ...previous, showLanes: next })),
              })),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '智能调度（免费额度用得更干净）'),
              el(Switch, {
                checked: draft.smartScheduling, disabled: !ready || busy,
                label: '把账号额度窗口与渠道余额纳入选路',
                hint: '开启后：被官方明确限流的模型（如 trae 的 kimi-k3.1-pro 封到某个时刻）会沉到链尾，余额为 0 的渠道排在同档健康渠道后面；候选链顺序仍是你的，只是把「明知没额度」的往后放。关闭则只看本地冷却。',
                onChange: next => setDraft(previous => ({ ...previous, smartScheduling: next })),
              }),
              el(Switch, {
                checked: draft.autoBalanceAccounts, disabled: !ready || busy,
                label: '额度轮流（前一个见底再换下一个）',
                hint: '服务端选号是「按手动顺位取第一个可用账号」，会自己跳过见底/限流的账号。这个开关负责让顶上来的是余额最多的那个，并且**不随便挪动正在用的账号**——每换一次账号就换一套上游凭据，前缀缓存直接归零，长会话一次几万 token 要重新编码。开着更省缓存，关了则完全按你手动的顺序。',
                onChange: next => setDraft(previous => ({ ...previous, autoBalanceAccounts: next })),
              }),
              el(Switch, {
                checked: draft.strictPriority, disabled: !ready || busy,
                label: '严格按优先级（前面一恢复就回位）',
                hint: '每轮都从候选链第一个开始找，用「最靠前的可用候选」。链首冷却结束 / 额度恢复后立刻回到链首，不会因为曾经让位过就永远排在后面。代价与收益：链首一直健康时它每轮都用同一条，前缀缓存照样是热的；只有链首真的不可用才往下走。关闭则退回下面的粘性领路。',
                onChange: next => setDraft(previous => ({ ...previous, strictPriority: next })),
              }),

              el(Switch, {
                checked: draft.rotateCandidates, disabled: !ready || busy,
                label: '粘性领路（跑通的候选钉在链首）',
                hint: '连接一条候选 = 换一个上游，服务端要重新对整段上下文做前缀缓存（同渠道连打第二次 95% 命中，换渠道立刻归零）。所以这里不是「每轮都换」，而是「粘性领路」：上一轮真正成功的候选继续钉在首位（缓存保持热，长会话不白烧几万 token），只有它冷却 / 账号限流 / 余额为 0 / 连续失败 2 次时才让位给同档下一条；没有领路记录时才在同档最前几条之间轮流试跑。',
                onChange: next => setDraft(previous => ({ ...previous, rotateCandidates: next })),
              }),
              el('div', { className: 'fml-row', style: { gap: 8, marginTop: 8 } },
                el('button', {
                  className: 'fml-btn', disabled: !ready || busy,
                  onClick: async () => {
                    setBusy(true); setMessage('')
                    try {
                      const next = await host.schedulingRefresh()
                      if (typeof onSaved === 'function') onSaved()
                      setMessage(`已重新评估：${next?.scheduling?.limitedLinks ?? 0} 条账号限流窗口在生效，${next?.scheduling?.quarantined ?? 0} 条候选处于冷却。`)
                    } catch (error) {
                      setMessage(`评估失败：${String(error?.message ?? error)}`)
                    } finally { setBusy(false) }
                  },
                }, '立即重新评估额度'),
                el('button', {
                  className: 'fml-btn', disabled: !ready || busy,
                  onClick: async () => {
                    setBusy(true); setMessage('')
                    try {
                      const result = await host.balanceAccounts()
                      const lines = Array.isArray(result?.changed) ? result.changed : []
                      if (lines.length === 0) setMessage(result?.note ?? '账号顺位已是最优。')
                      else setMessage(`${result?.note ?? ''}：` + lines.map(item => `${item.provider} ${item.from.length} 个账号已重排（${item.to[0]} 排到首位）`).join('；'))
                      if (typeof onSaved === 'function') onSaved()
                    } catch (error) {
                      setMessage(`轮换失败：${String(error?.message ?? error)}`)
                    } finally { setBusy(false) }
                  },
                }, '立即核对账号顺位'),
                el('button', {
                  className: 'fml-btn', disabled: !ready || busy,
                  onClick: async () => {
                    setBusy(true); setMessage('')
                    try {
                      const result = await host.clearCooldowns()
                      if (typeof onSaved === 'function') onSaved()
                      setMessage(result?.note ?? '已清空本地冷却。')
                    } catch (error) {
                      setMessage(`清空失败：${String(error?.message ?? error)}`)
                    } finally { setBusy(false) }
                  },
                }, '清空本地冷却'))),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '上下文压缩（快到上限前先压）'),
              (() => {
                const compact = status?.compact
                const gate = compact?.services?.gate === true
                const policy = compact?.policy
                const water = policyWaterText(policy)
                const tier = water === ''
                  ? ''
                  : policy?.level === 'forced'
                    ? `当前 ${water}：已到 90% 硬门槛，下一次请求发出前一定先压`
                    : policy?.level === 'opportunistic'
                      ? `当前 ${water}：已进「找机会压」档（间隔与增长都满足就压）`
                      : `当前 ${water}：低于 70% 水位，不动历史`
                if (!gate) return el('span', { className: 'fml-sub' }, `水位三档：低于 70% 不动；70% 起找机会压（距上次不足 90 秒或新增不足 5 万 token 就先等）；90% 起必须压，发出去之前先折叠。${tier === '' ? '' : ' ' + tier + '。'}另外每跑满若干个 step 也会顺手压一次。`)
                const acp = compact?.acp
                const pct = Number(acp?.usagePct)
                const used = Number(acp?.usedTokens) || 0
                const win = Number(acp?.windowTokens) || 0
                const live = Number.isFinite(pct) && win > 0
                  ? `当前 ${used.toLocaleString('en-US')} / ${win.toLocaleString('en-US')} token（${pct}%）。`
                  : ''
                // 上报窗口与本轮 prompt 都可能「还没取到」：这时不许给结论，只说「未知，需比较」。
                const reported = [status?.compact?.reportedWindow, status?.settings?.reportedWindow]
                  .map(value => Number(value) || 0).find(value => value > 0) || 0
                const prompt = [compact?.promptTokens, compact?.reportedWindowPrompt, status?.settings?.reportedWindowPrompt]
                  .map(value => Number(value) || 0).find(value => value > 0) || 0
                // 对话区的上下文仪表分母就是 reportedWindow。它一旦小于真实 prompt，
                // 百分比会被 Math.min(100, …) 夹成 100% —— 所以这里把两个数都摆出来，
                // 用户一眼能看出是「窗口报小了」还是「真的用满了」。
                const meter = reported > 0 && prompt > 0
                  ? `对话区仪表：${prompt.toLocaleString('en-US')} / ${reported.toLocaleString('en-US')} token（上报窗口，${Math.min(100, Math.round(prompt / reported * 100))}%${prompt > reported ? '，窗口小于本轮 prompt，会显示 100%' : ''}）。`
                  : reported > 0
                    ? `对话区仪表：未知（本轮 prompt 未取到，需比较；上报窗口 ${reported.toLocaleString('en-US')} token）。`
                    : prompt > 0
                      ? `对话区仪表：未知（上报窗口未取到，需比较；本轮 prompt ${prompt.toLocaleString('en-US')} token）。`
                      : '对话区仪表：未知（上报窗口与本轮 prompt 都没取到，需比较）。'
                const folds = compact?.folds
                const ledger = folds !== undefined && Number(folds.folds) > 0
                  ? `本插件已兜底折叠 ${folds.folds} 次（强制 ${Number(folds.forced) || 0} / 机会 ${Number(folds.opportunistic) || 0}），累计省下 ${Number(folds.savedTokens || 0).toLocaleString('en-US')} token。`
                  : ''
                const tierText = water === ''
                  ? ''
                  : policy?.level === 'forced'
                    ? `水位 ${water}：90% 硬门槛，ACP 归属失败时由请求级折叠强制兜住。`
                    : policy?.level === 'opportunistic'
                      ? `水位 ${water}：已进「找机会压」档。`
                      : `水位 ${water}：低于 70%，不动历史。`
                return el('span', { className: 'fml-sub' },
                  `本 profile 的压缩由 billion-context（ACP）接管：它把 DSH 原生压缩整行关闭，自己按增长量 + 75% 水位随时压。ACP 只压「归属成功」的请求，归属失败时请求走 DIRECT、没人压 —— 所以本插件按 70%/90% 三档在请求级兜底。${tierText}${live}${ledger}${meter}下面这些开关只在没有 ACP 的 profile 里生效。`)
              })(),
              el(Switch, {
                checked: draft.autoCompact, disabled: !ready || busy || acpOwns,
                label: '提前压缩会话上下文',
                hint: '开启后：当前上下文占「总代理上报窗口」达到下面的水位比例时，先把较早的历史摘要成一段，保留最近的部分原样不动。压缩本身也是一次免费模型调用，所以两次之间至少间隔 90 秒，避免同一段历史被反复摘要。',
                onChange: next => setDraft(previous => ({ ...previous, autoCompact: next })),
              }),
              el(Switch, {
                checked: draft.milestoneCompact, disabled: !ready || busy || acpOwns || !draft.autoCompact,
                label: '里程碑压缩（跑满若干 step 就压一次）',
                hint: '长工具链会在很多步里反复追加工具结果，水位不一定很快涨上去，但每一步都在把上下文往后推。开启后每跑满下面的 step 数、且上下文已超过里程碑水位时顺手压一次。',
                onChange: next => setDraft(previous => ({ ...previous, milestoneCompact: next })),
              }),
              el('div', { className: 'fml-row', style: { gap: 12, marginTop: 8, flexWrap: 'wrap' } },
                el(Field, { label: '水位比例', hint: '0.2–0.95，默认 0.55。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', step: '0.05', min: 0.2, max: 0.95,
                    value: draft.compactRatio, disabled: !ready || busy || acpOwns || !draft.autoCompact,
                    onChange: event => setDraft(previous => ({ ...previous, compactRatio: event.target.value })),
                  })),
                el(Field, { label: '保留尾部比例', hint: '0.05–0.8，默认 0.2：最近这么多上下文原样保留。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', step: '0.05', min: 0.05, max: 0.8,
                    value: draft.compactRetainRatio, disabled: !ready || busy || acpOwns || !draft.autoCompact,
                    onChange: event => setDraft(previous => ({ ...previous, compactRetainRatio: event.target.value })),
                  })),
                el(Field, { label: '里程碑水位', hint: '0.1 起，必须低于水位比例，默认 0.35。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', step: '0.05', min: 0.1, max: 0.9,
                    value: draft.milestoneRatio, disabled: !ready || busy || acpOwns || !draft.milestoneCompact,
                    onChange: event => setDraft(previous => ({ ...previous, milestoneRatio: event.target.value })),
                  })),
                el(Field, { label: '里程碑间隔（step）', hint: '1–64，默认 6。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', min: 1, max: 64,
                    value: draft.milestoneSteps, disabled: !ready || busy || acpOwns || !draft.milestoneCompact,
                    onChange: event => setDraft(previous => ({ ...previous, milestoneSteps: event.target.value })),
                  })),
                el(Field, { label: '上报窗口取法', hint: 'head = 链首前几条最小（推荐）；lead = 领路候选；min/max = 整链。' },
                  el('select', {
                    className: 'fml-input', value: draft.contextWindowMode, disabled: !ready || busy,
                    onChange: event => setDraft(previous => ({ ...previous, contextWindowMode: event.target.value })),
                  },
                    el('option', { value: 'head' }, 'head（链首几条最小）'),
                    el('option', { value: 'lead' }, 'lead（当前领路候选）'),
                    el('option', { value: 'min' }, 'min（整链最小）'),
                    el('option', { value: 'max' }, 'max（整链最大）')))),
              // ── 主动压缩：随时按当前渠道装得下的量，把中段历史折一次 ──────────
              el('div', { className: 'fml-row', style: { gap: 8, marginTop: 10, flexWrap: 'wrap' } },
                el(Field, { label: '压到硬墙的', hint: '0.1–0.9，默认 0.45：目标 = min(上报窗口, 硬墙) × 这个比例。免费池里同一轮可能落到 32k 的候选上，所以宁可一次压狠些。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', step: '0.05', min: 0.1, max: 0.9,
                    value: draft.compactTarget, disabled: busy || compactBusy,
                    onChange: event => {
                      const next = event.target.value
                      writeCompactTarget(next)
                      setDraft(previous => ({ ...previous, compactTarget: next }))
                    },
                  })),
                el('button', {
                  className: 'fml-btn', 'data-primary': 'true', disabled: busy || compactBusy,
                  title: '立即压缩（主动压缩：当场执行，不等水位、不等下一轮）',
                  onClick: async () => {
                    setCompactBusy(true); setCompactNote('')
                    try {
                      const ratio = Math.max(0.1, Math.min(0.9, Number(draft.compactTarget) || 0.45))
                      const result = await host.compactNow({ ratio, source: 'settings' })
                      // 回显里的每个数字都必须来自后端这一次的真实账目，前端不许自己编。
                      const backendWindow = Number(result?.window) || 0
                      const backendBudget = Number(result?.budget) || 0
                      const wall = backendWindow > 0
                        ? `目标 ${backendBudget.toLocaleString('en-US')} token（上报窗口 ${backendWindow.toLocaleString('en-US')} × ${Math.round(ratio * 100)}%）`
                        : `目标 ${Math.round(ratio * 100)}% 硬墙（后端没给出上报窗口）`
                      const owner = result?.owner === 'billion-context' ? '（ACP 接管下这是唯一能主动压的一层）' : ''
                      if (result?.executed === true) {
                        const saved = Number(result?.droppedTokens || 0).toLocaleString('en-US')
                        const folded = Number(result?.folded || 0)
                        const headline = typeof result?.note === 'string' && result.note.trim() !== ''
                          ? result.note
                          : `已当场压缩${folded > 0 ? `（折叠 ${folded} 条历史）` : ''}`
                        setCompactNote(`${headline} ${wall}${owner}（约省 ${saved} token）`)
                      } else if (result?.queued === true) {
                        setCompactNote(`${result?.note ?? '已排队。'} ${wall}${owner}`)
                      } else {
                        setCompactNote(`没有压缩：${result?.note ?? '后端没有给出原因。'}`)
                      }
                      if (typeof onSaved === 'function') onSaved()
                    } catch (error) {
                      setCompactNote(`压缩失败：${String(error?.message ?? error)}`)
                    } finally { setCompactBusy(false) }
                  },
                }, compactBusy ? '压缩中…' : '立即压缩'),
                el('button', {
                  className: 'fml-btn', disabled: busy || compactBusy,
                  title: '查询结果（最近一次主动压缩的真实账目）',
                  onClick: async () => {
                    setCompactBusy(true); setCompactNote('')
                    try {
                      const next = await host.status()
                      if (typeof onSaved === 'function') onSaved()
                      const note = next?.compact?.manual?.note
                      setCompactNote(note ? `最近一次手动压缩：${note}` : '还没有手动压过。点「立即压缩」，当场执行并在这里回显账目。')
                    } catch (error) {
                      setCompactNote(`读取失败：${String(error?.message ?? error)}`)
                    } finally { setCompactBusy(false) }
                  },
                }, '查询结果')),
              el('div', { className: 'fml-sub', style: { marginTop: 6 } },
                '主动压缩不等水位：点下去当场把中段历史折成一条摘要（就地改写当前会话历史），不用等 70%/90% 水位，也不用等下一轮。回显里的目标 token、已省 token 全部来自后端这一次的真实账目。'),
              compactNote ? el('div', { className: /(失败|没有压缩)/.test(compactNote) ? 'fml-err' : 'fml-ok' }, compactNote) : null,
              // ── 分母为什么是这个数：把整条链的真实窗口摆出来 ─────────────────
              // 免费池里「同一轮请求」可能落到 32k / 128k / 1M 的不同候选上；上报给宿主的
              // 只有一个数（head 档取链首前几条里最小的），所以仪表分母必然小于某些候选的窗口。
              // 这里逐条列出并标出「装不下本轮 prompt」的那几条，而不是让用户对着 100% 猜。
              (() => {
                const compact = status?.compact
                const list = compact?.candidates
                const rows = Array.isArray(list?.rows) ? list.rows : []
                if (rows.length === 0) return null
                const prompt = Number(list?.prompt) || 0
                const head = Number(list?.headCandidates) || 4
                // 上报窗口按哪条规则算出来的：服务端给了 windowMode 就照实说，
                // 没给就不能替它编一句「取前 N 条里最小的一条」。
                const mode = String(compact?.windowMode ?? status?.settings?.contextWindowMode ?? '').trim()
                const modeText = mode === 'head' ? `上报窗口取前 ${head} 条里最小的一条`
                  : mode === 'lead' ? '上报窗口取领路候选（lead）那一条'
                    : mode === 'min' ? '上报窗口取整链最小的一条'
                      : mode === 'max' ? '上报窗口取整链最大的一条'
                        : '上报窗口取法未知，需比较'
                const promptText = prompt > 0 ? `本轮 prompt ${prompt.toLocaleString('en-US')} token` : '本轮 prompt 未知，需比较'
                // 本轮真正会落到哪条候选（服务端给的运行时链首）：标出来，别让用户自己猜。
                const activeId = String(compact?.activeCandidateId ?? '')
                // 候选表要列全：链上每条的真实窗口就是「这个分母凭什么这么小」的答案，
                // 只铺前 8 条等于让用户以为后面的候选不存在。上限跟链上限（maxChain）对齐；
                // 真超了就把截断写清楚，不装作只有这么多。
                const limit = Math.max(1, Math.min(64, Number(status?.chain?.maxChain) > 0 ? Number(status.chain.maxChain) : 12))
                const shown = rows.slice(0, limit)
                const truncated = rows.length > shown.length
                const header = truncated
                  ? `候选窗口（只显示前 ${shown.length} 条，共 ${rows.length} 条；${modeText}，${promptText}）：`
                  : `候选窗口（共 ${rows.length} 条；${modeText}，${promptText}）：`
                return el('div', { className: 'fml-col', style: { gap: 4, marginTop: 10 } },
                  el('span', { className: 'fml-sub' }, header),
                  el('div', { className: 'fml-col', style: { gap: 2 } },
                    shown.map(row => {
                      const window = Number(row.window) || 0
                      const order = Number.isFinite(Number(row.order)) ? Number(row.order) : (Number(row.index) || 0)
                      // 每一行的「装得下 / 装不下」都必须来自这一行自己的窗口与本轮 prompt 的显式比较；
                      // 窗口未知就只说未知，不能靠 fits 字段或感觉蒙一个结论。
                      const fitMark = window <= 0 || prompt <= 0
                        ? '  ？窗口未知，需比较'
                        : window < prompt ? '  ⚠ 装不下本轮 prompt' : '  ✓ 装得下本轮 prompt'
                      return el('div', {
                        key: String(order) + row.id,
                        className: 'fml-sub',
                        style: { fontFamily: 'monospace', fontSize: '11px' },
                      },
                        `${String(order + 1).padStart(2, ' ')}. ${window > 0 ? window.toLocaleString('en-US').padStart(9, ' ') : '    未知  '}  ${row.id}` +
                        (row.lead ? '  ← 领路' : '') +
                        (activeId && row.id === activeId ? '  ★ 本轮用的' : '') +
                        fitMark)
                    })),
                  rows.some(row => row.window > 0 && prompt > 0 && row.window < prompt)
                    ? el('div', { className: 'fml-err' }, '有候选装不下本轮 prompt：换路落到它就会先 422（本地门）或被上游截断。点上面的「立即压缩」把请求压下来，比等它失败再重试省一趟。')
                    : null)
              })(),
              // ── 最近一次手动压缩的真实账目 ─────────────────────────────────
              (() => {
                const manual = status?.compact?.manual
                if (manual === undefined || manual === null || Number(manual.at) <= 0) return null
                const before = Number(manual.before) || 0
                const after = Number(manual.after) || 0
                const delta = before > 0 && after > 0 && after < before ? before - after : 0
                return el('div', { className: 'fml-sub', style: { marginTop: 10 } },
                  `最近一次手动压缩：${new Date(Number(manual.at)).toLocaleTimeString('zh-CN')}　` +
                  (delta > 0
                    ? `${before.toLocaleString('en-US')} → ${after.toLocaleString('en-US')} token（省 ${delta.toLocaleString('en-US')}）`
                    : '') +
                  (manual.note ? `　${manual.note}` : ''))
              })(),
              el('div', { className: 'fml-foot' }, (() => {
                const compact = status?.compact
                if (compact === undefined || compact === null) return '运行期压缩状态：宿主重载插件后显示。'
                if (compact.services?.gate === true) {
                  const acp = compact?.acp
                  const pct = Number(acp?.usagePct)
                  const used = Number(acp?.usedTokens) || 0
                  const win = Number(acp?.windowTokens) || 0
                  const head = acp?.detected === false ? 'ACP 日志还没读到水位' : `ACP 水位 ${pct}%（${used.toLocaleString('en-US')} / ${win.toLocaleString('en-US')}）`
                  const reported = [status?.compact?.reportedWindow, status?.settings?.reportedWindow]
                    .map(value => Number(value) || 0).find(value => value > 0) || 0
                  const prompt = [compact?.promptTokens, compact?.reportedWindowPrompt, status?.settings?.reportedWindowPrompt]
                    .map(value => Number(value) || 0).find(value => value > 0) || 0
                  // 上报窗口 < 本轮 prompt 时仪表会被夹成 100%，这里必须说「装不下」，
                  // 不能和上方卡片的「窗口小于本轮 prompt，会显示 100%」自相矛盾。
                  // 两个数缺一个时只说「未知，需比较」，不许给「装得下」这种结论。
                  const meter = reported > 0 && prompt > 0
                    ? reported >= prompt
                      ? ` · 上报窗口 ${reported.toLocaleString('en-US')}（本轮 prompt ${prompt.toLocaleString('en-US')}，装得下）`
                      : ` · 上报窗口 ${reported.toLocaleString('en-US')}（本轮 prompt ${prompt.toLocaleString('en-US')}，装不下：窗口小于本轮 prompt，会显示 100%）`
                    : reported > 0
                      ? ` · 上报窗口 ${reported.toLocaleString('en-US')}（本轮 prompt 未知，需比较）`
                      : prompt > 0
                        ? ` · 上报窗口未知，需比较（本轮 prompt ${prompt.toLocaleString('en-US')}）`
                        : ' · 上报窗口与本轮 prompt 都未知，需比较'
                  // 本轮真正会用的窗口（服务端按运行时候选序算的那一个）和上报窗口不是一回事：
                  // 上报窗口按 head 取法偏保守，仪表分母小不等于这一轮就装不下。两个都摆出来才不骗人。
                  const activeWindow = Number(compact?.activeWindow) || 0
                  const activeText = activeWindow > 0
                    ? prompt > 0
                      ? ` · 本轮实际窗口 ${activeWindow.toLocaleString('en-US')}（本轮 prompt ${prompt.toLocaleString('en-US')}，${activeWindow >= prompt ? '装得下' : '装不下：窗口小于本轮 prompt，会显示 100%'}）`
                      : ` · 本轮实际窗口 ${activeWindow.toLocaleString('en-US')}（本轮 prompt 未知，需比较）`
                    : ''
                  const staleText = compact?.reportedWindowStale === true
                    ? ' · 上报窗口已过期（换过渠道/模型，等待重算）'
                    : ''
                  const policy = compact?.policy
                  const tier = policy?.level === 'forced' ? ' · 水位 90%+：请求级折叠强制兜底' : policy?.level === 'opportunistic' ? ' · 水位 70%+：找机会压' : ''
                  const folds = compact?.folds
                  const ledger = folds !== undefined && Number(folds.folds) > 0 ? ` · 已兜底折叠 ${folds.folds} 次（省 ${Number(folds.savedTokens || 0).toLocaleString('en-US')} token）` : ''
                  return `运行期：${head}${meter}${activeText}${staleText}${tier}${ledger}（提前压缩让路给 ACP，请求级折叠仍兜底）`
                }
                const window = Number(compact.window) || 0
                const total = Number(compact.totalTokens) || 0
                const parts = [`窗口 ${window || '—'}`]
                if (window > 0) parts.push(`当前 ${total} / 水位 ${Math.floor(window * (Number(compact.ratio) || 0.55))}`)
                parts.push(`已压 ${Number(compact.count) || 0} 次`)
                if (compact.lastAt > 0) parts.push(`上次 ${new Date(compact.lastAt).toLocaleTimeString('zh-CN')}（${compact.lastReason === 'milestone' ? '里程碑' : '水位'}）`)
                if (compact.lastError) parts.push(`上次失败：${compact.lastError}`)
                return `运行期：${parts.join(' · ')}`
              })())),

el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '界面密度'),
              el(Switch, {
                checked: draft.compactSidebar, disabled: !ready || busy,
                label: '压缩侧边栏（插件 / 自动化任务等条目）',
                hint: '缩小侧栏面板条目与会话行的行高、字号和空白，把纵向空间还给主工作区；切换即时生效。',
                onChange: next => {
                  setDraft(previous => ({ ...previous, compactSidebar: next }))
                  host.syncCompactSidebar?.(next)
                },
              })),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '拖拽排序：模型顺序（优先）'),
              el('div', { className: 'fml-list', style: { gap: 6 } },
                (preview?.links ?? []).map((id, index) => el('div', { key: id, className: 'fml-drag-item' },
                  el('span', { className: 'fml-drag-handle' }, '⋮⋮'),
                  el('span', { className: 'fml-index' }, index + 1),
                  el('span', { className: 'fml-mono', style: { flex: 1 } }, id),
                  el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.links)
                      lines.splice(index, 1)
                      setDraft(prev => ({ ...prev, links: lines.join('\n') }))
                    },
                  }, '删除'),
                  index > 0 ? el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.links)
                      const swap = lines[index - 1]; lines[index - 1] = lines[index]; lines[index] = swap
                      setDraft(prev => ({ ...prev, links: lines.join('\n') }))
                    },
                  }, '↑') : null,
                  index < (preview?.links?.length ?? 1) - 1 ? el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.links)
                      const swap = lines[index + 1]; lines[index + 1] = lines[index]; lines[index] = swap
                      setDraft(prev => ({ ...prev, links: lines.join('\n') }))
                    },
                  }, '↓') : null
                ))
              ),
              el('div', { className: 'fml-note' }, '模型顺序优先，拖动上下箭头调整，保存后立即生效。')),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '拖拽排序：渠道顺序（作用于全部模型内部）'),
              el('div', { className: 'fml-list', style: { gap: 6 } },
                (tokenLines(draft.channelPriority).length > 0 ? tokenLines(draft.channelPriority) : ['trae','codebuddy','minimax','opencode']).map((ch, index) => el('div', { key: ch, className: 'fml-drag-item' },
                  el('span', { className: 'fml-drag-handle' }, '⋮⋮'),
                  el('span', { className: 'fml-index' }, index + 1),
                  el('span', { className: 'fml-mono', style: { flex: 1 } }, ch),
                  el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.channelPriority)
                      lines.splice(index, 1)
                      setDraft(prev => ({ ...prev, channelPriority: lines.join(', ') }))
                    },
                  }, '删除'),
                  index > 0 ? el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.channelPriority).join(',').split(',').map(s => s.trim()).filter(Boolean)
                      const swap = lines[index - 1]; lines[index - 1] = lines[index]; lines[index] = swap
                      setDraft(prev => ({ ...prev, channelPriority: lines.join(', ') }))
                    },
                  }, '↑') : null,
                  index < (tokenLines(draft.channelPriority).length || 4) - 1 ? el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      const lines = tokenLines(draft.channelPriority).join(',').split(',').map(s => s.trim()).filter(Boolean)
                      const swap = lines[index + 1]; lines[index + 1] = lines[index]; lines[index] = swap
                      setDraft(prev => ({ ...prev, channelPriority: lines.join(', ') }))
                    },
                  }, '↓') : null
                ))
              ),
              el('div', { className: 'fml-note' }, '渠道顺序作用于同名整理组内部，模型顺序优先级更高。')),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '对话队列与提示词历史'),
              el('div', { className: 'fml-note' },
                '这两块已经拆成两个独立插件，都能单独装、单独卸，和模型插件互不牵连：'),
              el('div', { className: 'fml-note' },
                '• 队列 = dsh-session-queue：待发送消息、拖动排序、崩溃续发，在设置侧栏「对话队列」一节。'),
              el('div', { className: 'fml-note' },
                '• 历史 = dsh-prompt-history：已发送提示词回顾，输入框 ↑/↓ 逐条回填、右侧栏独立栏目、可从会话日志回填，在设置侧栏「提示词历史」一节。'),
              el('div', { className: 'fml-row' },
                el('button', {
                  className: 'fml-btn', disabled: !ready,
                  onClick: () => { setMessage('队列设置已拆到侧栏「对话队列」一节，历史回顾在「提示词历史」一节。') },
                }, '知道了'))),

            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '思考深度'),
              el(Field, { label: '档位', hint: '后台自动映射到对应模型的实际思考强度，不覆盖你显式传入的参数。' },
                el('select', {
                  className: 'fml-select', value: String(draft.thinkingDepth), disabled: !ready || busy,
                  onChange: event => setDraft(previous => ({ ...previous, thinkingDepth: Number(event.target.value) })),
                },
                el('option', { value: '0' }, '自动适配（默认）'),
                el('option', { value: '1' }, '浅（快速响应）'),
                el('option', { value: '2' }, '中（平衡）'),
                el('option', { value: '3' }, '深（长思考/高输出）'),
              )),
            el('div', { className: 'fml-card' },
              el('span', { className: 'fml-card-title' }, '候选链'),
              el('div', { className: 'fml-grid' },
                el(Field, { label: '未手写时的自动策略', hint: 'auto 会先排有账号的渠道模型，再排 Kilo，最后匿名。' },
                  el('select', {
                    className: 'fml-select', value: draft.chainPolicy, disabled: !ready || busy,
                    onChange: event => setDraft(previous => ({ ...previous, chainPolicy: event.target.value })),
                  },
                  el('option', { value: 'auto' }, 'auto · 账号 → Kilo → 匿名'),
                  el('option', { value: 'accounts' }, 'accounts · 仅渠道账号'),
                  el('option', { value: 'public' }, 'public · 仅公共车道'))),
                el(Field, { label: '候选上限', hint: '1–64；免费车道会限流，过长会拖慢一次对话。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', min: 1, max: 64, value: draft.maxChain,
                    disabled: !ready || busy,
                    onChange: event => setDraft(previous => ({ ...previous, maxChain: event.target.value })),
                  }))),
              el(Field, {
                label: '手写链路（每行一个，从上到下即优先级）',
                hint: '支持：原始 id、channel:opencode、group:glm-5.3-flash、pool:名字、lane:beam-free、all。以 # 开头的行会被忽略。留空 = 自动候选。',
              },
              el('textarea', {
                className: 'fml-textarea', spellCheck: false, value: draft.links, disabled: !ready || busy,
                placeholder: '例如：\nchannel:opencode\nkilo-auto/free\ngroup:glm-5.3-flash\nlane:beam-free',
                onChange: event => setDraft(previous => ({ ...previous, links: event.target.value })),
              })),
              el('div', { className: 'fml-preview' },
                el('div', { className: 'fml-row', style: { justifyContent: 'space-between' } },
                  el('span', { className: 'fml-card-title' }, '链路预览'),
                  el('span', { className: 'fml-sub' }, preview === null ? (previewError ? '预览不可用' : '解析中…') : `${preview.links.length} 条生效（上限 ${preview.maxChain}）`)),
                previewError ? el('div', { className: 'fml-err' }, previewError) : null,
                preview !== null && preview.sources.length > 0
                  ? el('div', { className: 'fml-col', style: { gap: 2 } }, preview.sources.map((source, index) => el('div', { key: index, className: 'fml-src' },
                    el('span', { className: 'fml-mono' }, source.token),
                    el('span', { className: source.error ? 'fml-err' : 'fml-sub' }, source.error ?? `命中 ${source.count} 条`))))
                  : null,
                preview !== null && preview.links.length > 0
                  ? el('div', { className: 'fml-mono fml-note' }, preview.links.map((id, index) => `${index + 1}. ${id}`).join('　'))
                  : el('div', { className: 'fml-note' }, '留空时预览显示按当前策略自动生成的候选。'),
                preview !== null && preview.warnings.length > 0
                  ? el('div', { className: 'fml-warn' }, preview.warnings.join('；'))
                  : null)),

            el('details', { className: 'fml-adv' },
              el('summary', null, '高级：数据目录 / 端口 / 渠道与模型优先级'),
              el('div', { className: 'fml-adv-body' },
                el(Field, { label: '数据目录', hint: '账号、目录缓存、控制台配置所在；留空 = 产品根 data/。' },
                  el('input', {
                    className: 'fml-input fml-mono', value: draft.dataDir, disabled: !ready || busy,
                    placeholder: '留空使用默认 data/',
                    onChange: event => setDraft(previous => ({ ...previous, dataDir: event.target.value })),
                  })),
                el(Field, { label: '假接口端口', hint: '0 = 沿用 settings.json；被占用时自动共联已有实例。' },
                  el('input', {
                    className: 'fml-input fml-num', type: 'number', min: 0, max: 65535, value: draft.port,
                    disabled: !ready || busy,
                    onChange: event => setDraft(previous => ({ ...previous, port: event.target.value })),
                  })),
                el(Field, { label: '渠道优先级', hint: '逗号分隔；留空 = 读 data/curator.json（默认 trae, codebuddy, minimax, opencode）。' },
                  el('input', {
                    className: 'fml-input fml-mono', value: draft.channelPriority, disabled: !ready || busy,
                    placeholder: 'trae, codebuddy, minimax, opencode',
                    onChange: event => setDraft(previous => ({ ...previous, channelPriority: event.target.value })),
                  })),
                el(Field, { label: '模型优先级', hint: '逗号分隔的模型名（或渠道/模型 id）；留空 = 读 data/curator.json 的 modelPriority，再退到链序。这一层比渠道优先：排在前面的模型只要还有额度，就不会用后面的模型去顶。' },
                  el('input', {
                    className: 'fml-input fml-mono', value: draft.modelPriority, disabled: !ready || busy,
                    placeholder: 'glm-4.6, kimi-k2, deepseek-v3.2',
                    onChange: event => setDraft(previous => ({ ...previous, modelPriority: event.target.value })),
                  })),
                el('div', { className: 'fml-foot' }, `运行中配置：策略 ${status?.settings?.chainPolicy ?? '—'} · 上限 ${status?.settings?.maxChain ?? '—'} · 手写 ${status?.settings?.configuredLinks ?? 0} 行 · ${status?.settings?.proxyOnly ? '仅总代理' : '列出全部'}`))),
            el('div', { className: 'fml-foot' }, '保存写入 patch 层后，插件会按新配置重建总代理链；已开始的对话不受影响。'),
            el('div', { className: 'fml-foot' }, '忙碌时发送的消息由 DSH 原生排队（输入框上方的队列，可编辑 / 删除 / 插话发送）；本插件不再自建队列，也不拦截你的发送。'),
el('div', { className: 'fml-divider' })))
        }

        /* ── 会话里常驻显示「实际在用的渠道 · 模型」 ─────────────────────── */

        // 宿主在真正发起一次调用时写入 activeModel（冷却跳过的候选不算），
        // 这里只做轮询展示：不参与调度、失败静默（宿主半身没挂上时不打扰用户）。
        function ActiveModelChip({ host, initial, models, modelsRef, sessionId, useSession, useConversation }) {
          const [state, setState] = React.useState(initial ?? null)
          // 渲染时直接读一次会话的当前模型选择（不依赖 effect，宿主/测试环境都成立）
          // 会话真实的模型选择：只有它就是本插件时才显示「免费调度」状态，
          // 否则如实显示当前真正在服务的 provider · model（绝不挂着 free-proxy 的旧状态）。
          const readSelection = React.useCallback(() => {
            try {
              const service = typeof models === 'function' ? models() : models ?? modelsRef?.current
              if (service === undefined || service === null) return null
              const directory = service.directoryFor(sessionId)
              const snapshot = directory?.store?.getSnapshot?.()
              const current = snapshot?.current
              if (current === undefined || current === null) return null
              return { provider: String(current.provider ?? ''), model: String(current.model ?? '') }
            } catch { return null }
          }, [models, modelsRef, sessionId])
          React.useEffect(() => {
            let alive = true
            const tick = () => {
              host.activeModel()
                .then(value => { if (alive) setState(value) })
                .catch(() => { /* 数据面不可用时静默 */ })
            }
            tick()
            const timer = setInterval(tick, 2000)
            return () => { alive = false; clearInterval(timer) }
          }, [])

          const selection = readSelection()
          const status = typeof state?.status === 'string' ? state.status : 'idle'
          const updatedAt = Number(state?.updatedAt ?? state?.since ?? 0)
          // 90 秒没有任何心跳就当作已经不在工作：宁可什么都不显示，也不虚报「尝试中」
          // 胶囊常驻：不做「多久没心跳就隐藏」的判断（思考/工具阶段本来就没有正文心跳，
          // 刷新插件也会让宿主瞬时归零）。状态只影响右边那枚小旗子，不影响是否显示。
          const freeAlive = true
          const ours = selection !== null && (selection.provider === 'free-model-local' || selection.model === 'free-proxy')
          // 运行态：宿主在不同插槽给的订阅 hook 不同（输入区是 useSession、会话头部是
          // useConversation）。优先用会话快照（它的 running 才是真的在跑），退化到 session
          // 快照；两个都没有（例如组件被单测直接渲染）就当作不在运行，绝不虚报「运行中」。
          const runningHook = typeof useConversation === 'function'
            ? useConversation
            : (typeof useSession === 'function' ? useSession : null)
          let running = false
          try { if (runningHook !== null) running = runningHook(snapshot => snapshot?.running) === true } catch { running = false }

          // 不是本插件在服务：显示会话真实的 provider · model，状态只写「运行中 / 待命」
          if (selection !== null && !ours) {
            const label = selection.provider || '?';
            const name = selection.model || '';
            return el('span', {
              className: running ? 'fml-live fml-live-working' : 'fml-live fml-live-other',
              title: [`当前会话模型：${label}/${name}`, running ? '状态：运行中（未走本地免费渠道）' : '状态：待命（未走本地免费渠道）'].join('\n'),
            },
            el('span', { className: 'fml-live-dot' }),
            el('span', { className: 'fml-live-channel' }, label),
            el('span', { className: 'fml-live-sep' }, '·'),
            el('span', { className: 'fml-live-name' }, name || '-'),
            el('span', { className: 'fml-live-flag' }, running ? '运行中' : '直连'))
          }

          // 本插件在服务（或还读不到选择）：显示真实的免费渠道调度状态
          if (typeof state?.id !== 'string' || state.id === '') {
            if (ours) return el('span', { className: 'fml-live' }, el('span', { className: 'fml-live-dot' }), el('span', { className: 'fml-live-channel' }, '免费渠道'), el('span', { className: 'fml-live-sep' }, '·'), el('span', { className: 'fml-live-name' }, '待调度'))
            return null
          }
          if (!freeAlive) return null // 保留兜底，正常情况下恒为 true
          const since = Number(state.since) > 0 ? new Date(Number(state.since)).toLocaleTimeString() : ''
          const history = Array.isArray(state.history) ? state.history.slice(0, 8) : []
          const statusText = status === 'working' ? '生成中' : status === 'trying' ? '尝试中' : '待命'
          return el('span', {
            className: status === 'working' ? 'fml-live fml-live-working' : 'fml-live',
            title: [
              `实际调用：${state.id}`,
              `状态：${statusText}`,
              since === '' ? '' : `时间：${since}`,
              history.length > 1 ? `最近切换：${history.map(item => item.id).join(' → ')}` : '',
            ].filter(Boolean).join('\n'),
          },
          el('span', { className: 'fml-live-dot' }),
          el('span', { className: 'fml-live-channel' }, state.channel || '?'),
          el('span', { className: 'fml-live-sep' }, '·'),
          el('span', { className: 'fml-live-name' }, state.name || state.id),
          el('span', { className: 'fml-live-flag' }, statusText))
        }


        /* ── 主界面右上角的全局「重载插件」按钮 ─────────────────────────────── */

        // 与具体页面无关：任何会话头部都能点，作用等于「重启一次 DSH」——
        // 之所以放在 header utilities，是因为那里是宿主自己的右上角工具行，
        // 不会像自绘浮层那样被窗口的最小化/关闭按钮压住。
        //
        // 注意：这里**必须**走 plugins.reload（等价重启：插件 host 代码 + 客户端 bundle 一起重建），
        // 不能走 host.refresh —— 那是「模型目录刷新」，只重新拉一次 /v1/models，
        // 点了会显示 ✓ 但其实什么都没重载（历史 bug：曾经因为 refresh 存在而误调它）。
        function GlobalReloadButton({ host }) {
          const [state, setState] = React.useState('idle')
          const [note, setNote] = React.useState('')
          // 自觉醒：点完之后主动回读宿主状态，用 build.loaded / build.disk 指纹判断
          // 「新代码到底装上没有」。只报「已提交」是不够的 —— 曾经出现过点了显示 ✓、
          // 实际走的却是目录刷新（host.refresh），插件代码一个字节都没换。
          const verify = async (waited) => {
            const deadline = Date.now() + 12_000
            for (;;) {
              let status
              try {
                status = await host.status()
              } catch { status = undefined }
              const build = status?.build
              if (build && typeof build === 'object') {
                if (build.stale === false) {
                  return { ok: true, waited: waited + (12_000 - (deadline - Date.now())), version: status?.version }
                }
              }
              if (Date.now() > deadline) {
                return build && typeof build === 'object'
                  ? { ok: false, reason: '宿主仍在跑旧代码（loaded ≠ disk）' }
                  : { ok: false, reason: '宿主没有回报构建指纹（插件 host 半身可能还没挂上）' }
              }
              await new Promise(resolve => setTimeout(resolve, 400))
            }
          }
          const run = async () => {
            if (state === 'busy') return
            setState('busy')
            setNote('')
            try {
              const value = await host.reloadPlugins()
              let status = null
              if (typeof host.reloadStatus === 'function') {
                const deadline = Date.now() + 10_000
                for (;;) {
                  await new Promise(resolve => setTimeout(resolve, 350))
                  try { status = await host.reloadStatus() } catch { status = null }
                  if (status?.reconcile !== null && status?.reconcile !== undefined) break
                  if (status?.error !== '' && status?.error !== undefined && status?.error !== null) break
                  if (Date.now() > deadline) break
                }
              }
              const verdict = await verify(Date.now())
              if (verdict.ok) {
                setState('ok')
                setNote(`已全局刷新并自证生效：${describeReload(value, status ?? { build: value?.build })}。宿主现在跑的就是磁盘上的新代码（v${verdict.version ?? '?'}）。执行中的任务没有被打断。`)
              } else {
                setState('fail')
                setNote(`已提交重载，但没通过自证：${verdict.reason}。请按一次 Ctrl+R 重建页面；仍然无效就重启一次 DSH（宿主侧改动只有真重载才会进来）。`)
              }
            } catch (caught) {
              setState('fail')
              setNote(`重载失败：${String(caught?.message ?? caught)}`)
            }
          }
          const glyph = state === 'busy' ? '…' : state === 'ok' ? '✓' : state === 'fail' ? '!' : '⟳'
          const title = note === ''
            ? '全局刷新：把插件与客户端改动全部重新加载一遍（等价重启，不会打断正在执行的任务）'
            : note
          return el('button', {
            className: 'fml-icon-btn',
            type: 'button',
            title,
            'aria-label': '全局刷新',
            'data-state': state,
            onClick: () => { void run() },
            disabled: state === 'busy',
          },
          el('span', { className: 'fml-icon-glyph' }, glyph))
        }

        /* ── 页面容器 ──────────────────────────────────────────────────────── */

        function Page({ form, host }) {
          const [tab, setTab] = React.useState('overview')
          const [status, setStatus] = React.useState(null)
          const [catalog, setCatalog] = React.useState(null)
          const [accounts, setAccounts] = React.useState(null)
          const [busy, setBusy] = React.useState('')
          const [error, setError] = React.useState('')
          const [tests, setTests] = React.useState({})
          const [checkin, setCheckin] = React.useState(null)
          const [credits, setCredits] = React.useState(null)
          const [creditsBusy, setCreditsBusy] = React.useState(false)
          const [actionBusy, setActionBusy] = React.useState('')
          const [actionError, setActionError] = React.useState('')
          const [actionNote, setActionNote] = React.useState('')

          const loadStatus = React.useCallback(async () => {
            const next = await host.status()
            setStatus(next)
            host.cache.status = next
            return next
          }, [host])

          const loadCatalog = React.useCallback(async () => setCatalog(await host.catalog()), [host])
          const loadAccounts = React.useCallback(async () => setAccounts(await host.accounts()), [host])
          const loadCheckin = React.useCallback(async () => {
            try { setCheckin(await host.checkin()) } catch { setCheckin(null) }
          }, [host])
          const loadCredits = React.useCallback(async () => {
            try { setCredits(await host.credits()) } catch (caught) { setCredits({ error: String(caught?.message ?? caught), providers: [] }) }
          }, [host])

          const reloadAll = React.useCallback(async (which = 'all') => {
            setBusy(which)
            setError('')
            try {
              await Promise.all([loadStatus(), loadCatalog(), loadAccounts(), loadCheckin(), loadCredits()])
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally {
              setBusy('')
            }
          }, [loadStatus, loadCatalog, loadAccounts])

          React.useEffect(() => { void reloadAll('boot') }, [reloadAll])

          // 上下文显示必须「随时」是真的：上报窗口 / 本轮 prompt / 候选表都来自 status，
          // 而免费渠道一轮一换（32k / 128k / 1M），只在打开页面时拉一次迟早骗人。
          // 可见时每 5 秒拉一次；页面隐藏就停；离开页面时把轮询彻底拆掉。
          React.useEffect(() => {
            const release = acquireStatusPoller(host, next => {
              setStatus(next)
              host.cache.status = next
            })
            return release
          }, [host])

          const refreshCatalog = async () => {
            setBusy('refresh')
            setError('')
            try {
              await host.refreshCatalog()
              await Promise.all([loadStatus(), loadCatalog()])
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally {
              setBusy('')
            }
          }

          const runAction = async (key, body) => {
            setActionBusy(key)
            setActionError('')
            setActionNote('')
            try {
              await body()
            } catch (caught) {
              setActionError(String(caught?.message ?? caught))
            } finally {
              setActionBusy('')
            }
          }

          const accountAction = (kind, args = {}) => {
            if (kind === 'reorder') return runAction(`reorder:${args.provider}`, async () => setAccounts(await host.reorderAccounts(args.provider, args.orderedIds)))
            if (kind === 'rename') return runAction(`account:${args.accountId}`, async () => setAccounts(await host.setAccount(args.accountId, { nickname: args.nickname })))
            if (kind === 'account.toggle') return runAction(`account:${args.accountId}`, async () => setAccounts(await host.setAccount(args.accountId, { enabled: args.enabled })))
            if (kind === 'account.reset') return runAction(`account:${args.accountId}`, async () => {
              const value = await host.resetAccount(args.accountId)
              if (value?.accounts) setAccounts(value.accounts)
              setActionNote('已清除该账号的限流标记')
            })
            if (kind === 'provider.reset') return runAction(`provider:${args.provider}`, async () => {
              const value = await host.resetProvider(args.provider)
              if (value?.accounts) setAccounts(value.accounts)
              setActionNote(`已重置 ${providerLabel(args.provider)} 全部账号的限流标记`)
            })
            if (kind === 'checkin.toggle') return runAction('checkin', async () => {
              setCheckin(await host.setCheckin(args.enabled))
              setActionNote(args.enabled ? '已开启每日自动签到' : '已关闭每日自动签到')
            })
            if (kind === 'checkin.run') return runAction('checkin', async () => {
              setCheckin(await host.runCheckin())
              setActionNote('签到任务已执行')
            })
            if (kind === 'backup.export') return runAction('backup', async () => {
              const value = await host.exportBackup()
              const payload = value?.payload ?? value
              const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
              const url = URL.createObjectURL(blob)
              const anchor = document.createElement('a')
              anchor.href = url
              anchor.download = `fml-channels-${new Date().toISOString().slice(0, 10)}.json`
              anchor.click()
              setTimeout(() => URL.revokeObjectURL(url), 4000)
              const warnings = Array.isArray(value?.warnings) ? value.warnings : []
              setActionNote(warnings.length > 0 ? `已导出（${warnings.length} 条提示）：${warnings.slice(0, 2).join('；')}` : '账号备份已导出')
            })
            if (kind === 'backup.import') return runAction('backup', async () => {
              let parsed
              try { parsed = JSON.parse(args.text) } catch { throw new Error('备份文件不是合法 JSON') }
              if (typeof window !== 'undefined' && typeof window.confirm === 'function'
                && !window.confirm(`导入会整体替换当前账号池（${args.name ?? '未命名文件'}），继续？`)) return
              const result = await host.importBackup(parsed)
              await reloadAll('backup')
              setActionNote(`导入完成：账号 ${result?.accountsImported ?? 0}，凭据 ${result?.credentialsImported ?? 0}，跳过 ${result?.skipped ?? 0}`)
            })
            return undefined
          }

          const openConsole = () => {
            const url = status?.managementUrl
            if (url) window.open(url, '_blank', 'noopener')
          }

          const testModel = async id => {
            setTests(previous => ({ ...previous, [id]: { busy: true, result: previous[id]?.result ?? null, error: '' } }))
            try {
              const result = await host.testModel(id)
              setTests(previous => ({ ...previous, [id]: { busy: false, result, error: '' } }))
            } catch (caught) {
              setTests(previous => ({ ...previous, [id]: { busy: false, result: null, error: String(caught?.message ?? caught) } }))
            }
          }

          return el('div', { className: 'fml-root' },
            el('div', { className: 'fml-pagebar' },
              el('div', { className: 'fml-pagebar-title' }, '本地免费总代理'),
              el('div', { className: 'fml-pagebar-actions' },
                el('button', { className: 'fml-btn', onClick: () => { void reloadAll('refresh') }, disabled: busy !== '' }, busy === 'refresh' ? '刷新中…' : '刷新数据'))
            ),
            el(Tabs, { value: tab, onChange: setTab }),
            error ? el('div', { className: 'fml-err' }, `数据面异常：${error}`) : null,
            error && status === null
              ? el('div', { className: 'fml-empty' }, '未能读取本地服务：新版设置页通过宿主同源路由 api/free-model-local 取数。若刚更新插件，请完全退出并重开 DeepSeek Harness（热切换只重载配置，不重载 host 模块），再回到此页。')
              : null,
            tab === 'overview'
              ? el(OverviewTab, {
                status, catalog, accounts, busy,
                onRefresh: () => { void reloadAll('refresh') },
                onRestart: async () => {
                  const yes = typeof window.confirm !== 'function'
                    || window.confirm('重启本地服务会让正在进行的请求中断（约 5–15 秒），继续？')
                  if (!yes) return
                  try {
                    setBusy('restart')
                    setError('')
                    await host.restartService()
                    await reloadAll('')
                  } catch (caught) {
                    setError(String(caught?.message ?? caught))
                  } finally {
                    setBusy('')
                  }
                },
                onOpenConsole: openConsole,
                onSwitch: setTab,
              })
              : null,
            tab === 'chain'
              ? el(ChainTab, {
                status, catalog, busy, tests,
                onRefresh: refreshCatalog,
                onSwitch: setTab,
                onTest: id => { void testModel(id) },
              })
              : null,
            tab === 'accounts'
              ? el(AccountsTab, {
                status, accounts, busy, checkin, actionBusy, actionError,
                credits, creditsBusy,
                onRefreshCredits: async () => {
                  setCreditsBusy(true)
                  try {
                    setCredits(await host.credits({ force: true }))
                  } catch (caught) {
                    setError(String(caught?.message ?? caught))
                  } finally {
                    setCreditsBusy(false)
                  }
                },
                onRefresh: async () => {
                  setBusy('accounts')
                  try {
                    await Promise.all([loadAccounts(), loadCheckin(), loadCredits()])
                  } catch (caught) { setError(String(caught?.message ?? caught)) } finally { setBusy('') }
                },
                onOpenConsole: openConsole,
                onAction: accountAction,
                note: actionNote,
                host,
                onLoginChanged: async () => {
                  try {
                    // 登录后账号/额度/签到三处都会变（新账号已接入并当场签到过），一起回读
                    await Promise.all([loadAccounts(), loadCredits(), loadCheckin()])
                  } catch (caught) { setError(String(caught?.message ?? caught)) }
                },
              })
              : null,
            tab === 'models'
              ? el(ModelsTab, {
                status, catalog, busy, tests,
                onRefresh: refreshCatalog,
                onTest: id => { void testModel(id) },
              })
              : null,
            tab === 'settings'
              ? el(SettingsTab, {
                form, status, host,
                onSaved: () => { void reloadAll('saved') },
              })
              : null)
        }

        /* ── 模块入口 ──────────────────────────────────────────────────────── */

        exports.name = 'free-model-local-client'
        exports.inject = ['slots', 'remote']

        exports.apply = async function apply(ctx) {
          const cache = { status: null }

          // 数据面走宿主 webServer 的同源 JSON 路由。路径必须是 document-relative
          // （宿主 GUI 用 <base href="./">；以 / 开头会逃出前缀，永远到不了宿主路由）。
          const DATA_ENDPOINT = 'api/free-model-local'

          // 侧边栏密度：整组压缩规则由根属性 data-fml-compact-sidebar 控制，
          // 设置页开关即时生效（不必等全局刷新），持久化仍写进插件配置。
          const syncCompactSidebar = enabled => {
            const root = typeof document !== 'undefined' ? document.documentElement : null
            if (root === null || root === undefined) return
            if (enabled) root.setAttribute('data-fml-compact-sidebar', '1')
            else root.removeAttribute('data-fml-compact-sidebar')
          }

          const callData = async (method, args = {}, signal) => {
            let response
            try {
              response = await fetch(DATA_ENDPOINT, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ method, args }),
                signal,
              })
            } catch (error) {
              throw new Error(`连不上宿主数据路由（${DATA_ENDPOINT}）：${error?.message ?? error}`)
            }
            if (!response.ok) throw new Error(`数据路由 HTTP ${response.status}（插件 host 半身未挂载或版本过旧）`)
            const payload = await response.json()
            if (payload?.ok !== true) throw new Error(payload?.error?.message ?? `数据方法 ${method} 失败`)
            return payload.value
          }

          const host = {
            syncCompactSidebar,
            cache,
            call: callData,
            status: () => callData('status'),
            catalog: () => callData('catalog'),
            accounts: () => callData('accounts'),
            refreshCatalog: () => callData('refreshCatalog'),
            restartService: () => callData('service.restart'),
            refresh: () => callData('refresh'),
          reloadPlugins: () => callData('plugins.reload'),
          reloadStatus: () => callData('plugins.reloadStatus'),
            testModel: id => callData('testModel', { model: id }),
            previewChain: tokens => callData('chainPreview', { tokens }),
            setAccount: (accountId, patch) => callData('account.update', { accountId, patch }),
            reorderAccounts: (provider, orderedIds) => callData('account.reorder', { provider, orderedIds }),
            resetAccount: accountId => callData('account.reset', { accountId }),
            resetProvider: provider => callData('account.resetAll', { provider }),
            setProviderEnabled: (provider, enabled) => callData('provider.setEnabled', { provider, enabled }),
            createAccount: provider => callData('account.create', { provider }),
            pollLogin: (accountId, provider) => callData('account.pollLogin', { accountId, provider }),
            opencodeAddAnonymous: nickname => callData('opencode.addAnonymous', { nickname }),
            opencodeAddAccount: (apiKey, nickname) => callData('opencode.addAccount', { apiKey, nickname }),
            opencodeSetProxy: (accountId, proxy) => callData('opencode.setProxy', { accountId, proxy }),
            opencodeTestProxy: proxy => callData('opencode.testProxy', { proxy }),
            exportBackup: () => callData('backup.export'),
            importBackup: payload => callData('backup.import', { payload }),
            checkin: () => callData('checkin.get'),
            credits: payload => callData('credits', payload ?? {}),
            schedulingRefresh: () => callData('scheduling.refresh', { force: true }),
            compactNow: (input = {}) => callData('compact.now', input),
            clearCooldowns: () => callData('scheduling.clearCooldowns'),
            balanceAccounts: (input = {}) => callData('accounts.balance', input),
            activeModel: () => callData('activeModel.get'),
            setCheckin: enabled => callData('checkin.set', { enabled }),
            runCheckin: () => callData('checkin.run'),
            // 登录成功后立即补签到（只打刚接入的渠道）+ 核对账号顺位 + 重排候选链
            checkinAfterLogin: provider => callData('checkin.afterLogin', { provider }),
          }

          // 样式只在组件树外做一次注入（宿主约定：不得 append 到 body 渲染区以外）
          const styleId = 'free-model-local: settings styles'
          const injectStyles = () => {
            const existing = document.querySelector('style[data-free-model-local="true"]')
            if (existing) existing.remove()
            const style = document.createElement('style')
            style.dataset.freeModelLocal = 'true'
            style.textContent = STYLES
            document.head.append(style)
            return () => style.remove()
          }
          if (typeof ctx.effect === 'function') ctx.effect(injectStyles, styleId)
          else injectStyles()

          // 侧边栏密度是全局外观，不依赖设置页是否打开：启动时读一次运行配置。
          void callData('status')
            .then(next => syncCompactSidebar(next?.settings?.compactSidebar !== false))
            .catch(() => syncCompactSidebar(true))

          ctx.slots.inject('plugins.row.config', function* () {
            yield ctx.slots.register({ name: 'plugins.row.config', key: 'dsh-free-model-local#free-model-local' }, props => {
              if (props?.view === 'summary') {
                const status = cache.status
                if (status === null) return el('span', null, '总代理 · 正在读取…')
                const chain = status.chain ?? { links: [] }
                return el('span', { className: 'fml-row' },
                  el('span', null, `总代理 · ${(chain.links ?? []).length} 候选`),
                  el('span', { className: 'fml-sub' }, `· ${status.counts?.accountsEnabled ?? 0} 账号 / ${status.counts?.raw ?? 0} 模型`),
                  chain.warnings?.length ? el('span', { className: 'fml-warn' }, ' · 链路告警') : null)
              }
              return el(Page, { form: props?.form, host })
            })
          })

          // 一等公民的设置页：让它在 设置 侧栏直接可见，而不只藏在
          // 设置 → 插件 → 本 bundle → 行配置 里。列表槽注册形状与
          // skills-manager 等实装一致（id/order/label，label 可为函数）。
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'free-model-local',
            order: 40,
            label: '本地免费模型',
          }, () => el(Page, { host })))

          let liveModels = null
          ctx.inject(['modelDirectories'], scope => {
            liveModels = scope.modelDirectories
            scope.effect(() => () => { liveModels = null })
          })

          // 会话头部（页面最上面）的常驻小字：最近一次真实调用的「渠道 · 模型」。
          // 换路时的那一行小字（showSwitchNotice）是事件性的，这块是常驻状态。
          // 放在 header.utilities 而不是 conversation.input.right：输入区那一格会被
          // 输入框的活动态整块 hidden，且贴着输入框，挡住用户打字。
          ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'free-model-local-live',
            order: 20,
            label: '本地免费模型',
          }, (...args) => {
            // 列表槽的工厂可能拿到标准 props 对象，也可能只拿到 sessionId，两种都兼容
            const props = args[0] !== null && typeof args[0] === 'object' ? args[0] : undefined
            const sessionId = props?.sessionId ?? (typeof args[0] === 'string' ? args[0] : undefined)
            return el(ActiveModelChip, { host, models: () => liveModels, sessionId, useSession: props?.useSession, useConversation: props?.useConversation })
          }))




          // 主界面右上角（会话头部工具行）的全局按钮：热重载插件。
          // 与设置页无关，任何会话都能用。
          ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'free-model-local-reload',
            order: 30,
            label: '重载插件',
          }, () => el(GlobalReloadButton, { host })))

          // 不再 $mount 自定义 remote 命名空间：DSH 的 api-remotes 能力集在构建期
          // 固定，第三方插件的命名空间进不去；数据面统一走上面的同源路由。
        }

        // 测试钩子：tools/smoke-client.mjs 用假 React 跑组件函数体，抓引用错误；
        // 不参与宿主渲染，也不导出任何数据。
        exports.__internals = { OverviewTab, ChainTab, AccountsTab, ModelsTab, SettingsTab, Page, ActiveModelChip, GlobalReloadButton, LoginOverlay, OAuthLogin, REMOTE, createStatusPoller, acquireStatusPoller, readCompactTarget, writeCompactTarget }
      },
    },
  }

  const cache = Object.create(null)
  function load(id) {
    if (cache[id]) return cache[id].exports
    const entry = modules[id]
    if (!entry) throw new Error('Unknown free-model-local browser module: ' + id)
    const module = { exports: {} }
    cache[id] = module
    entry.run(module, module.exports, request => Object.hasOwn(entry.imports, request) ? load(entry.imports[request]) : require(request))
    return module.exports
  }
  return load('client/index.js')
} })
