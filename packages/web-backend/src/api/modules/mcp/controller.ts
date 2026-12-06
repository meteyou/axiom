import type { Response } from 'express'
import type { AuthenticatedRequest } from '../../../auth.js'
import { parseCredentialBody, parseEnabledBody, parseMcpServerBody } from './schema.js'
import { createMcpService, McpServerConfigError, McpServerNotFoundError } from './service.js'
import type { McpServiceOptions } from './service.js'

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
  if (err instanceof McpServerNotFoundError) {
    res.status(404).json({ error: err.message })
    return
  }
  res.status(500).json({ error: `${fallback}: ${(err as Error).message}` })
}

export function createMcpController(options: McpServiceOptions = {}) {
  const service = createMcpService(options)

  return {
    listServers(_req: AuthenticatedRequest, res: Response): void {
      try {
        res.json({ servers: service.listServers() })
      } catch (err) {
        handleError(res, err, 'Failed to list MCP servers')
      }
    },

    async createServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpServerBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.status(201).json({ server: await service.createServer(parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to create MCP server')
      }
    },

    async updateServer(req: AuthenticatedRequest, res: Response): Promise<void> {
      const parsed = parseMcpServerBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ server: await service.updateServer(String(req.params.name), parsed.value) })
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
  }
}
