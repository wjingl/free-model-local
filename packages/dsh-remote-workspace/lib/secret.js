// Password custody for 远程配置.
//
// A target's SSH password is the one piece of state that must not sit in the
// plugin's own JSON if anything better exists. DSH ships a credential provider
// (`@deepseek-ai/dsh-credentials-local`, writing `~/.dsh/.credentials.yaml` at
// mode 0600) exposed as `ctx.credentials`; when it is mounted this module puts
// the password THERE and the target record keeps only `hasPassword`.
//
// The seam is optional: `ctx.inject(['credentials'], …)` only runs when a
// provider is active, so a bare host keeps working. In that case the password
// falls back into the target store — which lib/store.js writes at 0600 — and the
// panel says so explicitly rather than pretending the secret is protected.
//
// References use the environment-variable grammar the credentials service
// validates (`/^[A-Za-z_][A-Za-z0-9_]*$/`), derived from the target id so no
// extra field has to be persisted (and an id never changes on edit).

/** The credentials-service reference that holds one target's password. */
export function passwordRefFor(targetId) {
  const normalized = String(targetId).toUpperCase().replace(/[^A-Z0-9]/g, '_')
  return `DSH_REMOTE_PW_${normalized}`
}

/** Where a password ended up, as reported to the panel. */
export const SECRET_SCOPE = {
  credentials: 'credentials',
  file: 'file',
}

/**
 * Read one target's password, preferring the credentials provider.
 * @param {object|undefined} credentials - `ctx.credentials`, when a provider is mounted.
 * @param {object} target - the stored target (its `password` is the fallback copy).
 * @returns {Promise<string>} the password, or '' when none is stored.
 */
export async function resolvePassword(credentials, target) {
  const ref = passwordRefFor(target.id)
  if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(ref)
      // Providers answer `{ value, source }`; tolerate a bare string so a
      // different provider implementation cannot silently blank the password.
      const value = resolved !== null && typeof resolved === 'object' ? resolved.value : resolved
      if (typeof value === 'string' && value !== '') return value
    } catch {
      // A provider that cannot answer (locked file, orphaned ref) must not make
      // mounting impossible: fall through to the file copy.
    }
  }
  return typeof target.password === 'string' ? target.password : ''
}

/**
 * Persist one password where the host can protect it best.
 * @param {object|undefined} credentials - `ctx.credentials`, when mounted.
 * @param {string} targetId - owning target.
 * @param {string} password - the plaintext to store.
 * @returns {Promise<{scope: string, password: string}>} scope (`credentials` or
 *   `file`) and the copy the caller should keep in the target record ('' when the
 *   provider owns it).
 */
export async function storePassword(credentials, targetId, password) {
  const ref = passwordRefFor(targetId)
  if (credentials !== undefined && credentials !== null && typeof credentials.set === 'function') {
    try {
      await credentials.set(ref, password)
      return { scope: SECRET_SCOPE.credentials, password: '' }
    } catch {
      // Fall through: a broken provider must not lose the password the user
      // just typed.
    }
  }
  return { scope: SECRET_SCOPE.file, password }
}

/** Drop one target's stored password (best effort; a missing ref is fine). */
export async function forgetPassword(credentials, targetId) {
  if (credentials === undefined || credentials === null || typeof credentials.unset !== 'function') return
  try {
    await credentials.unset(passwordRefFor(targetId))
  } catch {
    // Nothing to clean up, or the provider is read-only. Deleting the target is
    // still correct, so this stays silent.
  }
}

/**
 * Describe, for the panel, where this target's password lives.
 * @param {object} target
 * @returns {string} '' when the target holds no password at all.
 */
export function secretScopeOf(target) {
  if (target === undefined || target === null) return ''
  if (typeof target.secret === 'string' && target.secret !== '') return target.secret
  return typeof target.password === 'string' && target.password !== '' ? SECRET_SCOPE.file : ''
}
