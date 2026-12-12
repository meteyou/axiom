import type { Response } from 'express'
import type { AuthenticatedRequest } from '../../../auth.js'
import type { Request } from 'express'
import { parseCredentialBody, parseMcpImportBody, parseEnabledBody, parseMcpServerSaveBody, parseMcpTestBody, parseSignInCompleteBody } from './schema.js'
import { resolveUserScope } from '@axiom/core'
import type { Database, UserScope } from '@axiom/core'
import { McpOwnCredentialRefusedError, McpServerConfigError, McpServerNotFoundError, McpSignInError, McpSignInNotFoundError } from './service.js'
import type { McpService } from './service.js'

const CONFIG_ERROR_STATUS: Record<McpServerConfigError['code'], number> = {
  invalid: 400,
  conflict: 409,
  not_found: 404,
}

function handleError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof McpServerConfigError) {
    res.status(CONFIG_ERROR_STATUS[err.code]).json({ error: err.message })
    return
  }
  if (err instanceof McpOwnCredentialRefusedError) {
    res.status(403).json({ error: err.message })
    return
  }
  if (err instanceof McpSignInError) {
    res.status(400).json({ error: err.message })
    return
  }
  if (err instanceof McpServerNotFoundError || err instanceof McpSignInNotFoundError) {
    res.status(404).json({ error: err.message })
    return
  }
  res.status(500).json({ error: `${fallback}: ${(err as Error).message}` })
}

/** Browsers send `Origin` on every POST; the Host fallback covers non-browser clients. */
function requestOrigin(req: Request): string | null {
  const origin = req.get('origin')
  if (origin) return origin
  const host = req.get('host')
  return host ? `${req.protocol}://${host}` : null
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)
}

function callbackPage(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>`
    + `<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`
}

function currentUser(req: AuthenticatedRequest, res: Response): UserScope | null {
  const db = req.app?.locals?.db as Database | undefined
  const user = db && req.user ? resolveUserScope(db, req.user.userId) : null
  if (!user) res.status(401).json({ error: 'Unknown user' })
  return user
}

export function createMcpController(service: McpService) {

  return {
    listOwnServers(req: AuthenticatedRequest, res: Response): void {
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json({ servers: service.listUserServers(user) })
      } catch (err) {
        handleError(res, err, 'Failed to list MCP servers')
      }
    },

    async setOwnCredentials(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseCredentialBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json({ server: await service.setUserCredentials(user, String(req.params.name), parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to update your MCP credentials')
      }
    },

    async clearOwnCredentials(req: AuthenticatedRequest, res: Response): Promise<void> {
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json({ server: await service.clearUserCredentials(user, String(req.params.name)) })
      } catch (err) {
        handleError(res, err, 'Failed to remove your MCP credentials')
      }
    },

    async startOwnSignIn(req: AuthenticatedRequest, res: Response): Promise<void> {
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json(await service.startUserSignIn(user, String(req.params.name), requestOrigin(req)))
      } catch (err) {
        handleError(res, err, 'Failed to start the sign-in')
      }
    },

    getOwnSignInStatus(req: AuthenticatedRequest, res: Response): void {
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json(service.getUserSignInStatus(user, String(req.params.loginId)))
      } catch (err) {
        handleError(res, err, 'Failed to read the sign-in status')
      }
    },

    async completeOwnSignIn(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseSignInCompleteBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json({ server: await service.completeUserSignIn(user, String(req.params.name), parsed.value.loginId, parsed.value.redirectUrl) })
      } catch (err) {
        handleError(res, err, 'Failed to complete the sign-in')
      }
    },

    async ownSignOut(req: AuthenticatedRequest, res: Response): Promise<void> {
      const user = currentUser(req, res)
      if (!user) return
      try {
        res.json({ server: await service.userSignOut(user, String(req.params.name)) })
      } catch (err) {
        handleError(res, err, 'Failed to sign out')
      }
    },

    listServers(_req: AuthenticatedRequest, res: Response): void {
      try {
        res.json({ servers: service.listServers() })
      } catch (err) {
        handleError(res, err, 'Failed to list MCP servers')
      }
    },

    async createServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpServerSaveBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.status(201).json({ server: await service.createServer(parsed.value.server, parsed.value.credentials) })
      } catch (err) {
        handleError(res, err, 'Failed to create MCP server')
      }
    },

    async testServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpTestBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      const admin = currentUser(req, res)
      if (!admin) return
      try {
        res.json(await service.testServer(parsed.value, admin))
      } catch (err) {
        handleError(res, err, 'Failed to test MCP server')
      }
    },

    async importServers(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpImportBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ results: await service.importServers(parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to import MCP servers')
      }
    },

    async updateServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpServerSaveBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ server: await service.updateServer(String(req.params.name), parsed.value.server, parsed.value.credentials) })
      } catch (err) {
        handleError(res, err, 'Failed to update MCP server')
      }
    },

    async setEnabled(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseEnabledBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ server: await service.setEnabled(String(req.params.name), parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to update MCP server')
      }
    },

    async deleteServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      try {
        await service.deleteServer(String(req.params.name))
        res.json({ success: true })
      } catch (err) {
        handleError(res, err, 'Failed to delete MCP server')
      }
    },

    async setCredentials(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseCredentialBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ server: await service.setCredentials(String(req.params.name), parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to update MCP credentials')
      }
    },

    async startSignIn(req: AuthenticatedRequest, res: Response): Promise<void> {
      try {
        res.json(await service.startSignIn(String(req.params.name), requestOrigin(req)))
      } catch (err) {
        handleError(res, err, 'Failed to start the sign-in')
      }
    },

    getSignInStatus(req: AuthenticatedRequest, res: Response): void {
      try {
        res.json(service.getSignInStatus(String(req.params.loginId)))
      } catch (err) {
        handleError(res, err, 'Failed to read the sign-in status')
      }
    },

    async completeSignIn(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseSignInCompleteBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ server: await service.completeSignIn(String(req.params.name), parsed.value.loginId, parsed.value.redirectUrl) })
      } catch (err) {
        handleError(res, err, 'Failed to complete the sign-in')
      }
    },

    async signOut(req: AuthenticatedRequest, res: Response): Promise<void> {
      try {
        res.json({ server: await service.signOut(String(req.params.name)) })
      } catch (err) {
        handleError(res, err, 'Failed to sign out')
      }
    },

    async oauthCallback(req: Request, res: Response): Promise<void> {
      res.type('html')
      try {
        await service.handleCallback(req.originalUrl)
        res.send(callbackPage('Signed in', 'The MCP server is connected. You can close this window and return to Axiom.'))
      } catch (err) {
        res.status(err instanceof McpSignInNotFoundError ? 404 : 400)
          .send(callbackPage('Sign-in failed', (err as Error).message))
      }
    },
  }
}
