/**
 * dsh-prompt-history — 已发送提示词回顾的独立插件（客户端半身）。
 *
 * v0.2.0 起：历史改为**右侧栏独立栏目**（侧边 tab），不再用输入框上方的悬浮窗；
 * 记录**按对话（session）隔离**，各自一条流水；列表可上下滚动翻看。
 *
 * 输入区只留一枚 ↺ 按钮与 ↑/↓ 快捷键：按 ↑ 会把最近一句填进草稿，并把侧栏那一栏
 * 打开并高亮，读者在侧栏里看到完整列表（含滚动），而不是被一个浮层挡住正文。
 *
 * 数据面：宿主同源路由 POST api/prompt-history（loopback + POST-only），
 * 记录落盘在 <data>/prompt-history.json，按 sessionId 分桶。
 *
 * 封装格式照抄 DSH client bundle 约定（window.__ModuleLoader__.load + 模块表），
 * React 由宿主提供。
 */
window.__ModuleLoader__.load({ id: 'dsh-prompt-history', factory: (require) => {
  const modules = {
    'client/index.js': {
      imports: {},
      run(module, exports, require) {
        'use strict'
        const React = require('react')
        const el = React.createElement

        /** 侧栏页类型：kind 与注册 id（keyed seat 的 key 就是它）。 */
        const TAB_KIND = 'prompt-history'
        const TAB_ID = 'local.dsh-prompt-history'

        const STYLES = [
  '.ph-root{display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;color:var(--dsw-alias-label-primary);gap:8px;padding:10px}',
  '.ph-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;flex:none}',
  '.ph-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.4px}',
  '.ph-sub{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
  '.ph-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}',
  '.ph-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:4px;padding-right:2px}',
  '.ph-item{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);cursor:pointer;min-width:0}',
  '.ph-item:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.12))}',
  '.ph-item[data-active="true"]{border-color:var(--dsw-alias-brand-primary);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}',
  '.ph-item[data-other="true"]{cursor:default;opacity:.85}',
  '.ph-idx{flex:none;width:20px;text-align:right;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
  '.ph-text{flex:1 1 auto;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;font-size:12px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}',
  '.ph-uses{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
  '.ph-empty{flex:1 1 auto;display:flex;align-items:center;justify-content:center;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:18px}',
  '.ph-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:7px;padding:2px 9px;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}',
  '.ph-btn:hover{border-color:var(--dsw-alias-brand-primary)}',
  '.ph-btn:disabled{opacity:.45;cursor:default}',
  '.ph-sel{font-size:11px;max-width:190px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:2px 4px}',
  '.ph-note{font-size:11px;color:var(--dsw-alias-label-secondary)}',
  '.ph-err{font-size:11px;color:var(--dsw-alias-state-error-primary)}',
  '.ph-assist{display:inline-flex;align-items:center;gap:4px}',
  '.ph-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:14px;line-height:1}',
  '.ph-icon:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary)}',
].join('\n')

        /** 输出草稿/选中态的小总线：输入区改了选中，侧栏要立刻高亮同一条。 */
        const bus = (() => {
          const listeners = new Set()
          let state = { sessionId: '', index: -1, openAt: 0 }
          return {
            get: () => state,
            publish(patch) {
              state = { ...state, ...patch, openAt: Date.now() }
              for (const listener of listeners) { try { listener(state) } catch {} }
            },
            subscribe(listener) {
              listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          }
        })()

        /**
         * 侧栏点一条 → 填进输入框。侧栏 tab 拿不到 inputActions（那是输入区的 props），
         * 所以这里过一条小频道，由输入区的 ComposerAssist 代为写入草稿。
         */
        const draftChannel = (() => {
          const listeners = new Set()
          return {
            ask(sessionId, text) {
              for (const listener of listeners) { try { listener(sessionId, text) } catch {} }
            },
            on(listener) {
              listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          }
        })()

        const previewOf = text => String(text ?? '').replace(/\s+/g, ' ').trim()

        /* ── 右侧栏「历史提示词」页 ─────────────────────────────────────── */

        function HistoryTab(props) {
          const ownSession = typeof props?.sessionId === 'string' ? props.sessionId : ''
          const inputActions = props?.inputActions
          const [sessionId, setSessionId] = React.useState(ownSession)
          const [items, setItems] = React.useState([])
          const [legacy, setLegacy] = React.useState([])
          const [sessions, setSessions] = React.useState([])
          const [error, setError] = React.useState('')
          const [busy, setBusy] = React.useState('')
          const [active, setActive] = React.useState(-1)
          const listRef = React.useRef(null)
          const sessionIdRef = React.useRef(sessionId)
          sessionIdRef.current = sessionId
          const ownRef = React.useRef(ownSession)
          ownRef.current = ownSession

          // 换会话时回到「本对话」，别把上一个会话的选择带过来
          React.useEffect(() => {
            if (ownSession !== '') setSessionId(ownSession)
          }, [ownSession])

          const load = React.useCallback(async (target) => {
            try {
              setError('')
              const next = await props.host.history.list({ sessionId: target })
              const list = Array.isArray(next?.items) ? next.items : []
              setItems(list)
              setLegacy(Array.isArray(next?.legacy) ? next.legacy : [])
              setSessions(Array.isArray(next?.sessions) ? next.sessions : [])
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            }
          }, [props.host])

          React.useEffect(() => { void load(sessionId) }, [load, sessionId])

          // 宿主那边每提交一句就落盘：这里慢慢对齐，不用手动刷新
          React.useEffect(() => {
            let alive = true
            const timer = setInterval(() => { if (alive) void load(sessionIdRef.current) }, 8000)
            return () => { alive = false; clearInterval(timer) }
          }, [load])

          React.useEffect(() => bus.subscribe(state => {
            if (state.sessionId !== '' && state.sessionId !== sessionIdRef.current) return
            setActive(state.index)
          }), [])

          // 高亮滚动到可见：键盘 ↑/↓ 翻到下面几屏时，列表要跟着走
          React.useEffect(() => {
            if (active < 0) return
            const host = listRef.current
            if (host === null || host === undefined) return
            const node = host.querySelector('[data-index="' + String(active) + '"]')
            if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
          }, [active, items])

          const isOwnSession = ownSession === '' || sessionId === ownSession

          const pick = (item, index) => {
            if (!isOwnSession) return
            setActive(index)
            bus.publish({ sessionId, index })
            const text = String(item?.text ?? '')
            draftChannel.ask(sessionId, text)
            try { inputActions?.setDraft?.(text) } catch {}
          }

          const backfill = async () => {
            setBusy('backfill')
            try {
              const result = await props.host.history.backfill({ sessionId })
              await load(sessionId)
              if (typeof result?.added === 'number' && result.added === 0) setError(result?.note ?? '')
              else setError('')
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally { setBusy('') }
          }

          const clear = async () => {
            setBusy('clear')
            try {
              await props.host.history.clear({ sessionId })
              setItems([])
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally { setBusy('') }
          }

          const adopt = async () => {
            setBusy('adopt')
            try {
              await props.host.history.adopt({ sessionId: ownRef.current })
              await load(sessionIdRef.current)
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            } finally { setBusy('') }
          }

          const remove = async item => {
            try {
              await props.host.history.remove({ sessionId, id: item.id })
              await load(sessionId)
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            }
          }

          const options = React.useMemo(() => {
            const seen = new Set()
            const list = []
            if (ownSession !== '') {
              const own = sessions.find(item => item.sessionId === ownSession)
              list.push({ sessionId: ownSession, title: own?.title || '', count: own?.count ?? items.length, own: true })
              seen.add(ownSession)
            }
            for (const item of sessions) {
              if (seen.has(item.sessionId)) continue
              seen.add(item.sessionId)
              list.push({ sessionId: item.sessionId, title: item.title || '', count: item.count, own: false })
            }
            return list
          }, [sessions, ownSession, items.length])

          return el('div', { className: 'ph-root' },
            el('div', { className: 'ph-head' },
              el('span', { className: 'ph-title' }, isOwnSession ? '本对话的提示词' : '其他对话（只读）'),
              el('span', { className: 'ph-sub' }, sessionId === '' ? '未知会话' : sessionId)),
            el('div', { className: 'ph-row' },
              el('select', {
                className: 'ph-sel',
                value: sessionId,
                onChange: event => { setActive(-1); setSessionId(event.target.value) },
              }, options.map(entry => el('option', { key: entry.sessionId, value: entry.sessionId },
                (entry.own ? '本对话 · ' : '') + (entry.title !== '' ? entry.title : entry.sessionId.slice(0, 8)) + ' (' + String(entry.count ?? 0) + ')'))),
              el('button', { className: 'ph-btn', onClick: () => { setActive(-1); void load(sessionId) }, disabled: busy !== '' }, '刷新'),
              el('button', { className: 'ph-btn', onClick: () => { void backfill() }, disabled: busy !== '' || !isOwnSession }, '从会话日志回填'),
              el('button', { className: 'ph-btn', onClick: () => { void clear() }, disabled: busy !== '' || items.length === 0 || !isOwnSession }, '清空')),
            error === '' ? null : el('div', { className: 'ph-err' }, error),
            isOwnSession ? null : el('div', { className: 'ph-note' }, '这是别的对话的记录：只读。点上面的下拉回到本对话即可继续取用。'),
            items.length === 0
              ? el('div', { className: 'ph-empty' }, isOwnSession
                ? '这个对话还没有记录。发一句就有；也可以点「从会话日志回填」把之前说过的捞回来。'
                : '这个对话还没有记录。')
              : el('div', { className: 'ph-list', ref: listRef },
                items.map((item, index) => el('div', {
                  key: item.id ?? index,
                  className: 'ph-item',
                  'data-index': index,
                  'data-active': index === active ? 'true' : 'false',
                  'data-other': isOwnSession ? 'false' : 'true',
                  title: '点一下填进输入框',
                  onClick: () => pick(item, index),
                  onDoubleClick: () => { void remove(item) },
                },
                el('span', { className: 'ph-idx' }, String(index + 1)),
                el('span', { className: 'ph-text' }, previewOf(item.text)),
                Number(item.uses) > 1 ? el('span', { className: 'ph-uses' }, '×' + String(item.uses)) : null))),
            legacy.length > 0
              ? el('div', { className: 'ph-row' },
                el('span', { className: 'ph-note' }, '升级前还有 ' + String(legacy.length) + ' 条全局记录'),
                el('button', { className: 'ph-btn', onClick: () => { void adopt() }, disabled: busy !== '' || !isOwnSession }, '并入本对话'))
              : null)
        }

        /* ── 输入区右侧：一枚 ↺ + ↑/↓（不再弹浮层） ─────────────────────── */

        function ComposerAssist({ host, inputActions, useInput, sessionId }) {
          const draft = typeof useInput === 'function' ? String(useInput(snapshot => snapshot?.draft ?? '') ?? '') : ''
          const phase = typeof useInput === 'function' ? String(useInput(snapshot => snapshot?.phase ?? 'plain') ?? 'plain') : 'plain'
          const [count, setCount] = React.useState(0)
          const [note, setNote] = React.useState('')

          const draftRef = React.useRef('')
          const phaseRef = React.useRef('plain')
          const itemsRef = React.useRef([])
          const indexRef = React.useRef(-1)
          const sessionRef = React.useRef('')
          const setDraftRef = React.useRef(null)

          draftRef.current = draft
          phaseRef.current = phase
          sessionRef.current = typeof sessionId === 'string' ? sessionId : ''
          setDraftRef.current = typeof inputActions?.setDraft === 'function' ? inputActions.setDraft : null

          const refresh = React.useCallback(async () => {
            try {
              const next = await host.history.list({ sessionId: sessionRef.current })
              const list = Array.isArray(next?.items) ? next.items : []
              itemsRef.current = list
              setCount(list.length)
              return list
            } catch {
              return itemsRef.current
            }
          }, [host])

          React.useEffect(() => {
            void refresh()
            const timer = setInterval(() => { void refresh() }, 12000)
            return () => clearInterval(timer)
          }, [refresh, sessionId])

          // 侧栏点一条 → 由这里写回草稿（侧栏 tab 没有 inputActions）
          React.useEffect(() => draftChannel.on((fromSession, text) => {
            if (fromSession !== '' && sessionRef.current !== '' && fromSession !== sessionRef.current) return
            indexRef.current = -1
            try { setDraftRef.current?.(text) } catch {}
          }), [])

          const openPanel = () => {
            try { window.__dshPromptHistoryOpen?.() } catch {}
          }
          const hint = text => { setNote(text); setTimeout(() => setNote(''), 2600) }

          const apply = next => {
            const list = itemsRef.current
            if (!Array.isArray(list) || list.length === 0) return false
            const bounded = Math.max(0, Math.min(list.length - 1, next))
            indexRef.current = bounded
            bus.publish({ sessionId: sessionRef.current, index: bounded })
            openPanel()
            try { setDraftRef.current?.(String(list[bounded]?.text ?? '')) } catch {}
            return true
          }

          // 键盘：捕获阶段拦截方向键（Lexical 也在听），只改草稿与侧栏高亮，不再弹浮层
          React.useEffect(() => {
            if (typeof document === 'undefined') return undefined
            const onKeyDown = event => {
              if (event.altKey || event.ctrlKey || event.metaKey) return
              const key = event.key
              if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Escape') return
              const editable = event.target?.closest?.('[contenteditable="true"]')
              if (editable === null || editable === undefined) return
              if (phaseRef.current !== 'plain') return

              if (key === 'ArrowUp') {
                if (indexRef.current < 0 && draftRef.current.trim() !== '') return
                event.preventDefault(); event.stopPropagation()
                if (itemsRef.current.length === 0) {
                  void refresh().then(list => {
                    if (list.length === 0) hint('这个对话还没有历史提示词：发过一句之后就能按 ↑ 调出来。')
                    else apply(0)
                  })
                  return
                }
                apply(indexRef.current + 1)
                return
              }
              if (indexRef.current < 0) return
              event.preventDefault(); event.stopPropagation()
              if (key === 'ArrowDown') {
                if (indexRef.current > 0) { apply(indexRef.current - 1); return }
                indexRef.current = -1
                bus.publish({ sessionId: sessionRef.current, index: -1 })
                try { setDraftRef.current?.('') } catch {}
                return
              }
              indexRef.current = -1
              bus.publish({ sessionId: sessionRef.current, index: -1 })
              try { setDraftRef.current?.('') } catch {}
            }
            document.addEventListener('keydown', onKeyDown, true)
            return () => document.removeEventListener('keydown', onKeyDown, true)
          }, [apply, refresh])

          return el('span', { className: 'ph-assist' },
            el('button', {
              className: 'ph-icon', type: 'button',
              title: count > 0 ? '历史提示词 ' + String(count) + ' 条（按 ↑ 调出，侧栏显示）' : '历史提示词（还空着）',
              onClick: () => { void refresh().then(() => openPanel()) },
            }, '↺'),
            note === '' ? null : el('span', { className: 'ph-note' }, note))
        }

        /* ── 设置页：一页把状态与全部会话都看清 ─────────────────────────── */

        function HistoryPage({ host }) {
          const [status, setStatus] = React.useState(null)
          const [sessions, setSessions] = React.useState([])
          const [legacy, setLegacy] = React.useState(0)
          const [error, setError] = React.useState('')

          const load = React.useCallback(async () => {
            try {
              setError('')
              const [nextStatus, nextList] = await Promise.all([host.status(), host.history.sessions()])
              if (nextStatus !== null && typeof nextStatus === 'object') setStatus(nextStatus)
              if (Array.isArray(nextList?.sessions)) setSessions(nextList.sessions)
              setLegacy(Number(nextList?.legacy) || 0)
            } catch (caught) {
              setError(String(caught?.message ?? caught))
            }
          }, [host])

          React.useEffect(() => { void load() }, [load])
          const hook = status?.historyHook ?? null

          return el('div', { className: 'ph-root' },
            el('div', { className: 'ph-head' },
              el('span', { className: 'ph-title' }, '历史提示词'),
              el('span', { className: 'ph-sub' },
                (status?.counts?.sessions ?? sessions.length) + ' 个对话 · ' + (status?.counts?.history ?? 0) + ' 条 · 每对话上限 ' + (status?.counts?.max ?? 200)),
              el('button', { className: 'ph-btn', onClick: () => { void load() } }, '刷新')),
            error === '' ? null : el('div', { className: 'ph-err' }, error),
            el('div', { className: 'ph-note' },
              '记录按对话分开存：每个对话只看到自己说过的话。右侧栏的「历史提示词」栏目里可上下滚动翻看，点一条就填进输入框。'),
            el('div', { className: 'ph-note' },
              '记录发生在宿主：DSH 每提交一条 user/message 就落一次盘，换会话、重载插件、重启 DSH 都不会漏。'),
            hook === null
              ? el('div', { className: 'ph-note' }, '还没读到记录钩子状态。')
              : el('div', { className: 'ph-row' },
                el('span', { className: 'ph-btn', style: { cursor: 'default' } }, hook.installed === true ? '挂钩已装' : '挂钩未装'),
                el('span', { className: 'ph-note' }, '看到 ' + String(hook.events ?? 0) + ' 条会话事件 · 用户消息 ' + String(hook.candidates ?? 0) + ' 条 · 记下 ' + String(hook.recorded ?? 0) + ' 条')),
            el('div', { className: 'ph-row' }, el('span', { className: 'ph-title' }, '各对话记录数')),
            sessions.length === 0
              ? el('div', { className: 'ph-empty' }, '还没有任何对话的记录。')
              : el('div', { className: 'ph-list' }, sessions.map(entry => el('div', { key: entry.sessionId, className: 'ph-item', 'data-other': 'true' },
                el('span', { className: 'ph-text' }, (entry.title !== '' ? entry.title : '（未命名对话）') + ' — ' + entry.sessionId.slice(0, 8)),
                el('span', { className: 'ph-uses' }, String(entry.count) + ' 条')))),
            legacy > 0 ? el('div', { className: 'ph-note' }, '另有 ' + String(legacy) + ' 条升级前的全局记录，可在侧栏并入当前对话。') : null)
        }

        /* ── 模块入口 ──────────────────────────────────────────────────────── */

        exports.name = 'prompt-history-client'
        exports.inject = ['slots', 'sidebarRight', 'sidebarRightTabs']

        exports.__internals = { HistoryTab, HistoryPage, ComposerAssist, TAB_KIND, TAB_ID }

        exports.apply = function apply(ctx) {
          // 数据面走宿主 webServer 的同源 JSON 路由；DSH GUI 用 <base href="./">，
          // 所以路径不能以 / 开头（会逃出前缀，永远到不了宿主路由）。
          const DATA_ENDPOINT = 'api/prompt-history'

          const callData = async (method, args = {}, signal) => {
            const response = await fetch(DATA_ENDPOINT, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ method, args }),
              signal,
            })
            if (!response.ok) throw new Error('数据面 HTTP ' + String(response.status))
            const envelope = await response.json()
            if (envelope?.ok !== true) throw new Error(String(envelope?.error?.message ?? '数据面返回失败'))
            return envelope.value
          }

          const host = {
            status: () => callData('status'),
            history: {
              list: args => callData('history.list', args ?? {}),
              sessions: () => callData('history.sessions'),
              add: args => callData('history.add', args ?? {}),
              remove: args => callData('history.remove', args ?? {}),
              clear: args => callData('history.clear', args ?? {}),
              adopt: args => callData('history.adopt', args ?? {}),
              backfill: args => callData('history.backfill', args ?? {}),
            },
          }

          // 样式只注入一次；同一份 CSS 在客户端 HMR 重载后会重跑 apply。
          const injectStyles = () => {
            if (typeof document === 'undefined') return
            const id = 'dsh-prompt-history-styles'
            if (document.getElementById(id) !== null) return
            const style = document.createElement('style')
            style.id = id
            style.textContent = STYLES
            document.head.appendChild(style)
          }
          try {
            if (typeof ctx.effect === 'function') ctx.effect(injectStyles, 'prompt-history styles')
            else injectStyles()
          } catch { injectStyles() }

          /** 打开右侧栏的「历史提示词」栏目（输入区的 ↺ 与 ↑/↓ 都走这里）。 */
          const openPanel = () => {
            try { ctx.sidebarRight.openTab(TAB_KIND, { revealIfOpened: true }) } catch { /* 没有活动会话时忽略 */ }
          }
          try { window.__dshPromptHistoryOpen = openPanel } catch {}
          try { ctx.effect(() => () => { try { delete window.__dshPromptHistoryOpen } catch {} }, 'prompt-history opener') } catch {}

          // 页类型 → 定义注册进 sidebarRightTabs（先行），正文与标题再按 id 注册进 keyed seat。
          try {
            ctx.effect(() => ctx.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              priority: 'extension',
              title: () => '历史提示词',
              guide: [{
                id: 'prompt-history',
                order: 40,
                title: () => '历史提示词',
                description: () => '本对话说过的话，可滚动翻看',
              }],
            }), 'prompt-history tab type')
          } catch (error) {
            try { console.warn('prompt-history: 侧栏页类型注册失败', error) } catch {}
          }

          ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
          }, props => el(HistoryTab, { host, sessionId: props?.sessionId, inputActions: props?.inputActions })))

          ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: TAB_ID,
          }, () => el('span', null, '历史提示词')))

          // 输入区右侧：↺ + ↑/↓（只回填草稿并把侧栏打开，不弹浮层）
          ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
            name: 'conversation.input.right',
            id: 'prompt-history-assist',
            order: 62,
            label: '历史提示词',
          }, (...args) => {
            const props = args[0] !== null && typeof args[0] === 'object' ? args[0] : undefined
            return el(ComposerAssist, {
              host,
              sessionId: props?.sessionId,
              inputActions: props?.inputActions,
              useInput: props?.useInput,
            })
          }))

          // 设置侧栏入口：状态 + 各对话记录数
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'prompt-history',
            order: 43,
            label: '历史提示词',
          }, () => el(HistoryPage, { host })))
        }
      },
    },
  }

  const cache = Object.create(null)
  function load(id) {
    if (cache[id]) return cache[id].exports
    const entry = modules[id]
    if (!entry) throw new Error('Unknown prompt-history browser module: ' + id)
    const module = { exports: {} }
    cache[id] = module
    entry.run(module, module.exports, request => Object.hasOwn(entry.imports, request) ? load(entry.imports[request]) : require(request))
    return module.exports
  }
  return load('client/index.js')
} })