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
  deleteMcpCredentials,
  deleteMcpServer,
  getMcpConnectionManager,
  getMcpPlaceholderStatus,
  mcpServerPlaceholders,
  renameMcpCredentials,
  saveMcpServer,
  setMcpPlaceholderValues,
  setMcpServerEnabled,
} from '@axiom/core'
import type { McpConnectionManager, McpHttpServerEntry, McpOAuthAuthorization, McpServerEntry } from '@axiom/core'
import { mapMcpServer } from './mapper.js'
import type { McpServerView } from './mapper.js'
import type { McpServerBody } from './schema.js'

export interface McpServiceOptions {
  connections?: McpConnectionManager
}

export const MCP_OAUTH_CALLBACK_PATH = '/api/mcp/oauth/callback'
const SIGN_IN_TTL_MS = 15 * 60_000

export class McpServerNotFoundError extends Error {
  constructor(name: string) {
    super(`MCP server "${name}" not found`)
  }
}

export class McpSignInError extends Error {}

export class McpSignInNotFoundError extends Error {
  constructor() {
    super('Sign-in session not found or expired')
  }
}

interface SignInSession {
  server: string
  owner: string
  redirectUrl: string
  authorization: McpOAuthAuthorization
  status: 'pending' | 'completed' | 'error'
  error?: string
  createdAt: number
}

export type McpSignInStartResult =
  | { status: 'completed'; server: McpServerView }
  | { status: 'pending'; loginId: string; authUrl: string; usesCallback: boolean }

export type McpSignInStatus =
  | { status: 'pending' }
  | { status: 'error'; error: string }
  | { status: 'completed'; server: McpServerView }

/** Axiom's own callback route when the browser reaches it over HTTPS or on localhost, otherwise null. */
export function mcpOAuthCallbackUrl(origin: string | null): string | null {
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
          signedIn: hasMcpOAuthTokens(server.name),
          clientId: server.oauth?.clientId ?? null,
          scope: server.oauth?.scope ?? null,
          hasClientSecret: !!loadMcpOAuthClientSecret(server.name),
        }
      : null
    return mapMcpServer(server, connections().getConnectionInfo(server.name, MCP_GLOBAL_OWNER), getMcpPlaceholderStatus(server), oauth)
  }

  function findOAuthServer(name: string): McpHttpServerEntry {
    const server = find(name)
    if (!mcpServerUsesOAuth(server)) {
      throw new McpServerConfigError(`Server "${name}" does not use OAuth (only HTTP servers without an Authorization header do)`, 'invalid')
    }
    return server
  }

  function signInOptions(session: Pick<SignInSession, 'server' | 'owner' | 'redirectUrl'>) {
    return {
      server: findOAuthServer(session.server),
      store: createMcpOAuthStore(session.server, session.owner),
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

  return {
    listServers(): McpServerView[] {
      return connections().getServers().map(toView)
    },

    async createServer(body: McpServerBody): Promise<McpServerView> {
      const { name, oauthClientSecret: _secret, ...input } = body
      saveMcpServer(name, input)
      saveClientSecret(name, body)
      await connections().reload()
      return toView(find(name))
    },

    async updateServer(previousName: string, body: McpServerBody): Promise<McpServerView> {
      const { name, oauthClientSecret: _secret, ...input } = body
      saveMcpServer(name, input, { previousName })
      renameMcpCredentials(previousName, name)
      saveClientSecret(name, body)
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
      deleteMcpCredentials(name)
      await connections().reload()
    },

    async setCredentials(name: string, values: Record<string, string | null>): Promise<McpServerView> {
      const server = find(name)
      const known = new Set(mcpServerPlaceholders(server))
      const unknown = Object.keys(values).find(key => values[key] !== null && !known.has(key))
      if (unknown) throw new McpServerConfigError(`Server "${name}" has no placeholder \${${unknown}}`, 'invalid')
      setMcpPlaceholderValues(name, values)
      await connections().reload()
      return toView(find(name))
    },

    /** `origin` is the origin the browser reached Axiom on; it picks the redirect target. */
    async startSignIn(name: string, origin: string | null): Promise<McpSignInStartResult> {
      pruneSignInSessions()
      const owner = MCP_GLOBAL_OWNER
      const callbackUrl = mcpOAuthCallbackUrl(origin)
      const redirectUrl = callbackUrl ?? MCP_OAUTH_LOOPBACK_REDIRECT_URL
      const base = { server: name, owner, redirectUrl }
      let start
      try {
        start = await startMcpOAuthSignIn({ ...signInOptions(base), challenge: connections().getSignInChallenge(name, owner) })
      } catch (err) {
        if (err instanceof McpServerConfigError || err instanceof McpServerNotFoundError) throw err
        throw new McpSignInError(`Sign-in failed: ${(err as Error).message}`)
      }
      if (start.kind === 'authorized') {
        await connections().reconnect(name, owner)
        return { status: 'completed', server: toView(find(name)) }
      }
      for (const [id, session] of signInSessions) {
        if (session.server === name && session.owner === owner) signInSessions.delete(id)
      }
      const loginId = crypto.randomUUID()
      signInSessions.set(loginId, { ...base, authorization: start, status: 'pending', createdAt: Date.now() })
      return { status: 'pending', loginId, authUrl: start.authorizationUrl, usesCallback: callbackUrl !== null }
    },

    getSignInStatus(loginId: string): McpSignInStatus {
      const session = signInSessions.get(loginId)
      if (!session) throw new McpSignInNotFoundError()
      if (session.status === 'pending') return { status: 'pending' }
      signInSessions.delete(loginId)
      if (session.status === 'error') return { status: 'error', error: session.error ?? 'Sign-in failed' }
      return { status: 'completed', server: toView(find(session.server)) }
    },

    /** Completes a sign-in with the URL the admin pasted from the browser address bar. */
    async completeSignIn(name: string, loginId: string, pastedUrl: string): Promise<McpServerView> {
      const session = signInSessions.get(loginId)
      if (!session || session.server !== name || session.status !== 'pending') throw new McpSignInNotFoundError()
      let response
      try {
        response = mcpOAuthResponseFromUrl(pastedUrl, session.authorization)
      } catch (err) {
        throw new McpServerConfigError(`The pasted URL does not belong to this sign-in: ${(err as Error).message}`, 'invalid')
      }
      await finishSignIn(session, response)
      signInSessions.delete(loginId)
      return toView(find(name))
    },

    /** The browser redirect to Axiom's callback route; `pathAndQuery` is the request's original URL. */
    async handleCallback(pathAndQuery: string): Promise<void> {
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
      deleteMcpOAuthState(name)
      for (const [id, session] of signInSessions) {
        if (session.server === name && session.owner === MCP_GLOBAL_OWNER) signInSessions.delete(id)
      }
      await connections().reconnect(name, MCP_GLOBAL_OWNER)
      return toView(find(name))
    },
  }
}

export { McpServerConfigError }
export type McpService = ReturnType<typeof createMcpService>
