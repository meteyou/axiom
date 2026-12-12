import crypto from 'node:crypto'
import {
  MCP_GLOBAL_OWNER,
  MCP_OAUTH_LOOPBACK_REDIRECT_URL,
  completeMcpOAuthSignIn,
  createMcpOAuthStore,
  deleteMcpOAuthState,
  hasMcpOAuthTokens,
  loadMcpOAuthClientSecret,
  mcpOAuthResponseFromUrl,
  mcpServerUsesOAuth,
  setMcpOAuthClientSecret,
  startMcpOAuthSignIn,
  McpServerConfigError,
  McpCredentialUnreadableError,
  canonicalMcpUrl,
  countMcpOwnCredentials,
  deleteMcpCredentials,
  deleteMcpCredentialsEverywhere,
  deleteMcpOAuthStateEverywhere,
  deleteMcpPersonalCredentialsEverywhere,
  deleteMcpServer,
  getMcpConnectionManager,
  getMcpPlaceholderStatus,
  loadMcpPlaceholderValues,
  mcpServerPlaceholders,
  renameMcpCredentialsEverywhere,
  saveMcpServer,
  setMcpPlaceholderValues,
  setMcpServerEnabled,
  mcpCallerFor,
  mcpCredentialMode,
  mcpUserCredentialStoreOptions,
  resolveMcpCredential,
} from '@axiom/core'
import type { McpCredentialStoreOptions, UserScope } from '@axiom/core'
import type { McpConnectionInfo, McpConnectionManager, McpHttpServerEntry, McpOAuthAuthorization, McpServerEntry } from '@axiom/core'
import { mapMcpServer, mapMcpTool, mapMcpUserServer } from './mapper.js'
import type { McpCredentialSource, McpServerView, McpUserServerView } from './mapper.js'
import { parseMcpServerBody } from './schema.js'
import type { McpImportBody, McpServerBody, McpTestBody } from './schema.js'

export interface McpServiceOptions {
  connections?: McpConnectionManager
}

const MCP_OAUTH_CALLBACK_PATH = '/api/mcp/oauth/callback'
const SIGN_IN_TTL_MS = 15 * 60_000

type McpImportStatus = 'create' | 'replace' | 'exists' | 'invalid'

interface McpImportResult {
  name: string
  kind: 'stdio' | 'http' | null
  /** In a dry run `create`/`replace` mean "would be"; otherwise the entry was written. */
  status: McpImportStatus
  error: string | null
  placeholders: string[]
}

export class McpServerNotFoundError extends Error {
  constructor(name: string) {
    super(`MCP server "${name}" not found`)
  }
}

export class McpSignInError extends Error {}

export class McpOwnCredentialRefusedError extends Error {
  constructor(name: string) {
    super(`MCP server "${name}" uses one credential for everyone; users cannot set their own`)
  }
}

export class McpSignInNotFoundError extends Error {
  constructor() {
    super('Sign-in session not found or expired')
  }
}

interface SignInSession {
  server: string
  owner: string
  store: McpCredentialStoreOptions
  /** The user signing in with their own account; null for the instance sign-in. */
  user: UserScope | null
  redirectUrl: string
  authorization: McpOAuthAuthorization
  status: 'pending' | 'completed' | 'error'
  error?: string
  createdAt: number
}

type McpSignInStartResult =
  | { status: 'completed'; server: McpServerView }
  | { status: 'pending'; loginId: string; authUrl: string; usesCallback: boolean }

type McpSignInStatus =
  | { status: 'pending' }
  | { status: 'error'; error: string }
  | { status: 'completed'; server: McpServerView }

type McpUserSignInStartResult =
  | { status: 'completed'; server: McpUserServerView }
  | { status: 'pending'; loginId: string; authUrl: string; usesCallback: boolean }

type McpUserSignInStatus =
  | { status: 'pending' }
  | { status: 'error'; error: string }
  | { status: 'completed'; server: McpUserServerView }

/** Axiom's own callback route when the browser reaches it over HTTPS or on localhost, otherwise null. */
function mcpOAuthCallbackUrl(origin: string | null): string | null {
  if (!origin) return null
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return null
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null
  return `${url.origin}${MCP_OAUTH_CALLBACK_PATH}`
}

const signInSessions = new Map<string, SignInSession>()

function pruneSignInSessions(): void {
  const now = Date.now()
  for (const [id, session] of signInSessions) {
    if (now - session.createdAt > SIGN_IN_TTL_MS) signInSessions.delete(id)
  }
}

export function createMcpService(options: McpServiceOptions = {}) {
  const connections = () => options.connections ?? getMcpConnectionManager()

  function toView(server: McpServerEntry): McpServerView {
    const oauth = mcpServerUsesOAuth(server)
      ? {
          signedIn: hasMcpOAuthTokens(server),
          clientId: server.oauth?.clientId ?? null,
          scope: server.oauth?.scope ?? null,
          hasClientSecret: !!loadMcpOAuthClientSecret(server.name),
        }
      : null
    const mode = mcpCredentialMode(server)
    const ownCredentialCount = mode === 'shared' ? null : countMcpOwnCredentials(server)
    const info = mode === 'per_user'
      ? connections().getPerUserConnectionInfo(server.name)
      : connections().getConnectionInfo(server.name, MCP_GLOBAL_OWNER)
    return mapMcpServer(server, info, getMcpPlaceholderStatus(server), oauth, ownCredentialCount)
  }

  function acceptsOwnCredential(server: McpServerEntry): boolean {
    return mcpCredentialMode(server) !== 'shared' && mcpServerPlaceholders(server).length > 0
  }

  function acceptsOwnSignIn(server: McpServerEntry): boolean {
    return mcpCredentialMode(server) !== 'shared' && mcpServerUsesOAuth(server)
  }

  /** Source and state come from the same credential resolution the runtime uses. */
  function toUserView(server: McpServerEntry, user: UserScope): McpUserServerView {
    const caller = mcpCallerFor(user)
    const store = mcpUserCredentialStoreOptions(user.paths)
    const placeholders = acceptsOwnCredential(server) ? getMcpPlaceholderStatus(server, store) : []
    const oauth = acceptsOwnSignIn(server) ? { signedIn: hasMcpOAuthTokens(server as McpHttpServerEntry, store) } : null
    let resolved: ReturnType<typeof resolveMcpCredential>
    let info: McpConnectionInfo
    try {
      resolved = resolveMcpCredential(server, caller)
      info = connections().getConnectionInfo(server.name, caller)
    } catch (err) {
      if (!(err instanceof McpCredentialUnreadableError)) throw err
      return mapMcpUserServer(server, { server: server.name, owner: caller, state: 'failed', error: err.message, tools: [] }, placeholders, 'none', oauth)
    }
    const source: McpCredentialSource = !resolved.complete ? 'none' : resolved.owner === caller ? 'own' : 'shared'
    const needsOwnSignIn = !resolved.complete
      && mcpCredentialMode(server) === 'per_user'
      && mcpServerUsesOAuth(server)
      && mcpServerPlaceholders(server).length === 0
    const view = needsOwnSignIn ? { ...info, state: 'needs_sign_in' as const, error: undefined, tools: [] } : info
    return mapMcpUserServer(server, view, placeholders, source, oauth)
  }

  /** Drops credentials that no longer fit a replaced entry: OAuth state of another URL, personal credentials of a now shared server. */
  function reconcileCredentials(name: string, previous: McpServerEntry | undefined, entry: McpServerEntry): void {
    const previousUrl = previous?.kind === 'http' ? canonicalMcpUrl(previous.url) : null
    if (previousUrl !== null && (entry.kind !== 'http' || canonicalMcpUrl(entry.url) !== previousUrl)) deleteMcpOAuthStateEverywhere(name)
    if (previous && mcpCredentialMode(entry) === 'shared' && mcpCredentialMode(previous) !== 'shared') deleteMcpPersonalCredentialsEverywhere(name)
  }

  function checkPlaceholderNames(entry: McpServerEntry, values: Record<string, string | null>): void {
    const known = new Set(mcpServerPlaceholders(entry))
    const unknown = Object.keys(values).find(key => values[key] !== null && !known.has(key))
    if (unknown) throw new McpServerConfigError(`Server "${entry.name}" has no placeholder \${${unknown}}`, 'invalid')
  }

  function saveCredentials(name: string, values: Record<string, string | null>): void {
    if (Object.keys(values).length > 0) setMcpPlaceholderValues(name, values)
  }

  function findOwnSignInServer(name: string): McpHttpServerEntry {
    const server = findVisible(name)
    if (!acceptsOwnSignIn(server)) {
      if (mcpServerUsesOAuth(server)) throw new McpOwnCredentialRefusedError(name)
      findOAuthServer(name)
    }
    return server as McpHttpServerEntry
  }

  function findVisible(name: string): McpServerEntry {
    const server = find(name)
    if (!server.enabled) throw new McpServerNotFoundError(name)
    return server
  }

  function findOAuthServer(name: string): McpHttpServerEntry {
    const server = find(name)
    if (!mcpServerUsesOAuth(server)) {
      throw new McpServerConfigError(`Server "${name}" does not use OAuth (only HTTP servers without an Authorization header do)`, 'invalid')
    }
    return server
  }

  function signInOptions(session: Pick<SignInSession, 'server' | 'owner' | 'store' | 'redirectUrl'>) {
    const server = findOAuthServer(session.server)
    return {
      server,
      store: createMcpOAuthStore(server, session.owner, session.store),
      redirectUrl: session.redirectUrl,
    }
  }

  function saveClientSecret(name: string, body: McpServerBody): void {
    if (body.kind !== 'http' || !('oauthClientSecret' in body) || body.oauthClientSecret === undefined) return
    setMcpOAuthClientSecret(name, body.oauthClientSecret)
  }

  async function finishSignIn(session: SignInSession, response: ReturnType<typeof mcpOAuthResponseFromUrl>): Promise<void> {
    try {
      await completeMcpOAuthSignIn({ ...signInOptions(session), authorization: session.authorization, response })
    } catch (err) {
      session.status = 'error'
      session.error = (err as Error).message
      throw new McpSignInError(`Sign-in failed: ${session.error}`)
    }
    session.status = 'completed'
    await connections().reconnect(session.server, session.owner)
  }

  function find(name: string): McpServerEntry {
    const server = connections().getServers().find(entry => entry.name === name)
    if (!server) throw new McpServerNotFoundError(name)
    return server
  }

  function dropSessions(name: string, owner: string): void {
    for (const [id, session] of signInSessions) {
      if (session.server === name && session.owner === owner) signInSessions.delete(id)
    }
  }

  /** `origin` is the origin the browser reached Axiom on; it picks the redirect target. */
  async function beginSignIn(name: string, origin: string | null, user: UserScope | null) {
    pruneSignInSessions()
    const owner = user ? mcpCallerFor(user) : MCP_GLOBAL_OWNER
    const store = user ? mcpUserCredentialStoreOptions(user.paths) : {}
    const callbackUrl = mcpOAuthCallbackUrl(origin)
    const redirectUrl = callbackUrl ?? MCP_OAUTH_LOOPBACK_REDIRECT_URL
    const base = { server: name, owner, store, user, redirectUrl }
    let start
    try {
      start = await startMcpOAuthSignIn({ ...signInOptions(base), challenge: connections().getSignInChallenge(name, owner) })
    } catch (err) {
      if (err instanceof McpServerConfigError || err instanceof McpServerNotFoundError) throw err
      throw new McpSignInError(`Sign-in failed: ${(err as Error).message}`)
    }
    if (start.kind === 'authorized') {
      await connections().reconnect(name, owner)
      return { status: 'completed' as const }
    }
    dropSessions(name, owner)
    const loginId = crypto.randomUUID()
    signInSessions.set(loginId, { ...base, authorization: start, status: 'pending', createdAt: Date.now() })
    return { status: 'pending' as const, loginId, authUrl: start.authorizationUrl, usesCallback: callbackUrl !== null }
  }

  function takeSignInStatus(loginId: string, userId: number | null): { status: 'pending' } | { status: 'error'; error: string } | { status: 'completed'; session: SignInSession } {
    pruneSignInSessions()
    const session = signInSessions.get(loginId)
    if (!session || (session.user?.id ?? null) !== userId) throw new McpSignInNotFoundError()
    if (session.status === 'pending') return { status: 'pending' }
    signInSessions.delete(loginId)
    if (session.status === 'error') return { status: 'error', error: session.error ?? 'Sign-in failed' }
    return { status: 'completed', session }
  }

  async function completePasted(name: string, loginId: string, pastedUrl: string, userId: number | null): Promise<void> {
    pruneSignInSessions()
    const session = signInSessions.get(loginId)
    if (!session || session.server !== name || session.status !== 'pending' || (session.user?.id ?? null) !== userId) {
      throw new McpSignInNotFoundError()
    }
    let response
    try {
      response = mcpOAuthResponseFromUrl(pastedUrl, session.authorization)
    } catch (err) {
      throw new McpServerConfigError(`The pasted URL does not belong to this sign-in: ${(err as Error).message}`, 'invalid')
    }
    await finishSignIn(session, response)
    signInSessions.delete(loginId)
  }

  /** Writes (or, in a dry run, checks) each snippet entry; `written` collects what reached the config file. */
  function importEntries(
    entries: McpImportBody['entries'],
    replace: string[],
    dryRun: boolean,
    results: McpImportResult[],
    written: McpServerBody[],
  ): void {
    const namespaces = new Map<string, string>()
    for (const [rawName, raw] of Object.entries(entries)) {
      const invalid = (error: string, kind: McpImportResult['kind'] = null) =>
        results.push({ name: rawName, kind, status: 'invalid', error, placeholders: [] })
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        invalid('The entry must be an object')
        continue
      }
      const rawEntry = raw as Record<string, unknown>
      const parsed = parseMcpServerBody({ ...rawEntry, name: rawName })
      if (!parsed.ok) {
        invalid(parsed.error)
        continue
      }
      const body = parsed.value
      const { name, oauthClientSecret: _secret, ...input } = body
      const namespace = name.replace(/-/g, '_')
      const sibling = namespaces.get(namespace)
      if (sibling !== undefined) {
        invalid(`The name clashes with "${sibling}" in the snippet: names may not differ only in "-" and "_"`, body.kind ?? 'stdio')
        continue
      }
      namespaces.set(namespace, name)

      const { oauth: rawOAuth, ...rest } = rawEntry
      const baseEntry: Record<string, unknown> = rawOAuth && typeof rawOAuth === 'object' && !Array.isArray(rawOAuth)
        ? { ...rest, oauth: { ...rawOAuth as Record<string, unknown> } }
        : rest
      delete (baseEntry.oauth as Record<string, unknown> | undefined)?.clientSecret
      const save = (previousName?: string) => saveMcpServer(name, input, { previousName, baseEntry, dryRun })
      let status: McpImportStatus = 'create'
      let entry: McpServerEntry
      try {
        try {
          entry = save()
        } catch (err) {
          if (!(err instanceof McpServerConfigError) || err.code !== 'conflict') throw err
          const exists = (() => {
            try {
              saveMcpServer(name, input, { previousName: name, baseEntry, dryRun: true })
              return true
            } catch (inner) {
              if (inner instanceof McpServerConfigError) return false
              throw inner
            }
          })()
          if (!exists) throw err
          if (!replace.includes(name)) {
            results.push({ name, kind: body.kind ?? 'stdio', status: 'exists', error: `An MCP server named "${name}" already exists`, placeholders: [] })
            continue
          }
          status = 'replace'
          const previous = connections().getServers().find(server => server.name === name)
          entry = save(name)
          if (!dryRun) {
            written.push(body)
            reconcileCredentials(name, previous, entry)
          }
        }
      } catch (err) {
        if (!(err instanceof McpServerConfigError)) throw err
        invalid(err.message, body.kind ?? 'stdio')
        continue
      }
      if (!dryRun && status === 'create') written.push(body)
      results.push({ name, kind: entry.kind, status, error: null, placeholders: mcpServerPlaceholders(entry) })
    }
  }

  return {
    listUserServers(user: UserScope): McpUserServerView[] {
      return connections().getEnabledServers().map(server => toUserView(server, user))
    },

    async setUserCredentials(user: UserScope, name: string, values: Record<string, string | null>): Promise<McpUserServerView> {
      const server = findVisible(name)
      if (!acceptsOwnCredential(server)) throw new McpOwnCredentialRefusedError(name)
      const known = new Set(mcpServerPlaceholders(server))
      const unknown = Object.keys(values).find(key => !known.has(key))
      if (unknown) throw new McpServerConfigError(`Server "${name}" has no placeholder \${${unknown}}`, 'invalid')
      setMcpPlaceholderValues(name, values, mcpUserCredentialStoreOptions(user.paths))
      await connections().reload()
      return toUserView(findVisible(name), user)
    },

    async clearUserCredentials(user: UserScope, name: string): Promise<McpUserServerView> {
      const server = findVisible(name)
      if (!acceptsOwnCredential(server)) throw new McpOwnCredentialRefusedError(name)
      deleteMcpCredentials(name, mcpUserCredentialStoreOptions(user.paths))
      await connections().reload()
      return toUserView(findVisible(name), user)
    },

    listServers(): McpServerView[] {
      return connections().getServers().map(toView)
    },

    async createServer(body: McpServerBody, credentials: Record<string, string | null> = {}): Promise<McpServerView> {
      const { name, oauthClientSecret: _secret, ...input } = body
      checkPlaceholderNames(saveMcpServer(name, input, { dryRun: true }), credentials)
      saveMcpServer(name, input)
      saveClientSecret(name, body)
      saveCredentials(name, credentials)
      await connections().reload()
      return toView(find(name))
    },

    /**
     * Connects the form's values once on a temporary connection; nothing is saved.
     * A `per_user` server has no shared credential, so it is tested with the admin's own.
     */
    async testServer({ server: body, previousName, credentials }: McpTestBody, admin: UserScope | null) {
      const { name, oauthClientSecret: _secret, ...input } = body
      const entry = saveMcpServer(name, input, { previousName, dryRun: true })
      const ownCredential = mcpCredentialMode(entry) === 'per_user' && admin !== null
      const store = ownCredential ? mcpUserCredentialStoreOptions(admin.paths) : {}
      const owner = ownCredential ? mcpCallerFor(admin) : MCP_GLOBAL_OWNER
      const values: Record<string, string> = previousName ? { ...loadMcpPlaceholderValues(previousName, store) } : {}
      for (const [key, value] of Object.entries(credentials)) {
        if (value === null) delete values[key]
        else values[key] = value
      }
      const result = await connections().test(entry, values, owner)
      if (!result.ok) return { ok: false as const, error: result.error, stderrTail: result.stderrTail ?? null }
      return {
        ok: true as const,
        toolCount: result.tools.filter(tool => !mapMcpTool(tool, entry.hiddenTools).hidden).length,
        tools: result.tools.map(tool => mapMcpTool(tool, entry.hiddenTools)),
        instructions: result.instructions ?? null,
      }
    },

    async importServers({ entries, replace, dryRun }: McpImportBody): Promise<McpImportResult[]> {
      const results: McpImportResult[] = []
      const written: McpServerBody[] = []
      try {
        importEntries(entries, replace, dryRun, results, written)
      } finally {
        for (const body of written) saveClientSecret(body.name, body)
        if (written.length > 0) await connections().reload()
      }
      return results
    },

    async updateServer(previousName: string, body: McpServerBody, credentials: Record<string, string | null> = {}): Promise<McpServerView> {
      const { name, oauthClientSecret: _secret, ...input } = body
      const previous = connections().getServers().find(entry => entry.name === previousName)
      checkPlaceholderNames(saveMcpServer(name, input, { previousName, dryRun: true }), credentials)
      const entry = saveMcpServer(name, input, { previousName })
      renameMcpCredentialsEverywhere(previousName, name)
      reconcileCredentials(name, previous, entry)
      saveClientSecret(name, body)
      saveCredentials(name, credentials)
      await connections().reload()
      return toView(find(name))
    },

    async setEnabled(name: string, enabled: boolean): Promise<McpServerView> {
      setMcpServerEnabled(name, enabled)
      await connections().reload()
      return toView(find(name))
    },

    async deleteServer(name: string): Promise<void> {
      deleteMcpServer(name)
      deleteMcpCredentialsEverywhere(name)
      await connections().reload()
    },

    async setCredentials(name: string, values: Record<string, string | null>): Promise<McpServerView> {
      checkPlaceholderNames(find(name), values)
      setMcpPlaceholderValues(name, values)
      await connections().reload()
      return toView(find(name))
    },

    async startUserSignIn(user: UserScope, name: string, origin: string | null): Promise<McpUserSignInStartResult> {
      findOwnSignInServer(name)
      const start = await beginSignIn(name, origin, user)
      return start.status === 'completed' ? { status: 'completed', server: toUserView(findVisible(name), user) } : start
    },

    getUserSignInStatus(user: UserScope, loginId: string): McpUserSignInStatus {
      const result = takeSignInStatus(loginId, user.id)
      return result.status === 'completed' ? { status: 'completed', server: toUserView(findVisible(result.session.server), user) } : result
    },

    async completeUserSignIn(user: UserScope, name: string, loginId: string, pastedUrl: string): Promise<McpUserServerView> {
      findOwnSignInServer(name)
      await completePasted(name, loginId, pastedUrl, user.id)
      return toUserView(findVisible(name), user)
    },

    async userSignOut(user: UserScope, name: string): Promise<McpUserServerView> {
      findOwnSignInServer(name)
      const owner = mcpCallerFor(user)
      await deleteMcpOAuthState(name, owner, mcpUserCredentialStoreOptions(user.paths))
      dropSessions(name, owner)
      await connections().reconnect(name, owner)
      return toUserView(findVisible(name), user)
    },

    async startSignIn(name: string, origin: string | null): Promise<McpSignInStartResult> {
      const start = await beginSignIn(name, origin, null)
      return start.status === 'completed' ? { status: 'completed', server: toView(find(name)) } : start
    },

    getSignInStatus(loginId: string): McpSignInStatus {
      const result = takeSignInStatus(loginId, null)
      return result.status === 'completed' ? { status: 'completed', server: toView(find(result.session.server)) } : result
    },

    /** Completes a sign-in with the URL the admin pasted from the browser address bar. */
    async completeSignIn(name: string, loginId: string, pastedUrl: string): Promise<McpServerView> {
      await completePasted(name, loginId, pastedUrl, null)
      return toView(find(name))
    },

    /** The browser redirect to Axiom's callback route; `pathAndQuery` is the request's original URL. */
    async handleCallback(pathAndQuery: string): Promise<void> {
      pruneSignInSessions()
      const state = new URL(pathAndQuery, 'http://callback.invalid').searchParams.get('state')
      const session = [...signInSessions.values()].find(entry => entry.status === 'pending' && entry.authorization.state === state)
      if (!session) throw new McpSignInNotFoundError()
      let response
      try {
        response = mcpOAuthResponseFromUrl(new URL(pathAndQuery, session.redirectUrl).href, session.authorization)
      } catch (err) {
        session.status = 'error'
        session.error = (err as Error).message
        throw new McpSignInError(session.error)
      }
      await finishSignIn(session, response)
    },

    async signOut(name: string): Promise<McpServerView> {
      findOAuthServer(name)
      await deleteMcpOAuthState(name, MCP_GLOBAL_OWNER)
      dropSessions(name, MCP_GLOBAL_OWNER)
      await connections().reconnect(name, MCP_GLOBAL_OWNER)
      return toView(find(name))
    },
  }
}

export { McpServerConfigError }
export type McpService = ReturnType<typeof createMcpService>
