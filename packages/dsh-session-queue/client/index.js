/**
 * dsh-session-queue — 对话队列的独立插件（客户端半身）。
 *
 * 一切「排队」相关的界面都在这里，不再分散在其它插件里：
 *  1. 输入框右侧控件：⤓ 存为待发、⇥ 发下一条、⏵ 继续；
 *     浮层就是待发送队列，**按住即可拖动排序**，也支持单条发送 / 删除。
 *  2. 设置侧栏「对话队列」页：队列全表（可拖动排序）、续发开关、清空。
 *
 * 数据面：宿主同源路由 POST api/session-queue（loopback + POST-only），
 * 队列落盘在 data/pending-queue.json。
 *
 * 封装格式照抄 DSH client bundle 约定（window.__ModuleLoader__.load + 模块表），
 * React 由宿主提供。
 */
window.__ModuleLoader__.load({ id: 'dsh-session-queue', factory: (require) => {
  const modules = {
    'client/index.js': {
      imports: {},
      run(module, exports, require) {
        'use strict'
        const React = require('react')
        const el = React.createElement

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
/* ── 输入区助手：队列徽标 + 可拖动排序的队列浮层 ─────────────────────── */
.fml-assist{position:relative;display:inline-flex;align-items:center;gap:2px}
.fml-queue-btn{border-color:var(--dsw-alias-border-l1)}
.fml-continue-btn:hover{color:var(--dsw-specific-accent,#4c8dff)}
.fml-badge-num{font-size:11px;font-weight:600;line-height:1;padding:1px 4px;border-radius:999px;background:var(--dsw-specific-accent,#4c8dff);color:#fff;font-variant-numeric:tabular-nums}
.fml-hist{position:fixed;z-index:10000;bottom:96px;display:flex;flex-direction:column;max-height:min(46vh,360px);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 12px 32px rgba(0,0,0,.18);overflow:hidden}
.fml-hist-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
.fml-hist-hint{opacity:.75}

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
/* ── 队列面板（拖动排序） ─────────────────────────────────────────────── */
.fml-queue-sec{border-top:1px solid var(--dsw-alias-border-l1);margin-top:2px}
.fml-queue-list{display:flex;flex-direction:column;gap:4px;padding:4px;overflow-y:auto;max-height:min(30vh,240px)}
.fml-queue-row{display:flex;align-items:center;gap:6px;padding:3px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);cursor:grab;font-size:12px;line-height:1.45}
.fml-queue-row:active{cursor:grabbing}
.fml-queue-row.fml-dragging{opacity:.4}
.fml-queue-row.fml-drop-target{border-color:var(--dsw-alias-brand-primary);box-shadow:inset 0 2px 0 var(--dsw-alias-brand-primary)}
`

        /* ── 基础控件（自写，颜色只用宿主 token） ─────────────────────────── */

        function Badge({ text, tone = '', dot = false }) {
          return el('span', { className: 'fml-badge', 'data-tone': tone },
            dot ? el('span', { className: 'fml-dot', 'data-tone': tone }) : null,
            text)
        }

        function Switch({ checked, onChange, label, hint, disabled = false }) {
          return el('label', { className: 'fml-switch', 'data-disabled': disabled ? 'true' : 'false' },
            el('span', {
              className: 'fml-switch-track', 'data-on': checked ? 'true' : 'false',
              onClick: () => { if (!disabled) onChange?.(!checked) },
            }, el('span', { className: 'fml-switch-knob' })),
            el('span', null,
              el('span', { className: 'fml-field-label' }, label),
              hint === undefined ? null : el('span', { className: 'fml-note', style: { display: 'block' } }, hint)))
        }

        function Card({ title, extra, children }) {
          return el('div', { className: 'fml-card' },
            title === undefined ? null : el('div', { className: 'fml-card-head' },
              el('span', { className: 'fml-card-title' }, title), extra ?? null),
            children)
        }

        function fmtClock(ms) {
          if (!Number.isFinite(ms) || ms <= 0) return '—'
          const date = new Date(ms)
          const pad = value => String(value).padStart(2, '0')
          return `${pad(date.getHours())}:${pad(date.getMinutes())}`
        }

                const previewOf = text => {
          const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
          return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat
        }

        /**
         * 挂在输入框右侧的一枚小控件 + 一个队列浮层，做三件事：
         *  1. 待发送队列：本轮结束后自动接着发下一条；徽标点开浮层可拖排序、单条发 / 删；
         *  2. 「⤓ 存为待发」把当前草稿塞进持久队列；
         *  3. 「⏵ 继续」在空档里把断掉的活接上。
         *
         * （↑/↓ 调历史提示词那段已经拆到独立插件 dsh-prompt-history，这里不再碰键盘。）
         */
        function ComposerAssist({ host, inputActions, useInput, useSessionStatus, useProjection, sessionId, initial }) {
          const draft = typeof useInput === 'function' ? String(useInput(snapshot => snapshot?.draft ?? '') ?? '') : ''
          const phase = typeof useInput === 'function' ? String(useInput(snapshot => snapshot?.phase ?? 'plain') ?? 'plain') : 'plain'
          let running = false
          let blocked = false
          try {
            if (typeof useSessionStatus === 'function' && typeof sessionId === 'string') {
              const entry = useSessionStatus(snapshot => snapshot?.get?.(sessionId))
              running = entry?.running === true
              blocked = entry?.pendingInteraction !== undefined && entry?.pendingInteraction !== null
            }
          } catch { running = false; blocked = false }

          // DSH 原生队列（inbox 的 next-turn）：运行中按 Enter 排进去的消息就在这儿。
          // 它只活在会话里，DSH 一崩就没了，所以我们顺带把每一条备份到磁盘队列。
          let nativeRows = []
          try {
            if (typeof useProjection === 'function') {
              const inbox = useProjection('inbox')
              const rows = inbox?.['next-turn']
              if (Array.isArray(rows)) {
                nativeRows = rows
                  .map(row => ({
                    id: String(row?.id ?? ''),
                    text: Array.isArray(row?.content)
                      ? row.content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('')
                      : '',
                  }))
                  .filter(row => row.id !== '' && row.text.trim() !== '')
              }
            }
          } catch { nativeRows = [] }


          const [queue, setQueue] = React.useState(Array.isArray(initial?.queue) ? initial.queue : [])
          const [open, setOpen] = React.useState(false)

          const [anchor, setAnchor] = React.useState(null)
          const [note, setNote] = React.useState('')
          const [autoDrain, setAutoDrain] = React.useState(true)
          const [dragId, setDragId] = React.useState('')
          const [dragOverId, setDragOverId] = React.useState('')

          const draftRef = React.useRef('')
          const phaseRef = React.useRef('plain')

          const openRef = React.useRef(false)

          const runningRef = React.useRef(running)
          const queueRef = React.useRef(queue)
          const drainingRef = React.useRef(false)
          const setDraftRef = React.useRef(null)
          const manualRef = React.useRef(false)
          const handledRequestRef = React.useRef(0)
          const drainRef = React.useRef(null)
          const nativeRowsRef = React.useRef([])
          // 本次会话里「亲眼见过它在原生队列里」的 id。
          // 只有见过之后又消失，才算被 DSH 执行掉 → 删备份；
          // 崩溃重启后原生队列是空的，这些 id 一次都没见过 → 备份留住。
          const seenNativeRef = React.useRef(new Set())
          // 本次运行期由镜像产生的备份 id：它们仍归 DSH 原生队列管，自动续发要跳过。
          // 重启后原生队列是空的，那时读到的备份不在这个集合里 → 才是真正需要接手的。
          const ownedBackupsRef = React.useRef(new Set())
          // 开机只自动续一次：用户开了「意外重启后自动续队列」，就在第一次读到状态时接上，
          // 免得重启后队列要等人先发一句话才动起来。
          const bootResumeRef = React.useRef(false)

          draftRef.current = draft
          phaseRef.current = phase
          openRef.current = open

          runningRef.current = running
          queueRef.current = queue
          setDraftRef.current = typeof inputActions?.setDraft === 'function' ? inputActions.setDraft : null

          const refreshQueue = React.useCallback(() => {
            try {
              host.queueState().then(state => {
                if (Array.isArray(state?.items)) setQueue(state.items)
                if (typeof state?.autoDrain === 'boolean') setAutoDrain(state.autoDrain)
                // 设置页按了「继续执行队列」：记下这次握手，空档时由 drain 接手
                if (Number(state?.drainRequest) > handledRequestRef.current) {
                  handledRequestRef.current = Number(state.drainRequest)
                  manualRef.current = true
                  if (runningRef.current !== true) {
                    manualRef.current = false
                    void drainRef.current?.({ manual: true })
                  }
                }
                if (bootResumeRef.current === false) {
                  bootResumeRef.current = true
                  if (state?.autoResume === true && runningRef.current !== true && Array.isArray(state.items) && state.items.length > 0) {
                    void drainRef.current?.({ manual: false, force: true })
                  }
                }
              }).catch(() => {})
            } catch { /* 数据面不可用时静默 */ }
          }, [host])

          React.useEffect(() => {
            refreshQueue()
            const timer = setInterval(refreshQueue, 3000)
            return () => clearInterval(timer)
          }, [refreshQueue])

          /**
           * 把 DSH 原生队列镜像一份到磁盘队列。
           *
           * 原生队列（运行中按 Enter 排队的那几条）只在内存/会话里，DSH 被杀就丢；
           * 这里在每条出现时落一份备份，真正看到它从原生队列消失（= 已执行）才删。
           */
          React.useEffect(() => {
            nativeRowsRef.current = nativeRows
            const seen = seenNativeRef.current
            const present = new Set(nativeRows.map(row => row.id))

            for (const row of nativeRows) {
              if (seen.has(row.id)) continue
              seen.add(row.id)
              try {
                host.pendingQueue.mirror({ nativeId: row.id, text: row.text })
                  .then(next => {
                    if (!Array.isArray(next)) return
                    const saved = next.find(item => item.nativeId === row.id)
                    if (saved?.id) ownedBackupsRef.current.add(saved.id)
                    setQueue(next)
                  })
                  .catch(() => { /* 备份失败不影响正常发送 */ })
              } catch { /* 同上 */ }
            }

            for (const id of [...seen]) {
              if (present.has(id)) continue
              seen.delete(id)
              try {
                host.pendingQueue.forgetNative({ nativeId: id })
                  .then(next => { if (Array.isArray(next)) setQueue(next) })
                  .catch(() => {})
              } catch { /* 同上 */ }
            }
          }, [nativeRows.map(row => `${row.id}:${row.text.length}`).join('|')]) // eslint-disable-line react-hooks/exhaustive-deps


          const closeQueue = React.useCallback(() => {
            setOpen(false)
            openRef.current = false
          }, [])

          // 点徽标打开队列浮层：锚点取输入框的位置，浮层贴在输入框正上方。
          const openQueue = React.useCallback(event => {
            if (typeof event?.preventDefault === 'function') event.preventDefault()
            let rect = null
            try {
              rect = event?.target?.getBoundingClientRect?.() ?? null
            } catch { rect = null }
            if (rect === null || typeof rect.left !== 'number') setAnchor(null)
            else setAnchor({ left: rect.left, top: rect.top, width: rect.width })
            setOpen(true)
            openRef.current = true
          }, [])

          // 点到浮层与输入框以外就收起
          React.useEffect(() => {
            if (!open || typeof document === 'undefined') return undefined
            const onDown = event => {
              const target = event.target
              if (target?.closest?.('.fml-hist')) return
              if (target?.closest?.('[contenteditable="true"]')) return
              closeQueue()
            }
            document.addEventListener('mousedown', onDown, true)
            return () => document.removeEventListener('mousedown', onDown, true)
          }, [open, closeQueue])

          /**
           * 从队列里取一条发出去。
           *
           * 只在输入框为空时动手：用户正在打字时把队列塞进去会把他的话顶掉。
           * 说话权优先给用户，队列等下一个空档（下一轮结束时会再试一次）。
           */
          const drain = React.useCallback(async ({ manual = false, force = false } = {}) => {
            if (drainingRef.current) return
            if (typeof window !== 'undefined' && typeof window.fetch !== 'function') return
            if (draftRef.current.trim() !== '') {
              if (manual) {
                setNote('输入框里还有内容，先把它发出去或清空，队列再接着发。')
                setTimeout(() => setNote(''), 3200)
              }
              return
            }
            drainingRef.current = true
            try {
              const state = await host.queueState?.()
              if (force !== true && manual === false && state?.autoDrain === false) return
              let list = Array.isArray(state?.items) ? state.items : await host.pendingQueue.list()
              // 本次运行期镜像出来的备份还归 DSH 原生队列管：它自己会发，
              // 我们只在「进程重启后原生队列已空」时才需要接手这些备份。
              list = (Array.isArray(list) ? list : []).filter(item => !(item?.backup === true && ownedBackupsRef.current.has(item.id)))
              // 同一条内容还排在 DSH 原生队列里：交给它发，别重复发一遍
              for (let guard = 0; guard < 8; guard += 1) {
                if (!Array.isArray(list) || list.length === 0) return
                const nativeTexts = new Set(nativeRowsRef.current.map(row => row.text.trim()))
                const twin = list.find(item => nativeTexts.has(String(item.text ?? '').trim()))
                if (twin === undefined) break
                list = await host.pendingQueue.remove({ id: twin.id })
                setQueue(Array.isArray(list) ? list : [])
                setNote('队列里有一条和 DSH 原生队列重复，已交给原生队列去发，不重复发送。')
                setTimeout(() => setNote(''), 3200)
              }
              if (!Array.isArray(list) || list.length === 0) return
              // 按 id 取队首那条「真正待发」的：盲取会把镜像备份也取出来，等于重复发送
              const head = list[0]
              const popped = await host.pendingQueue.pop({ id: head.id })
              if (popped === null || popped === undefined || typeof popped.text !== 'string') return
              setQueue(previous => previous.filter(item => item.id !== popped.id))
              setDraftRef.current?.(popped.text)
              // setDraft 之后要等编辑器把内容渲染出来再提交，否则会提交空草稿
              await new Promise(resolve => setTimeout(resolve, 60))
              if (typeof inputActions?.submit === 'function') inputActions.submit()
              else {
                // 发不出去就别把这条吞掉：放回队首，等下次空档
                await host.pendingQueue.restore?.({ id: popped.id, text: popped.text, createdAt: popped.createdAt })
                setNote('宿主没有暴露提交接口，这条已放回队列。')
              }
            } catch (caught) {
              setNote(`队列续发失败：${String(caught?.message ?? caught)}`)
              setTimeout(() => setNote(''), 4000)
              try { await host.queueState?.() } catch { /* 数据面不可用时静默 */ }
            } finally {
              drainingRef.current = false
            }
          }, [host, inputActions])
          drainRef.current = drain

          // 一轮结束（running true → false）且队列非空：自动接着发下一条
          React.useEffect(() => {
            const before = runningRef.current
            runningRef.current = running
            if (before !== true || running !== false) return
            if (blocked) return
            if (queueRef.current.length === 0) return
            const manual = manualRef.current === true
            manualRef.current = false
            void drain({ manual })
          }, [running, blocked, drain])

          // 队列拖动排序：按 id 重排整张队列表（原生备份条目也在表里，位置随它走）。
          // 先本地乐观重排，再让宿主落盘；宿主返回的顺序才是最终真相。
          const moveQueueItem = React.useCallback((fromId, toId) => {
            const list = Array.isArray(queueRef.current) ? queueRef.current.slice() : []
            const from = list.findIndex(item => item?.id === fromId)
            if (from < 0 || fromId === toId) return
            const [moved] = list.splice(from, 1)
            const to = toId === '' || toId === undefined ? -1 : list.findIndex(item => item?.id === toId)
            if (to < 0) list.push(moved)
            else list.splice(to, 0, moved)
            setQueue(list)
            const ids = list.map(item => item?.id).filter(id => typeof id === 'string' && id !== '')
            try {
              host.pendingQueue.reorder({ ids })
                .then(next => { if (Array.isArray(next)) setQueue(next) })
                .catch(caught => {
                  setNote(`排序失败：${String(caught?.message ?? caught)}`)
                  setTimeout(() => setNote(''), 3200)
                  refreshQueue()
                })
            } catch { refreshQueue() }
          }, [host, refreshQueue])

          const sendOne = React.useCallback(async id => {
            if (draftRef.current.trim() !== '') {
              setNote('输入框里有字，先清空或存进队列再发这条。')
              setTimeout(() => setNote(''), 3200)
              return
            }
            if (drainingRef.current) return
            const target = (Array.isArray(queueRef.current) ? queueRef.current : []).find(item => item?.id === id)
            if (target === undefined) return
            drainingRef.current = true
            try {
              const popped = await host.pendingQueue.pop({ id })
              if (popped === null || popped === undefined) return
              setQueue(previous => previous.filter(item => item?.id !== popped.id))
              setDraftRef.current?.(String(popped.text ?? ''))
              await new Promise(resolve => setTimeout(resolve, 60))
              inputActions?.submit?.()
              setNote('已发出这一条。')
              setTimeout(() => setNote(''), 2400)
            } catch (caught) {
              setNote(`发送失败：${String(caught?.message ?? caught)}`)
              setTimeout(() => setNote(''), 3600)
              try {
                await host.pendingQueue.restore({ id: target.id, text: target.text, createdAt: target.createdAt })
              } catch { /* 放不回去只能靠下一次刷新 */ }
              refreshQueue()
            } finally { drainingRef.current = false }
          }, [host, inputActions, refreshQueue])

          const removeOne = React.useCallback(id => {
            try {
              host.pendingQueue.remove({ id })
                .then(next => { if (Array.isArray(next)) setQueue(next) })
                .catch(() => { /* 下次轮询会对齐 */ })
            } catch { /* 数据面不可用 */ }
          }, [host])

          // 只数「真正还没发出去」的：本次运行期镜像的备份归 DSH 原生队列管，不该算进待发数
          const sendable = queue.filter(item => !(item?.backup === true && ownedBackupsRef.current.has(item.id)))
          // 浮层贴在输入框正上方：anchor 记的是输入框在视口里的位置，
          // 用「视口高度 - 输入框上沿」换算成 fixed 的 bottom，才不会跑到屏幕外。
          const style = anchor === null
            ? undefined
            : {
                left: `${Math.round(anchor.left)}px`,
                width: `${Math.round(Math.max(300, Math.min(620, anchor.width)))}px`,
                bottom: `${Math.round(Math.max(8, (typeof window === 'undefined' ? 0 : window.innerHeight) - anchor.top + 8))}px`,
              }

          return el('span', { className: 'fml-assist' },
            sendable.length > 0
              ? el('button', {
                className: 'fml-icon-btn fml-queue-btn', type: 'button',
                title: `待发送队列 ${sendable.length} 条：本轮结束后自动接着发；点这里摊开队列（可拖排序、单条发 / 删）\n${sendable.slice(0, 5).map((item, i) => `${i + 1}. ${previewOf(item.text)}`).join('\n')}${queue.length > sendable.length ? `\n（另有 ${queue.length - sendable.length} 条是 DSH 原生排队的备份，由 DSH 自己发）` : ''}`,
                onClick: event => { if (openRef.current) closeQueue(); else openQueue(event) },
              },
              el('span', { className: 'fml-icon-glyph' }, '⇥'),
              el('span', { className: 'fml-badge-num' }, String(sendable.length)))
              : null,
            // 草稿非空：「存为待发」——把这段话放进持久队列，先把输入框让出来
            draft.trim() !== ''
              ? el('button', {
                className: 'fml-icon-btn', type: 'button',
                title: '把当前输入存进待发送队列（落盘，DSH 意外关闭也不会丢）',
                onClick: () => {
                  const text = draftRef.current
                  if (text.trim() === '') return
                  try {
                    host.pendingQueue.add({ text })
                      .then(next => {
                        if (Array.isArray(next)) setQueue(next)
                        setDraftRef.current?.('')
                        setNote('已存进待发送队列。')
                        setTimeout(() => setNote(''), 2600)
                      })
                      .catch(caught => {
                        setNote(`存队列失败：${String(caught?.message ?? caught)}`)
                        setTimeout(() => setNote(''), 4000)
                      })
                  } catch { /* 数据面不可用 */ }
                },
              }, el('span', { className: 'fml-icon-glyph' }, '⤓'))
              : null,
            // 空输入框空闲时：「继续」——一句话把断掉的活接上，这一轮跑完队列自动接手
            draft.trim() === '' && !running
              ? el('button', {
                className: 'fml-icon-btn fml-continue-btn', type: 'button',
                title: sendable.length > 0
                  ? `发一句「继续」；这一轮跑完就按队列接着发（队列 ${sendable.length} 条）`
                  : '发一句「继续」',
                onClick: () => {
                  try {
                    setDraftRef.current?.('继续')
                    setTimeout(() => { try { inputActions?.submit?.() } catch {} }, 60)
                  } catch { /* 编辑器未就绪 */ }
                },
              }, el('span', { className: 'fml-icon-glyph' }, '⏵'))
              : null,
            open
              ? el('div', { className: 'fml-hist', style },
                el('div', { className: 'fml-hist-head' },
                  el('span', null, `待发送 ${sendable.length} 条 · 按住拖动排序`),
                  el('span', { className: 'fml-hist-hint' }, '⏵ 立刻发 · × 删除')),
                el('div', {
                  className: 'fml-queue-list',
                  onDragOver: event => { event.preventDefault() },
                  onDrop: () => { setDragId(''); setDragOverId('') },
                },
                sendable.map((item, i) => el('div', {
                  key: item.id ?? i,
                  className: `fml-queue-row${dragId === item.id ? ' fml-dragging' : ''}${dragOverId === item.id ? ' fml-drop-target' : ''}`,
                  draggable: true,
                  onDragStart: () => setDragId(item.id),
                  onDragEnd: () => { setDragId(''); setDragOverId('') },
                  onDragOver: event => {
                    event.preventDefault()
                    if (dragOverId !== item.id) setDragOverId(item.id)
                  },
                  onDrop: event => {
                    event.preventDefault()
                    event.stopPropagation()
                    if (dragId !== '' && dragId !== item.id) moveQueueItem(dragId, item.id)
                    setDragId('')
                    setDragOverId('')
                  },
                },
                el('span', { className: 'fml-drag-handle' }, '⋮⋮'),
                el('span', { className: 'fml-index' }, String(i + 1)),
                el('span', { className: 'fml-hist-text', title: String(item.text ?? '') }, previewOf(item.text)),
                item.backup === true ? el('span', { className: 'fml-hist-uses' }, '原生') : null,
                el('button', {
                  className: 'fml-icon-btn', type: 'button', title: '立刻发这一条',
                  onMouseDown: event => { event.preventDefault(); void sendOne(item.id) },
                }, el('span', { className: 'fml-icon-glyph' }, '⏵')),
                el('button', {
                  className: 'fml-icon-btn', type: 'button', title: '从队列删除',
                  onMouseDown: event => { event.preventDefault(); removeOne(item.id) },
                }, el('span', { className: 'fml-icon-glyph' }, '×'))))),
                el('div', { className: 'fml-hist-head' },
                  el('button', {
                    className: 'fml-btn', 'data-primary': 'true',
                    onClick: () => { void drain({ manual: true }); closeQueue() },
                  }, '发下一条'),
                  el('button', { className: 'fml-btn', onClick: () => { closeQueue() } }, '收起')))
              : null,
            note === '' ? null : el('div', { className: 'fml-assist-note' }, note))
        }

        /* ── 设置侧栏「对话队列」页 ─────────────────────────────────────────── */

        function QueuePage({ host }) {
          const [status, setStatus] = React.useState(null)
          const [items, setItems] = React.useState([])

          const [error, setError] = React.useState('')
          const [busy, setBusy] = React.useState('')
          const [note, setNote] = React.useState('')
          const [dragId, setDragId] = React.useState('')
          const [overId, setOverId] = React.useState('')
          const [newText, setNewText] = React.useState('')

          const load = React.useCallback(async () => {
            try {
              setError('')
              const [nextStatus, nextItems] = await Promise.all([
                host.status(), host.pendingQueue.list(),
              ])
              if (nextStatus !== null && typeof nextStatus === 'object') setStatus(nextStatus)
              if (Array.isArray(nextItems)) setItems(nextItems)
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            }
          }, [host])

          React.useEffect(() => { void load() }, [load])

          const flash = text => { setNote(text); setTimeout(() => setNote(''), 2800) }

          const reorder = (fromId, toId) => {
            const list = items.slice()
            const from = list.findIndex(item => item?.id === fromId)
            if (from < 0 || fromId === toId) return
            const [moved] = list.splice(from, 1)
            const to = toId === '' ? -1 : list.findIndex(item => item?.id === toId)
            if (to < 0) list.push(moved)
            else list.splice(to, 0, moved)
            setItems(list)
            const ids = list.map(item => item.id).filter(id => typeof id === 'string' && id !== '')
            host.pendingQueue.reorder({ ids }).then(next => {
              if (Array.isArray(next)) setItems(next)
            }).catch(caught => { setError(String(caught?.message ?? caught)); void load() })
          }

          const toggle = (method, field) => next => {
            setBusy(field)
            host.pendingQueue[method](next).then(result => {
              if (typeof result?.[field] === 'boolean') setStatus(previous => ({ ...previous, [field]: result[field] }))
              if (Array.isArray(result?.items)) setItems(result.items)
            }).catch(caught => {
              setError(String(caught?.message ?? caught))
            }).finally(() => setBusy(''))
          }

          return el('div', { className: 'fml-root' },
            el('div', { className: 'fml-pagebar' },
              el('div', { className: 'fml-pagebar-title' }, '对话队列'),
              el('div', { className: 'fml-pagebar-actions' },
                status === null ? null : el('span', { className: 'fml-note' },
                  `${status.counts?.queued ?? items.length} / ${status.counts?.max ?? 32} 条`),
                el('button', { className: 'fml-btn', onClick: () => { void load() }, disabled: busy !== '' }, '刷新'))),
            error === '' ? null : el('div', { className: 'fml-err' }, `数据面异常：${error}`),

            el(Card, { title: '待发送队列' },
              el('div', { className: 'fml-note' },
                '拖动左边的 ⋮⋮ 调整顺序；队首就是「本轮结束后自动接着发」的下一条。双击可改名？不，点「改」就地编辑。'),
              el('div', { className: 'fml-list', style: { marginTop: 8 } },
                items.length === 0
                  ? el('div', { className: 'fml-empty' }, '队列是空的。在输入框写下需求后按 ⤓ 存为待发，就能在这里排序。')
                  : items.map((item, index) => el('div', {
                    key: item.id ?? index,
                    className: `fml-item${dragId === item.id ? ' fml-dragging' : ''}${overId === item.id ? ' fml-drop-target' : ''}`,
                    draggable: true,
                    onDragStart: () => setDragId(item.id),
                    onDragEnd: () => { setDragId(''); setOverId('') },
                    onDragOver: event => {
                      event.preventDefault()
                      if (overId !== item.id) setOverId(item.id)
                    },
                    onDrop: event => {
                      event.preventDefault()
                      if (dragId !== '' && dragId !== item.id) reorder(dragId, item.id)
                      setDragId('')
                      setOverId('')
                    },
                  },
                  el('span', { className: 'fml-drag-handle', title: '按住拖动' }, '⋮⋮'),
                  el('span', { className: 'fml-index' }, String(index + 1)),
                  el('div', { className: 'fml-grow' },
                    el('span', { style: { overflowWrap: 'anywhere' } }, String(item.text ?? '')),
                    el('span', { className: 'fml-note' },
                      [
                        item.createdAt ? fmtClock(Number(item.createdAt)) : '',
                        item.backup === true ? 'DSH 原生排队备份' : '等待发送',
                      ].filter(Boolean).join(' · '))),
                  el('button', {
                    className: 'fml-btn', 'data-small': 'true',
                    onClick: () => {
                      host.pendingQueue.remove({ id: item.id }).then(next => {
                        if (Array.isArray(next)) setItems(next)
                      }).catch(caught => setError(String(caught?.message ?? caught)))
                    },
                  }, '删除')))),
              el('div', { className: 'fml-row', style: { marginTop: 10 } },
                el('button', {
                  className: 'fml-btn', 'data-primary': 'true', disabled: items.length === 0 || busy !== '',
                  onClick: () => {
                    setBusy('drain')
                    host.pendingQueue.requestDrain().then(result => {
                      setStatus(previous => ({ ...previous, drainRequest: Number(result?.drainRequest) || 0 }))
                      flash('已请求续发：输入区会注入队首并发送（输入框有内容时先让位）。')
                    }).catch(caught => setError(String(caught?.message ?? caught)))
                      .finally(() => setBusy(''))
                  },
                }, '继续执行当前计划工作'),
                el('button', {
                  className: 'fml-btn', disabled: items.length === 0 || busy !== '',
                  onClick: () => {
                    setBusy('clear')
                    host.pendingQueue.clear().then(() => { setItems([]); flash('队列已清空。') })
                      .catch(caught => setError(String(caught?.message ?? caught)))
                      .finally(() => setBusy(''))
                  },
                }, '清空队列'),
                items.length === 0 ? null : el('span', { className: 'fml-note' }, note === '' ? '队列落盘在 data/pending-queue.json，DSH 意外关闭也不会丢。' : note))),

            el(Card, { title: '续发开关' },
              el(Switch, {
                checked: status?.autoDrain === true, disabled: busy !== '',
                label: '本轮结束后自动接着发队列',
                hint: '一轮回答结束、输入框空着的时候，自动把队首注入并发送；你正在打字时会让位。',
                onChange: toggle('autoDrain', 'autoDrain'),
              }),
              el(Switch, {
                checked: status?.autoResume === true, disabled: busy !== '',
                label: '意外重启后自动续队列',
                hint: 'DSH 被杀或电脑重启后，下次启动自动从磁盘接上队列。',
                onChange: toggle('autoResume', 'autoResume'),
              })),

            el(Card, { title: '手动加一条' },
              el('textarea', {
                className: 'fml-textarea', style: { minHeight: 72 }, value: newText,
                placeholder: '写一段下轮再发的话，存进队列后可以在上面拖动排序',
                onChange: event => setNewText(event.target.value),
              }),
              el('div', { className: 'fml-row' },
                el('button', {
                  className: 'fml-btn', 'data-primary': 'true', disabled: newText.trim() === '' || busy !== '',
                  onClick: () => {
                    setBusy('add')
                    host.pendingQueue.add({ text: newText }).then(next => {
                      if (Array.isArray(next)) setItems(next)
                      setNewText('')
                      flash('已加入队列尾部。')
                    }).catch(caught => setError(String(caught?.message ?? caught)))
                      .finally(() => setBusy(''))
                  },
                }, '加入队尾'))))
        }

        /* ── 模块入口 ──────────────────────────────────────────────────────── */

        exports.name = 'session-queue-client'
        exports.inject = ['slots']

        exports.__internals = { QueuePage, ComposerAssist }

        exports.apply = function apply(ctx) {
          // 数据面走宿主 webServer 的同源 JSON 路由；DSH GUI 用 <base href="./">，
          // 所以路径不能以 / 开头（会逃出前缀，永远到不了宿主路由）。
          const DATA_ENDPOINT = 'api/session-queue'

          const callData = async (method, args = {}, signal) => {
            const response = await fetch(DATA_ENDPOINT, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ method, args }),
              signal,
            })
            if (!response.ok) throw new Error(`数据面 HTTP ${response.status}`)
            const envelope = await response.json()
            if (envelope?.ok !== true) throw new Error(String(envelope?.error?.message ?? '数据面返回失败'))
            return envelope.value
          }

          const host = {
            status: () => callData('status'),
            queueState: () => callData('pendingQueue.state'),
            setAutoDrain: enabled => callData('pendingQueue.autoDrain', { enabled }),
            autoResumeQueue: enabled => callData('pendingQueue.autoResume', { enabled }),
            pendingQueue: {
              list: () => callData('pendingQueue.list'),
              add: item => callData('pendingQueue.add', item),
              edit: item => callData('pendingQueue.edit', item),
              pop: (input = {}) => callData('pendingQueue.pop', input),
              restore: item => callData('pendingQueue.restore', item),
              remove: item => callData('pendingQueue.remove', item),
              autoDrain: enabled => callData('pendingQueue.autoDrain', { enabled }),
              autoResume: enabled => callData('pendingQueue.autoResume', { enabled }),
              move: input => callData('pendingQueue.move', input),
              reorder: input => callData('pendingQueue.reorder', input),
              clear: () => callData('pendingQueue.clear'),
              interrupt: () => callData('pendingQueue.interrupt'),
              requestDrain: () => callData('pendingQueue.requestDrain'),
              mirror: item => callData('pendingQueue.mirror', item),
              forgetNative: item => callData('pendingQueue.forgetNative', item),
            },
          }

          // 样式只注入一次；同一份 CSS 在客户端 HMR 重载后会重跑 apply。
          const injectStyles = () => {
            if (typeof document === 'undefined') return
            const id = 'dsh-session-queue-styles'
            if (document.getElementById(id) !== null) return
            const style = document.createElement('style')
            style.id = id
            style.textContent = STYLES
            document.head.appendChild(style)
          }
          try {
            if (typeof ctx.effect === 'function') ctx.effect(injectStyles, 'session-queue styles')
            else injectStyles()
          } catch { injectStyles() }

          // 输入区右侧：队列徽标 + 可拖动排序的队列浮层（↑ 调历史已拆到 dsh-prompt-history）。
          ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
            name: 'conversation.input.right',
            id: 'session-queue-assist',
            order: 62,
            label: '对话队列',
          }, (...args) => {
            const props = args[0] !== null && typeof args[0] === 'object' ? args[0] : undefined
            const sessionId = props?.sessionId ?? (typeof args[0] === 'string' ? args[0] : undefined)
            return el(ComposerAssist, {
              host,
              sessionId,
              inputActions: props?.inputActions,
              useInput: props?.useInput,
              useSessionStatus: props?.useSessionStatus,
              useProjection: props?.useProjection,
            })
          }))

          // 设置侧栏的一等公民入口
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'session-queue',
            order: 42,
            label: '对话队列',
          }, () => el(QueuePage, { host })))
        }
      },
    },
  }

  const cache = Object.create(null)
  function load(id) {
    if (cache[id]) return cache[id].exports
    const entry = modules[id]
    if (!entry) throw new Error('Unknown session-queue browser module: ' + id)
    const module = { exports: {} }
    cache[id] = module
    entry.run(module, module.exports, request => Object.hasOwn(entry.imports, request) ? load(entry.imports[request]) : require(request))
    return module.exports
  }
  return load('client/index.js')
} })
