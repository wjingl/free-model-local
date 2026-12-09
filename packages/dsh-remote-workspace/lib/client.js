// dsh-remote-workspace, browser half.
//
// A PLAIN hand-written bundle, exactly like the ones DSH ships: no build step,
// no `import`/`export` keywords, no JSX, no TypeScript. The page loads it as a
// script, the loader below hands it a `require`, and the only two modules it
// may ask for are React and the client UI primitives.
//
// What it contributes:
//   1. one rail entry in the left sidebar (`sidebar.panellist`) and the panel
//      behind it (`main`, keyed by the same id) — 远程配置: every remote target
//      (WSL folder / SSH host) in one place, with mounting and a folder browser;
//   2. an occupant of both `directoryFlow` holes: 新建工作区 asks 设备 first —
//      本地 is always there and pre-selected (nothing to configure), followed by
//      the configured targets — and the second column picks the folder. 本地
//      delegates to DSH's own OS chooser; a remote device shows the remote tree,
//      because that is the only way a folder on another machine can be chosen.
//
// Layout facts this file depends on (verified against the shipped client):
//   - `sidebar.panellist` entries carry `id`, `order`, `label`, and draw their
//     own icon (there is no icon field); the icon receives `{size, active}`.
//   - `main` is keyed by that same id.
//   - a `directoryFlow` hole occupant receives `{ open, busy, onPicked, onCancel,
//     onError }` and renders a dialog; it is a `single` slot, where the LOWEST
//     `priority` renders and an equal one throws — hence the negative value used
//     in apply().
//   - every Host route answers `{...}` on 200 and `{error}` on failure, so a
//     refusal is readable text rather than a thrown status.

window.__ModuleLoader__.load({
  id: 'dsh-remote-workspace',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    /** Panel identity: the rail entry and the panel are paired by this key. */
    const PANEL_ID = 'remote-workspace'
    /** Where this panel sits among the rail's entries. */
    const PANEL_ORDER = 55
    /**
     * The device every profile has without configuring anything. It is listed
     * first and selected by default, so creating a workspace for a local folder
     * is one click shorter than for a remote one — and needs no target row.
     */
    const LOCAL_DEVICE_ID = 'local'

    /** The Host routes, kept in step with `index.js`. */
    const STATE_ROUTE = '/dsh-remote/state'
    const TARGETS_ROUTE = '/dsh-remote/targets'
    const DELETE_ROUTE = '/dsh-remote/targets/delete'
    const MOUNT_ROUTE = '/dsh-remote/mount'
    const UNMOUNT_ROUTE = '/dsh-remote/unmount'
    const BROWSE_ROUTE = '/dsh-remote/browse'
    const WORKSPACE_ROUTE = '/dsh-remote/workspace'
    const INFO_ROUTE = '/dsh-remote/info'

    // Theme tokens, read as CSS custom properties so the panel follows the active
    // light/dark theme without importing a stylesheet. Each carries a neutral
    // fallback: an unknown token must not make text invisible.
    const LABEL_PRIMARY = 'var(--dsw-alias-label-primary, inherit)'
    const LABEL_SECONDARY = 'var(--dsw-alias-label-secondary, inherit)'
    const LABEL_TERTIARY = 'var(--dsw-alias-label-tertiary, inherit)'
    const BORDER_SOFT = 'var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25))'
    const BORDER_BADGE = 'var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35))'
    const WARN_LABEL = 'var(--dsw-alias-state-warn-label, #b45309)'
    const LINK_LABEL = 'var(--dsw-alias-link, inherit)'
    const CODE_FILL = 'var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, 0.12))'
    const RADIUS = 'var(--dsw-radius-xs, 4px)'
    const OVERLAY_FILL = 'var(--dsw-alias-bg-overlay, #1b1b1e)'

    // ------------------------------------------------------------------ styles

    const PANEL_STYLE = {
      boxSizing: 'border-box',
      display: 'flex',
      flexDirection: 'column',
      gap: '20px',
      height: '100%',
      maxWidth: '820px',
      overflowY: 'auto',
      padding: '24px',
      color: LABEL_PRIMARY,
      fontFamily: 'inherit',
      fontSize: '13px',
      lineHeight: '20px',
    }
    const HEADER_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px' }
    const TITLE_STYLE = { margin: 0, fontSize: '18px', fontWeight: 600, lineHeight: '26px' }
    const DESCRIPTION_STYLE = { margin: 0, color: LABEL_SECONDARY }
    const NOTE_STYLE = { margin: 0, color: LABEL_TERTIARY, fontSize: '12px', lineHeight: '18px' }
    const ERROR_STYLE = { margin: 0, color: WARN_LABEL, fontSize: '12px', lineHeight: '18px' }
    const SECTION_STYLE = { display: 'flex', flexDirection: 'column', gap: '6px' }
    const SECTION_HEAD_STYLE = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
    }
    const SECTION_TITLE_STYLE = { margin: 0, fontSize: '14px', fontWeight: 500, lineHeight: '20px' }
    const CARD_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '12px 14px',
      border: '1px solid ' + BORDER_SOFT,
      borderRadius: RADIUS,
    }
    const CARD_HEAD_STYLE = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
    }
    const CARD_TITLE_STYLE = { display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 500, minWidth: 0 }
    const CARD_ACTIONS_STYLE = { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }
    const PATH_TEXT_STYLE = {
      margin: 0,
      color: LABEL_SECONDARY,
      fontSize: '12px',
      lineHeight: '18px',
      wordBreak: 'break-all',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    }
    const BADGE_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      padding: '0 6px',
      height: '18px',
      borderRadius: '9px',
      border: '1px solid ' + BORDER_BADGE,
      color: LABEL_SECONDARY,
      fontSize: '11px',
      lineHeight: '16px',
      whiteSpace: 'nowrap',
      flexShrink: 0,
    }
    const BADGE_OK_STYLE = { ...BADGE_STYLE, color: LINK_LABEL, borderColor: BORDER_BADGE }
    const BADGE_WARN_STYLE = { ...BADGE_STYLE, color: WARN_LABEL }
    const FORM_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
      padding: '12px 14px',
      border: '1px solid ' + BORDER_SOFT,
      borderRadius: RADIUS,
    }
    const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px' }
    const FIELD_LABEL_STYLE = { color: LABEL_SECONDARY, fontSize: '12px', lineHeight: '18px' }
    const INPUT_STYLE = {
      boxSizing: 'border-box',
      width: '100%',
      padding: '6px 8px',
      borderRadius: RADIUS,
      border: '1px solid ' + BORDER_SOFT,
      background: 'transparent',
      color: LABEL_PRIMARY,
      fontFamily: 'inherit',
      fontSize: '12.5px',
      lineHeight: '18px',
    }
    const FIELD_ROW_STYLE = { display: 'flex', gap: '10px', flexWrap: 'wrap' }
    const FORM_ACTIONS_STYLE = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: '8px',
      paddingTop: '2px',
    }
    const EMPTY_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      padding: '14px',
      border: '1px dashed ' + BORDER_SOFT,
      borderRadius: RADIUS,
      color: LABEL_TERTIARY,
      fontSize: '12.5px',
    }
    const KIND_ROW_STYLE = { display: 'flex', gap: '6px', flexWrap: 'wrap' }
    const KIND_BUTTON_STYLE = {
      padding: '3px 10px',
      borderRadius: RADIUS,
      border: '1px solid ' + BORDER_SOFT,
      background: 'transparent',
      color: LABEL_SECONDARY,
      fontFamily: 'inherit',
      fontSize: '12.5px',
      lineHeight: '18px',
      cursor: 'pointer',
    }
    const KIND_BUTTON_ACTIVE_STYLE = {
      ...KIND_BUTTON_STYLE,
      borderColor: BORDER_BADGE,
      background: CODE_FILL,
      color: LABEL_PRIMARY,
    }
    const PICKER_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      minWidth: '520px',
      maxWidth: '700px',
    }
    const PICKER_PATH_STYLE = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '6px 8px',
      border: '1px solid ' + BORDER_SOFT,
      borderRadius: RADIUS,
      background: CODE_FILL,
      color: LABEL_SECONDARY,
      fontSize: '12px',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      wordBreak: 'break-all',
    }
    const LIST_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      maxHeight: '320px',
      overflowY: 'auto',
      border: '1px solid ' + BORDER_SOFT,
      borderRadius: RADIUS,
    }
    const LIST_BUTTON_STYLE = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      width: '100%',
      boxSizing: 'border-box',
      textAlign: 'left',
      padding: '6px 10px',
      border: 'none',
      borderBottom: '0.5px solid ' + BORDER_SOFT,
      background: 'transparent',
      color: LABEL_PRIMARY,
      fontFamily: 'inherit',
      fontSize: '12.5px',
      lineHeight: '18px',
      cursor: 'pointer',
    }
    const PICKER_ACTIONS_STYLE = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: '8px',
    }

    // Two-column directory flow: 设备 | 目录. The row is deliberately tall enough
    // that the folder list does not make the dialog jump when a device loads.
    const FLOW_ROW_STYLE = {
      display: 'flex',
      alignItems: 'stretch',
      gap: '16px',
      minHeight: '320px',
      width: 'min(720px, 92vw)',
    }
    const DEVICE_COL_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      width: '176px',
      flex: '0 0 auto',
      paddingRight: '12px',
      borderRight: '1px solid ' + BORDER_SOFT,
      overflowY: 'auto',
      maxHeight: '420px',
    }
    const DEVICE_HEAD_STYLE = {
      color: LABEL_TERTIARY,
      fontSize: '12px',
      lineHeight: '18px',
      padding: '0 4px 2px',
    }
    const DEVICE_BUTTON_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      gap: '2px',
      padding: '6px 8px',
      border: '1px solid transparent',
      borderRadius: RADIUS,
      background: 'transparent',
      color: LABEL_PRIMARY,
      fontFamily: 'inherit',
      fontSize: '12.5px',
      lineHeight: '18px',
      textAlign: 'left',
      cursor: 'pointer',
    }
    const DEVICE_BUTTON_ACTIVE_STYLE = {
      ...DEVICE_BUTTON_STYLE,
      border: '1px solid ' + BORDER_BADGE,
      background: CODE_FILL,
    }
    const DEVICE_KIND_STYLE = { color: LABEL_TERTIARY, fontSize: '11px', lineHeight: '16px' }
    const PANE_COL_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      flex: '1 1 auto',
      minWidth: 0,
    }

    const KIND_LABEL = { local: '本地', wsl: 'WSL', ssh: 'SSH' }

    // --------------------------------------------------------------- helpers

    /** A click target that also answers Enter and Space (the list rows are `div`s). */
    function activateOnClick(action) {
      return (event) => {
        if (event !== null && event !== undefined && event.type === 'keydown') {
          const key = event.key
          if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return
          if (typeof event.preventDefault === 'function') event.preventDefault()
        }
        action()
      }
    }

    /**
     * One request against this plugin's Host routes.
     *
     * Every route answers 200 with either the payload or `{error}`, so a refusal
     * is turned into a rejected promise here and shown as text by the caller.
     * A page without `fetch` (a bare runner) resolves to `undefined` instead of
     * throwing: the panel then says the Host is unreachable, which is true.
     */
    function request(route, options) {
      const fetcher = typeof fetch === 'function' ? fetch : undefined
      if (fetcher === undefined) return Promise.resolve(undefined)
      const init = options === undefined ? {} : options
      const method = init.method === undefined ? 'GET' : init.method
      const headers = { accept: 'application/json' }
      let body
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(init.body)
      }
      return Promise.resolve(fetcher(route, { method, headers, body }))
        .then((response) => {
          if (response === undefined || response === null) return undefined
          if (response.ok !== true) {
            return Promise.resolve(response.json())
              .then((payload) => ({ __error: messageOf(payload) }))
              .catch(() => ({ __error: `请求失败（HTTP ${String(response.status)}）` }))
          }
          return Promise.resolve(response.json()).catch(() => undefined)
        })
        .then((payload) => {
          if (payload === undefined) return undefined
          if (payload !== null && typeof payload === 'object' && '__error' in payload) {
            throw new Error(payload.__error)
          }
          if (payload !== null && typeof payload === 'object' && typeof payload.error === 'string') {
            throw new Error(payload.error)
          }
          return payload
        })
        .catch((reason) => {
          if (reason instanceof Error) throw reason
          throw new Error(String(reason))
        })
    }

    function messageOf(payload) {
      if (payload !== null && typeof payload === 'object' && typeof payload.error === 'string') return payload.error
      return '请求没有成功'
    }

    /** The last path segment, for a compact card title. */
    function baseName(value) {
      if (typeof value !== 'string' || value === '') return ''
      const parts = value.replace(/[\\/]+$/, '').split(/[\\/]/)
      return parts.length === 0 ? value : parts[parts.length - 1]
    }

    /** A target's own words for where it points. */
    function describePath(target) {
      if (target.kind === 'local') return target.root || ''
      if (target.kind === 'wsl') return `${target.distro || 'Ubuntu'}:${target.root || '/'}`
      const at = `${target.user || ''}@${target.host || ''}${target.port && target.port !== 22 ? ':' + String(target.port) : ''}`
      return `${at}:${target.remoteRoot || '/'}`
    }

    /** A blank form model for a new target of the given kind. */
    function blankDraft(kind, distros) {
      const firstDistro = Array.isArray(distros) && distros.length > 0 ? distros[0] : 'Ubuntu'
      const common = { id: '', kind, label: '' }
      if (kind === 'local') return { ...common, root: '' }
      if (kind === 'wsl') return { ...common, distro: firstDistro, root: '/' }
      return {
        ...common,
        host: '',
        port: '22',
        user: '',
        authKind: 'password',
        password: '',
        keyPath: '',
        remoteRoot: '/home',
        distro: firstDistro,
      }
    }

    /** Turn a stored target into the editable form model (port as text). */
    function draftFromTarget(target) {
      const common = { id: target.id, kind: target.kind, label: target.label || '' }
      if (target.kind === 'local') return { ...common, root: target.root || '' }
      if (target.kind === 'wsl') {
        return { ...common, distro: target.distro || 'Ubuntu', root: target.root || '/' }
      }
      return {
        ...common,
        host: target.host || '',
        port: String(target.port === undefined ? 22 : target.port),
        user: target.user || '',
        authKind: target.authKind === 'key' ? 'key' : 'password',
        // Never prefilled: the Host does not send it. Blank means "keep the saved one".
        password: '',
        keyPath: target.keyPath || '',
        remoteRoot: target.remoteRoot || '/home',
        distro: target.distro || 'Ubuntu',
      }
    }

    /** The payload the Host expects, with the port turned back into a number. */
    function payloadFromDraft(draft) {
      const base = { id: draft.id, kind: draft.kind, label: draft.label.trim() }
      if (draft.kind === 'local') return { ...base, root: draft.root.trim() }
      if (draft.kind === 'wsl') return { ...base, distro: draft.distro, root: draft.root.trim() }
      const trimmedPort = String(draft.port).trim()
      const payload = {
        ...base,
        host: draft.host.trim(),
        user: draft.user.trim(),
        port: trimmedPort === '' ? 22 : Number(trimmedPort),
        authKind: draft.authKind,
        keyPath: draft.keyPath.trim(),
        remoteRoot: draft.remoteRoot.trim() === '' ? '/home' : draft.remoteRoot.trim(),
        distro: draft.distro,
      }
      // Only send a password the user actually typed: the Host keeps the stored
      // one otherwise, and an empty string would be read as "no password".
      if (typeof draft.password === 'string' && draft.password !== '') payload.password = draft.password
      return payload
    }

    // ------------------------------------------------------------ rail icon

    /**
     * The rail glyph: a folder whose contents sit on another machine — the folder
     * outline with a small link node on its top edge, in `currentColor` so the
     * layout's selected/hover colours come through untouched.
     *
     * The sidebar renders the panellist entry with `{ size, active }` (16 in the
     * wide rail, 18 collapsed); honouring `size` is what keeps this glyph aligned
     * with the shipped ones instead of looking oversized.
     */
    function RemoteIcon(props) {
      const size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 18
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 20 20',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        React.createElement('path', {
          d: 'M2.5 5.5a1 1 0 0 1 1-1h3.2a1 1 0 0 1 .8.4l.9 1.2h6.1a1 1 0 0 1 1 1v7.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z',
        }),
        React.createElement('path', { d: 'M7 11.5h5.5' }),
        React.createElement('path', { d: 'M10.8 9.6 12.7 11.5l-1.9 1.9' }),
      )
    }

    // --------------------------------------------------------------- pieces

    /** One labelled input. `onChange` receives the raw string. */
    function Field(props) {
      return React.createElement(
        'label',
        { style: FIELD_STYLE },
        React.createElement('span', { style: FIELD_LABEL_STYLE }, props.label),
        React.createElement('input', {
          style: INPUT_STYLE,
          type: props.type === undefined ? 'text' : props.type,
          value: props.value,
          placeholder: props.placeholder === undefined ? '' : props.placeholder,
          disabled: props.disabled === true,
          spellCheck: false,
          autoComplete: 'off',
          onChange: (event) => { props.onChange(event.target.value) },
        }),
      )
    }

    /** The kind selector: three buttons, because a `<select>` hides the choice. */
    /**
     * A row of exclusive choices. It takes its options from the caller: the
     * device-kind row and the SSH authentication row are the same widget but not
     * the same choices, and the first version hardcoded the device kinds — which
     * made 认证方式 render "本地 / WSL / SSH" and left key auth unreachable.
     */
    function KindPicker(props) {
      const options = Array.isArray(props.options) && props.options.length > 0
        ? props.options
        : [
          { value: 'local', label: KIND_LABEL.local },
          { value: 'wsl', label: KIND_LABEL.wsl },
          { value: 'ssh', label: KIND_LABEL.ssh },
        ]
      const ariaLabel = props.label === undefined ? '目标类型' : props.label
      return React.createElement(
        'div',
        { style: KIND_ROW_STYLE, role: 'radiogroup', 'aria-label': ariaLabel },
        options.map((option) => React.createElement(
          'button',
          {
            key: option.value,
            type: 'button',
            role: 'radio',
            'aria-checked': props.kind === option.value,
            style: props.kind === option.value ? KIND_BUTTON_ACTIVE_STYLE : KIND_BUTTON_STYLE,
            onClick: () => { props.onChange(option.value) },
          },
          option.label,
        )),
      )
    }

    /**
     * The add/edit form. It is a plain controlled form: every keystroke updates
     * `draft`, and the only side effect is the Host write behind 保存.
     */
    function TargetForm(props) {
      const draft = props.draft
      const set = (patch) => { props.onChange({ ...draft, ...patch }) }
      const editing = typeof draft.id === 'string' && draft.id !== ''
      const busy = props.busy === true
      return React.createElement(
        'div',
        { style: FORM_STYLE },
        React.createElement(
          'div',
          { style: SECTION_HEAD_STYLE },
          React.createElement('h3', { style: SECTION_TITLE_STYLE }, editing ? '编辑目标' : '新增目标'),
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              onClick: props.onCancel,
              disabled: busy,
            },
            '取消',
          ),
        ),
        React.createElement(KindPicker, {
          kind: draft.kind,
          onChange: (kind) => { props.onKindChange(kind) },
        }),
        React.createElement(Field, {
          label: '名称',
          value: draft.label,
          placeholder: draft.kind === 'ssh' ? '例如 EDA 服务器' : '例如 项目根目录',
          disabled: busy,
          onChange: (value) => { set({ label: value }) },
        }),
        draft.kind === 'local'
          ? React.createElement(Field, {
            label: '本地目录',
            value: draft.root,
            placeholder: 'D:\\work\\project',
            disabled: busy,
            onChange: (value) => { set({ root: value }) },
          })
          : null,
        draft.kind === 'wsl'
          ? React.createElement(
            React.Fragment,
            null,
            React.createElement(Field, {
              label: 'WSL 目录（绝对 Linux 路径）',
              value: draft.root,
              placeholder: '/home/me/project',
              disabled: busy,
              onChange: (value) => { set({ root: value }) },
            }),
            React.createElement(Field, {
              label: '发行版',
              value: draft.distro,
              placeholder: 'Ubuntu',
              disabled: busy,
              onChange: (value) => { set({ distro: value }) },
            }),
          )
          : null,
        draft.kind === 'ssh'
          ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              'div',
              { style: FIELD_ROW_STYLE },
              React.createElement(
                'div',
                { style: { ...FIELD_STYLE, flex: '2 1 220px' } },
                React.createElement(Field, {
                  label: '主机地址',
                  value: draft.host,
                  placeholder: '192.168.1.10',
                  disabled: busy,
                  onChange: (value) => { set({ host: value }) },
                }),
              ),
              React.createElement(
                'div',
                { style: { ...FIELD_STYLE, flex: '0 0 110px' } },
                React.createElement(Field, {
                  label: '端口',
                  value: draft.port,
                  placeholder: '22',
                  disabled: busy,
                  onChange: (value) => { set({ port: value }) },
                }),
              ),
            ),
            React.createElement(Field, {
              label: '用户名',
              value: draft.user,
              placeholder: 'root',
              disabled: busy,
              onChange: (value) => { set({ user: value }) },
            }),
            React.createElement(
              'div',
              { style: FIELD_STYLE },
              React.createElement('span', { style: FIELD_LABEL_STYLE }, '认证方式'),
              React.createElement(KindPicker, {
                kind: draft.authKind,
                label: '认证方式',
                options: [
                  { value: 'password', label: '密码' },
                  { value: 'key', label: '密钥' },
                ],
                onChange: (kind) => { set({ authKind: kind }) },
              }),
            ),
            draft.authKind === 'key'
              ? React.createElement(Field, {
                label: '私钥路径',
                value: draft.keyPath,
                placeholder: 'C:\\Users\\me\\.ssh\\id_ed25519',
                disabled: busy,
                onChange: (value) => { set({ keyPath: value }) },
              })
              : React.createElement(Field, {
                label: editing ? '密码（留空则沿用已保存的密码）' : '密码',
                value: draft.password,
                type: 'password',
                placeholder: editing ? '已保存，留空不修改' : '',
                disabled: busy,
                onChange: (value) => { set({ password: value }) },
              }),
            React.createElement(Field, {
              label: '远端目录（绝对 Linux 路径，挂载点）',
              value: draft.remoteRoot,
              placeholder: '/home/me',
              disabled: busy,
              onChange: (value) => { set({ remoteRoot: value }) },
            }),
            React.createElement(Field, {
              label: '通过哪个 WSL 发行版挂载',
              value: draft.distro,
              placeholder: 'Ubuntu',
              disabled: busy,
              onChange: (value) => { set({ distro: value }) },
            }),
            React.createElement(
              'p',
              { style: NOTE_STYLE },
              '远端目录会用 sshfs 挂进 WSL，再从 Windows 以 \\\\wsl.localhost 读取——',
              '这是本机唯一能给出「宿主能打开的远程路径」的方式。',
            ),
          )
          : null,
        props.error === undefined
          ? null
          : React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, props.error),
        React.createElement(
          'div',
          { style: FORM_ACTIONS_STYLE },
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              onClick: props.onCancel,
              disabled: busy,
            },
            '取消',
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_ACTIVE_STYLE,
              onClick: props.onSave,
              disabled: busy || draft.label.trim() === '',
            },
            busy ? '保存中…' : '保存',
          ),
        ),
      )
    }

    /** One configured target: what it is, where it points, and what can be done. */
    function TargetCard(props) {
      const target = props.target
      const busy = props.busy === true
      const isSsh = target.kind === 'ssh'
      const mounted = target.mounted === true
      const badge = isSsh
        ? (mounted
          ? React.createElement('span', { style: BADGE_OK_STYLE }, '已挂载')
          : React.createElement('span', { style: BADGE_WARN_STYLE }, '未挂载'))
        : React.createElement('span', { style: BADGE_STYLE }, KIND_LABEL[target.kind] || target.kind)
      return React.createElement(
        'div',
        { style: CARD_STYLE },
        React.createElement(
          'div',
          { style: CARD_HEAD_STYLE },
          React.createElement(
            'div',
            { style: CARD_TITLE_STYLE },
            React.createElement('span', null, target.label || target.id),
            badge,
          ),
          React.createElement(
            'div',
            { style: CARD_ACTIONS_STYLE },
            isSsh
              ? React.createElement(
                'button',
                {
                  type: 'button',
                  style: KIND_BUTTON_STYLE,
                  disabled: busy,
                  onClick: () => { props.onToggleMount(target) },
                },
                mounted ? '卸载' : '挂载',
              )
              : null,
            React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_STYLE,
                disabled: busy,
                onClick: () => { props.onBrowse(target) },
              },
              '浏览…',
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_STYLE,
                disabled: busy,
                onClick: () => { props.onEdit(target) },
              },
              '编辑',
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_STYLE,
                disabled: busy,
                onClick: () => { props.onDelete(target) },
              },
              '删除',
            ),
          ),
        ),
        React.createElement('p', { style: PATH_TEXT_STYLE }, describePath(target)),
        isSsh && mounted && typeof target.path === 'string'
          ? React.createElement('p', { style: PATH_TEXT_STYLE }, `工作区路径：${target.path}`)
          : null,
      )
    }

    /**
     * A folder browser over one target's tree.
     *
     * It is used twice: inside the panel (opening a workspace on the spot) and as
     * the `directoryFlow` occupant (handing a path back to the workspace creator).
     * In flow mode the owner closes and reports errors, so the dialog only calls
     * `onPicked`/`onCancel` and never claims a workspace was created.
     */
    function FolderPicker(props) {
      const target = props.target
      const [state, setState] = React.useState({ phase: 'loading' })
      const [busy, setBusy] = React.useState(false)
      const [actionError, setActionError] = React.useState(undefined)

      const load = React.useCallback((where) => {
        setState({ phase: 'loading' })
        const query = `${BROWSE_ROUTE}?target=${encodeURIComponent(String(target.id))}`
          + (typeof where === 'string' && where !== '' ? `&path=${encodeURIComponent(where)}` : '')
        request(query)
          .then((payload) => {
            if (payload === undefined) {
              setState({ phase: 'error', message: '宿主没有响应目录请求' })
              return
            }
            setState({
              phase: 'ready',
              path: payload.path,
              parent: payload.parent === undefined ? null : payload.parent,
              entries: Array.isArray(payload.entries) ? payload.entries : [],
            })
          })
          .catch((reason) => {
            setState({ phase: 'error', message: reason instanceof Error ? reason.message : String(reason) })
          })
      }, [target.id])

      React.useEffect(() => { load('') }, [load])

      const act = (run) => {
        setBusy(true)
        setActionError(undefined)
        Promise.resolve(run())
          .catch((reason) => { setActionError(reason instanceof Error ? reason.message : String(reason)) })
          .then(() => { setBusy(false) })
      }

      const ready = state.phase === 'ready'
      const pathText = ready ? state.path : ''
      // `props.busy` is the flow owner's "a create is in flight" flag. Honouring
      // it stops a double click from firing a second create while the first one
      // is still being answered.
      const confirmBlocked = !ready || busy || props.busy === true

      return React.createElement(
        'div',
        { style: PICKER_STYLE },
        React.createElement(
          'p',
          { style: NOTE_STYLE },
          `目标：${target.label || target.id} · ${describePath(target)}`,
        ),
        React.createElement(
          'div',
          { style: PICKER_PATH_STYLE },
          React.createElement('span', { style: { flex: '1 1 auto' } }, pathText === '' ? '载入中…' : pathText),
        ),
        React.createElement(
          'div',
          { style: PICKER_ACTIONS_STYLE },
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              disabled: !ready || state.parent === null || busy,
              onClick: () => { load(state.parent) },
            },
            '上一级',
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              disabled: !ready || busy,
              onClick: () => { load('') },
            },
            '回到根目录',
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              disabled: busy,
              onClick: () => { load(pathText) },
            },
            '刷新',
          ),
        ),
        state.phase === 'error'
          ? React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, state.message)
          : null,
        state.phase === 'loading'
          ? React.createElement('p', { style: NOTE_STYLE, role: 'status' }, '读取目录…')
          : null,
        ready
          ? (state.entries.length === 0
            ? React.createElement(
              'div',
              { style: EMPTY_STYLE },
              React.createElement('span', null, '这个目录下没有子目录。'),
              React.createElement('span', null, '可以直接在当前位置打开。'),
            )
            : React.createElement(
              'div',
              { style: LIST_STYLE },
              state.entries.map((entry) => React.createElement(
                'div',
                {
                  key: String(entry.path),
                  style: LIST_BUTTON_STYLE,
                  role: 'button',
                  tabIndex: 0,
                  onClick: () => { load(entry.path) },
                  onKeyDown: activateOnClick(() => { load(entry.path) }),
                },
                React.createElement('span', { style: { flex: '1 1 auto' } }, entry.name),
                React.createElement('span', { style: { color: LABEL_TERTIARY } }, '进入'),
              )),
            ))
          : null,
        actionError === undefined
          ? null
          : React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, actionError),
        React.createElement(
          'div',
          { style: PICKER_ACTIONS_STYLE },
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_STYLE,
              disabled: busy,
              onClick: () => { props.onCancel() },
            },
            '取消',
          ),
          props.openWorkspace === true
            ? React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_ACTIVE_STYLE,
                disabled: !ready || busy,
                onClick: () => {
                  act(() => request(WORKSPACE_ROUTE, {
                    method: 'POST',
                    body: { id: target.id, title: baseName(pathText) },
                  }).then((payload) => {
                    if (payload === undefined) throw new Error('宿主没有响应创建工作区的请求')
                    props.onCreated(payload)
                  }))
                },
              },
              busy ? '创建中…' : '在此创建工作区',
            )
            : React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_ACTIVE_STYLE,
                disabled: confirmBlocked,
                onClick: () => { props.onPicked(pathText) },
              },
              props.busy === true
                ? '创建中…'
                : (props.pickLabel === undefined ? '选择此文件夹' : props.pickLabel),
            ),
        ),
      )
    }

    /**
     * The `directoryFlow` occupant.
     *
     * Two columns, because "which machine" and "which folder" are two different
     * questions and mixing them into one list is what made the first version
     * awkward:
     *   - left: 设备 — 本地 always first and pre-selected (no configuration
     *     needed), then every configured WSL / SSH target;
     *   - right: the folder for that device — the OS dialog for 本地 (DSH's own
     *     chooser; a local folder needs no bespoke browser), the remote tree
     *     browser for everything else.
     *
     * The owner's conversation is untouched: one `onPicked(path)` when the user
     * confirms, `onCancel` when they close, `onError` for a failure the owner
     * should show.
     */
    function RemoteDirectoryFlow(props) {
      const [state, setState] = React.useState({ phase: 'loading' })
      const [deviceId, setDeviceId] = React.useState(LOCAL_DEVICE_ID)
      const open = props.open === true

      React.useEffect(() => {
        if (!open) return undefined
        let stopped = false
        // Every open starts on 本地: "ask for a device, local needs no answer"
        // beats remembering the previous remote and silently reusing it.
        setDeviceId(LOCAL_DEVICE_ID)
        setState({ phase: 'loading' })
        request(STATE_ROUTE)
          .then((payload) => {
            if (stopped) return
            setState({ phase: 'ready', devices: buildDevices(payload) })
          })
          .catch((reason) => {
            if (stopped) return
            setState({ phase: 'error', message: reason instanceof Error ? reason.message : String(reason) })
          })
        return () => { stopped = true }
      }, [open])

      if (!open) return null

      const pick = (path) => {
        if (typeof props.onPicked === 'function') props.onPicked(path)
      }
      const cancel = () => {
        if (typeof props.onCancel === 'function') props.onCancel()
      }
      const fail = (message) => {
        // In flow mode the owner shows the error itself; without it, the dialog
        // would close silently and look like a no-op.
        if (typeof props.onError === 'function') props.onError(message)
        else {
          // eslint-disable-next-line no-console
          console.error('dsh-remote-workspace: directory flow failed:', message)
          cancel()
        }
      }

      let body
      if (state.phase === 'loading') {
        body = React.createElement('p', { style: NOTE_STYLE, role: 'status' }, '读取设备…')
      } else if (state.phase === 'error') {
        body = React.createElement(
          'div',
          { style: SECTION_STYLE },
          React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, state.message),
          React.createElement(
            'div',
            { style: FORM_ACTIONS_STYLE },
            React.createElement('button', { type: 'button', style: KIND_BUTTON_STYLE, onClick: cancel }, '关闭'),
          ),
        )
      } else {
        const devices = state.devices
        const device = devices.find((item) => item.id === deviceId) || devices[0]
        body = React.createElement(
          'div',
          { style: FLOW_ROW_STYLE },
          React.createElement(
            'div',
            { style: DEVICE_COL_STYLE, role: 'radiogroup', 'aria-label': '设备' },
            React.createElement('span', { style: DEVICE_HEAD_STYLE }, '设备'),
            devices.map((item) => React.createElement(
              'button',
              {
                key: item.id,
                type: 'button',
                role: 'radio',
                'aria-checked': item.id === device.id,
                style: item.id === device.id ? DEVICE_BUTTON_ACTIVE_STYLE : DEVICE_BUTTON_STYLE,
                onClick: () => { setDeviceId(item.id) },
              },
              React.createElement('span', { style: { fontWeight: 500 } }, item.label || item.id),
              React.createElement(
                'span',
                { style: DEVICE_KIND_STYLE },
                item.kind === 'local' ? '本机' : (KIND_LABEL[item.kind] || item.kind),
              ),
            )),
          ),
          React.createElement(
            'div',
            { style: PANE_COL_STYLE },
            device.kind === 'local'
              ? React.createElement(LocalDirectoryPane, {
                key: LOCAL_DEVICE_ID,
                busy: props.busy === true,
                pick: props.pick,
                onPicked: pick,
                onCancel: cancel,
              })
              : React.createElement(FolderPicker, {
                key: device.id,
                target: device,
                busy: props.busy === true,
                onPicked: pick,
                onCancel: cancel,
                onError: fail,
              }),
          ),
        )
      }

      return React.createElement(
        primitives.Modal,
        {
          open: true,
          onClose: cancel,
          title: '选择工作目录',
          closeLabel: '取消',
        },
        body,
      )
    }

    /**
     * The device roster for the dialog: 本地 first (always available, selected by
     * default), then every configured target. A configured `local` target stays
     * in the list as a named shortcut rather than being hidden, so nothing a user
     * saved earlier disappears.
     * @param {object|undefined} payload - `/dsh-remote/state` response.
     */
    function buildDevices(payload) {
      const targets = payload !== undefined && payload !== null && Array.isArray(payload.targets)
        ? payload.targets
        : []
      return [
        { id: LOCAL_DEVICE_ID, kind: 'local', label: '本地', path: '', mounted: true, auto: true },
        ...targets,
      ]
    }

    /**
     * The 本地 column: no bespoke browser. DSH already ships an OS chooser, so
     * this pane drives it (`pick` comes from the slot injection, exactly the way
     * the shipped native picker does) and shows what came back. The path field
     * stays editable for a headless host with no chooser at all.
     */
    function LocalDirectoryPane(props) {
      const [path, setPath] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)
      const blocked = busy || props.busy === true

      const choose = () => {
        if (typeof props.pick !== 'function') {
          setError('这个宿主没有系统目录选择器，请直接填写路径')
          return
        }
        setBusy(true)
        setError(undefined)
        Promise.resolve(props.pick())
          .then((value) => {
            // A cancelled chooser answers null; keeping the previous path is the
            // least surprising outcome.
            if (typeof value === 'string' && value !== '') setPath(value)
          })
          .catch((reason) => { setError(reason instanceof Error ? reason.message : String(reason)) })
          .then(() => { setBusy(false) })
      }

      return React.createElement(
        'div',
        { style: PICKER_STYLE },
        React.createElement('p', { style: NOTE_STYLE }, '本地设备：用系统文件夹对话框选择，无需事先配置。'),
        React.createElement(
          'button',
          {
            type: 'button',
            style: KIND_BUTTON_STYLE,
            disabled: blocked,
            onClick: choose,
          },
          busy ? '等待系统对话框…' : '浏览文件夹…',
        ),
        React.createElement(
          'div',
          { style: FIELD_STYLE },
          React.createElement('span', { style: FIELD_LABEL_STYLE }, '工作目录'),
          React.createElement('input', {
            style: INPUT_STYLE,
            type: 'text',
            value: path,
            placeholder: 'D:\\work\\project',
            spellCheck: false,
            autoComplete: 'off',
            disabled: blocked,
            onChange: (event) => { setPath(event.target.value) },
          }),
        ),
        error === undefined
          ? null
          : React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, error),
        React.createElement(
          'div',
          { style: PICKER_ACTIONS_STYLE },
          React.createElement(
            'button',
            { type: 'button', style: KIND_BUTTON_STYLE, onClick: () => { props.onCancel() } },
            '取消',
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: KIND_BUTTON_ACTIVE_STYLE,
              disabled: blocked || path.trim() === '',
              onClick: () => { props.onPicked(path.trim()) },
            },
            props.busy === true ? '创建中…' : '选择此文件夹',
          ),
        ),
      )
    }

    // ------------------------------------------------------------------ panel

    function RemotePanel() {
      const [state, setState] = React.useState({ phase: 'loading' })
      const [draft, setDraft] = React.useState(undefined)
      const [formError, setFormError] = React.useState(undefined)
      const [busyId, setBusyId] = React.useState(undefined)
      const [saving, setSaving] = React.useState(false)
      const [picker, setPicker] = React.useState(undefined)
      const [notice, setNotice] = React.useState(undefined)

      const reload = React.useCallback(() => {
        request(STATE_ROUTE)
          .then((payload) => {
            if (payload === undefined) {
              setState({ phase: 'error', message: '宿主没有响应状态请求' })
              return
            }
            setState({
              phase: 'ready',
              targets: Array.isArray(payload.targets) ? payload.targets : [],
              distros: Array.isArray(payload.distros) ? payload.distros : [],
              store: payload.store,
              capabilities: payload.capabilities === undefined ? null : payload.capabilities,
              secretStorage: payload.secretStorage,
            })
          })
          .catch((reason) => {
            setState({ phase: 'error', message: reason instanceof Error ? reason.message : String(reason) })
          })
      }, [])

      React.useEffect(() => { reload() }, [reload])

      const distros = state.phase === 'ready' ? state.distros : []

      const startAdd = () => {
        setFormError(undefined)
        setDraft(blankDraft('local', distros))
      }
      const startEdit = (target) => {
        setFormError(undefined)
        setDraft(draftFromTarget(target))
      }
      const save = () => {
        if (draft === undefined) return
        setSaving(true)
        setFormError(undefined)
        request(TARGETS_ROUTE, { method: 'POST', body: payloadFromDraft(draft) })
          .then(() => {
            setDraft(undefined)
            reload()
          })
          .catch((reason) => {
            setFormError(reason instanceof Error ? reason.message : String(reason))
          })
          .then(() => { setSaving(false) })
      }
      const remove = (target) => {
        setBusyId(target.id)
        setNotice(undefined)
        request(DELETE_ROUTE, { method: 'POST', body: { id: target.id } })
          .then(() => { reload() })
          .catch((reason) => {
            setNotice({ kind: 'error', text: reason instanceof Error ? reason.message : String(reason) })
          })
          .then(() => { setBusyId(undefined) })
      }
      const toggleMount = (target) => {
        setBusyId(target.id)
        setNotice(undefined)
        const route = target.mounted === true ? UNMOUNT_ROUTE : MOUNT_ROUTE
        request(route, { method: 'POST', body: { id: target.id } })
          .then((payload) => {
            if (payload !== undefined && payload.path !== undefined) {
              setNotice({ kind: 'ok', text: target.mounted === true ? '已卸载' : `已挂载：${payload.path}` })
            }
            reload()
          })
          .catch((reason) => {
            setNotice({ kind: 'error', text: reason instanceof Error ? reason.message : String(reason) })
          })
          .then(() => { setBusyId(undefined) })
      }

      const header = React.createElement(
        'div',
        { style: HEADER_STYLE },
        React.createElement('h2', { style: TITLE_STYLE }, '远程配置'),
        React.createElement(
          'p',
          { style: DESCRIPTION_STYLE },
          '在一处配置本地 / SSH / WSL 目标。远程目录会挂载成宿主能直接打开的真实路径，',
          '之后就能用它创建工作区。',
        ),
      )

      if (state.phase === 'loading') {
        return React.createElement('div', { style: PANEL_STYLE }, header,
          React.createElement('p', { style: NOTE_STYLE, role: 'status' }, '读取配置…'))
      }
      if (state.phase === 'error') {
        return React.createElement('div', { style: PANEL_STYLE }, header,
          React.createElement('p', { style: ERROR_STYLE, role: 'alert' }, state.message),
          React.createElement(
            'div',
            { style: FORM_ACTIONS_STYLE },
            React.createElement('button', { type: 'button', style: KIND_BUTTON_STYLE, onClick: reload }, '重试'),
          ))
      }

      const targets = state.targets
      const list = targets.length === 0
        ? React.createElement(
          'div',
          { style: EMPTY_STYLE },
          React.createElement('span', null, '还没有配置任何目标。'),
          React.createElement('span', null, '加一个本地目录最省事；远程目录需要 SSH 主机信息或 WSL 发行版。'),
        )
        : React.createElement(
          'div',
          { style: SECTION_STYLE },
          targets.map((target) => React.createElement(TargetCard, {
            key: target.id,
            target,
            busy: busyId === target.id,
            onEdit: startEdit,
            onDelete: remove,
            onToggleMount: toggleMount,
            onBrowse: (item) => { setPicker({ target: item }) },
          })),
        )

      const capabilities = state.phase === 'ready' ? state.capabilities : null
      const secretStorage = state.phase === 'ready' ? state.secretStorage : undefined
      const capabilityWarning = capabilities !== null && capabilities !== undefined
        && (capabilities.sshfs === false || capabilities.fuse === false)
        ? React.createElement(
          'p',
          { style: ERROR_STYLE, role: 'alert' },
          capabilities.sshfs === false
            ? `挂载用的 WSL 发行版里没有 sshfs：先在 Windows 终端执行 wsl -d ${
              (targets.find((item) => item.kind === 'ssh') || {}).distro || 'Ubuntu'
            } -u root -- apt-get install -y sshfs`
            : '挂载用的 WSL 发行版里没有 /dev/fuse（FUSE 不可用）：确认是 WSL2 并安装 fuse3。',
        )
        : null

      const pickerNode = picker === undefined
        ? null
        : React.createElement(
          primitives.Modal,
          {
            open: true,
            onClose: () => { setPicker(undefined) },
            title: `浏览 ${picker.target.label || picker.target.id}`,
            closeLabel: '关闭',
          },
          React.createElement(FolderPicker, {
            target: picker.target,
            openWorkspace: true,
            onCancel: () => { setPicker(undefined) },
            onCreated: (payload) => {
              setPicker(undefined)
              setNotice({
                kind: 'ok',
                text: `工作区已${payload.created === true ? '创建' : '复用'}：${payload.path}`,
              })
            },
          }),
        )

      return React.createElement(
        'div',
        { style: PANEL_STYLE },
        header,
        notice === undefined
          ? null
          : React.createElement(
            'p',
            { style: notice.kind === 'error' ? ERROR_STYLE : NOTE_STYLE, role: notice.kind === 'error' ? 'alert' : 'status' },
            notice.text,
          ),
        React.createElement(
          'div',
          { style: SECTION_STYLE },
          React.createElement(
            'div',
            { style: SECTION_HEAD_STYLE },
            React.createElement('h3', { style: SECTION_TITLE_STYLE }, '目标'),
            React.createElement(
              'button',
              {
                type: 'button',
                style: KIND_BUTTON_STYLE,
                onClick: startAdd,
                disabled: draft !== undefined,
              },
              '新增目标',
            ),
          ),
          list,
        ),
        draft === undefined
          ? null
          : React.createElement(TargetForm, {
            draft,
            busy: saving,
            error: formError,
            onCancel: () => { setDraft(undefined); setFormError(undefined) },
            onChange: (next) => { setDraft(next) },
            onKindChange: (kind) => {
              // Switching kind keeps the name the user already typed; everything
              // else is kind-specific, so it starts from that kind's blank model.
              const next = blankDraft(kind, distros)
              setDraft({ ...next, id: draft.id, label: draft.label })
            },
            onSave: save,
          }),
        pickerNode,
        capabilityWarning,
        React.createElement(
          'p',
          { style: NOTE_STYLE },
          `配置文件：${typeof state.store === 'string' ? state.store : '（未知）'} · `,
          '密码只保存在宿主，不会出现在这个面板里。',
          secretStorage === 'file'
            ? ' 当前宿主没有可用的凭据服务，密码存放在这个插件自己的配置文件里（权限 0600）。'
            : '',
        ),
      )
    }

    // ------------------------------------------------------------------- apply

    function apply(ctx) {
      if (ctx.slots === undefined || ctx.slots === null) {
        console.error('dsh-remote-workspace: this DSH has no slots service; the panel stays unmounted')
        return
      }

      try {
        // Both seats are registered from the innermost callback, the way the
        // shipped panels do it: the rail entry and the panel it opens appear
        // together or not at all.
        ctx.slots.inject('main', () =>
          ctx.slots.inject('sidebar.panellist', () => {
            const stopMain = ctx.slots.register(
              { name: 'main', key: PANEL_ID, inject: () => ({}) },
              RemotePanel,
            )
            const stopIcon = ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '远程配置' },
              RemoteIcon,
            )
            return () => {
              if (typeof stopIcon === 'function') stopIcon()
              if (typeof stopMain === 'function') stopMain()
            }
          }),
        )
      } catch (error) {
        console.error('dsh-remote-workspace: registering the panel failed', error)
      }

      try {
        // The folder-picking holes. Read the registration rules from DSH's own
        // SlotCore, not from intuition: for a `single` slot the entries are sorted
        // by `priority` ASCENDING and `entriesOfSlot` returns the FIRST live one —
        // so the LOWEST number renders, and two registrations at the SAME number
        // throw ("register at a different priority to shadow it (lowest renders)").
        //
        // The shipped OS-dialog occupant registers at the default 0. Anything
        // positive would therefore lose the seat silently (which is exactly why
        // this plugin "did nothing" at priority 10), and 0 itself would throw.
        // A distinct negative number shadows it without colliding with anyone.
        const FLOW_PRIORITY = -100
        // 本地 device: hand the folder choice to DSH's own chooser instead of
        // drawing a second one. This is the same pair of calls the shipped
        // native picker makes — the desktop preload global when the harness runs
        // as an app, `uiWorkspace.pickDirectory()` in the browser.
        const pickLocal = () => {
          const desktop = typeof globalThis !== 'undefined' ? globalThis.__DSH_DIRECTORY_PICKER__ : undefined
          if (desktop !== undefined && desktop !== null && typeof desktop.pick === 'function') {
            return Promise.resolve(desktop.pick())
          }
          const uiWorkspace = ctx.uiWorkspace
          if (uiWorkspace !== undefined && uiWorkspace !== null && typeof uiWorkspace.pickDirectory === 'function') {
            return Promise.resolve(uiWorkspace.pickDirectory())
          }
          return Promise.reject(new Error('这个宿主没有系统目录选择器，请直接填写路径'))
        }
        const flowOptions = { priority: FLOW_PRIORITY, inject: () => ({ pick: pickLocal }) }
        ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
          ctx.slots.inject('conversation.hero.workspace.directoryFlow', () => {
            const stopSidebar = ctx.slots.register(
              { name: 'sidebar.workspaces.directoryFlow', ...flowOptions },
              RemoteDirectoryFlow,
            )
            const stopHero = ctx.slots.register(
              { name: 'conversation.hero.workspace.directoryFlow', ...flowOptions },
              RemoteDirectoryFlow,
            )
            return () => {
              if (typeof stopHero === 'function') stopHero()
              if (typeof stopSidebar === 'function') stopSidebar()
            }
          }),
        )
      } catch (error) {
        console.error('dsh-remote-workspace: registering the directory flow failed', error)
      }
    }

    // `slots` drives every seat; `uiWorkspace` supplies the OS folder chooser for
    // the 本地 device (the shipped native picker declares the same dependency).
    const inject = ['slots', 'uiWorkspace']

    // Test-only surface, mirroring the convention the sibling plugins use.
    // `TargetForm` is exported so the smoke test can render the form with a
    // stub React and read the radio rows — the device-kind/auth-kind mix-up is
    // invisible to a syntax check.
    exports.__internals = { buildDevices, LOCAL_DEVICE_ID, TargetForm }
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})