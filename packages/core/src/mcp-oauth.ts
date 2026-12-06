import { completeMcpSignIn, responseFromRedirectUrl, startMcpSignIn } from '@earendil-works/pi-mcp/oauth'
import type {
  McpAuthorizationResponse,
  McpOAuthServerStore,
  McpOAuthSettings,
  McpOAuthState,
  McpSignInRedirect,
  McpSignInStart,
  OAuthChallenge,
} from '@earendil-works/pi-mcp/oauth'
import type { McpHttpServerEntry } from './mcp-config.js'
import { loadMcpOAuthClientSecret, loadMcpOAuthStateJson, saveMcpOAuthStateJson } from './mcp-credential-store.js'
import type { McpCredentialStoreOptions } from './mcp-credential-store.js'

export const MCP_OAUTH_CLIENT_NAME = 'Axiom'

const refreshLocks = new Map<string, Promise<unknown>>()

/** Serializes token refreshes per (server, owner) in this process; rotating refresh tokens break on parallel refreshes. */
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = refreshLocks.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(fn)
  const tail = run.catch(() => undefined)
  refreshLocks.set(key, tail)
  void tail.then(() => {
    if (refreshLocks.get(key) === tail) refreshLocks.delete(key)
  })
  return run
}

/** OAuth state of one server for one credential owner, encrypted in the owner's credential store. */
export function createMcpOAuthStore(server: string, lockKey: string, options: McpCredentialStoreOptions = {}): McpOAuthServerStore {
  return {
    load(): McpOAuthState | undefined {
      const json = loadMcpOAuthStateJson(server, options)
      if (!json) return undefined
      try {
        return JSON.parse(json) as McpOAuthState
      } catch {
        return undefined
      }
    },
    save(state: McpOAuthState): void {
      saveMcpOAuthStateJson(server, JSON.stringify(state), options)
    },
    withRefreshLock: fn => withLock(`${server}\0${lockKey}`, fn),
  }
}

export function hasMcpOAuthTokens(server: string, options: McpCredentialStoreOptions = {}): boolean {
  const json = loadMcpOAuthStateJson(server, options)
  if (!json) return false
  try {
    return !!(JSON.parse(json) as McpOAuthState).tokens?.access_token
  } catch {
    return false
  }
}

export function deleteMcpOAuthState(server: string, options: McpCredentialStoreOptions = {}): void {
  saveMcpOAuthStateJson(server, null, options)
}

/** Client settings: a pre-registered client when configured, otherwise dynamic registration as "Axiom". */
export function mcpOAuthSettings(server: McpHttpServerEntry, options: McpCredentialStoreOptions = {}): McpOAuthSettings {
  const clientId = server.oauth?.clientId
  const clientSecret = clientId ? loadMcpOAuthClientSecret(server.name, options) : undefined
  return {
    clientRegistration: 'dcr',
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(server.oauth?.scope ? { scope: server.oauth.scope } : {}),
  }
}

/** Loopback redirect for instances the browser reaches over plain HTTP; the user pastes the redirected URL. */
export const MCP_OAUTH_LOOPBACK_REDIRECT_URL = 'http://127.0.0.1/callback'

export type McpOAuthAuthorization = McpSignInRedirect
export type McpOAuthSignInStart = McpSignInStart

export interface McpOAuthSignInOptions {
  server: McpHttpServerEntry
  store: McpOAuthServerStore
  redirectUrl: string
  challenge?: OAuthChallenge
}

function signInOptions(options: McpOAuthSignInOptions) {
  return {
    serverUrl: options.server.url,
    store: options.store,
    settings: mcpOAuthSettings(options.server),
    clientName: MCP_OAUTH_CLIENT_NAME,
    redirectUrl: options.redirectUrl,
    ...(options.challenge ? { challenge: options.challenge } : {}),
  }
}

/** First half: refreshes stored tokens when possible (`authorized`), else returns the authorization URL. */
export function startMcpOAuthSignIn(options: McpOAuthSignInOptions): Promise<McpSignInStart> {
  return startMcpSignIn(signInOptions(options))
}

/** The authorization response in a redirected URL; throws when its path or `state` does not match the sign-in. */
export function mcpOAuthResponseFromUrl(url: string, authorization: McpSignInRedirect): McpAuthorizationResponse {
  return responseFromRedirectUrl(url, authorization)
}

/** Second half: exchanges the authorization code and saves the tokens in the store. */
export function completeMcpOAuthSignIn(
  options: McpOAuthSignInOptions & { authorization: McpSignInRedirect; response: McpAuthorizationResponse },
): Promise<void> {
  return completeMcpSignIn({ ...signInOptions(options), authorization: options.authorization, response: options.response })
}
