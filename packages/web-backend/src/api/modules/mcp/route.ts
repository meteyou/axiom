import { Router } from 'express'
import type { NextFunction, Response } from 'express'
import { jwtMiddleware } from '../../../auth.js'
import type { AuthenticatedRequest } from '../../../auth.js'
import { createMcpController } from './controller.js'
import type { McpServiceOptions } from './service.js'

export type McpRouterOptions = McpServiceOptions

export function createMcpRouter(options: McpRouterOptions = {}): Router {
  const router = Router()
  const controller = createMcpController(options)

  router.use(jwtMiddleware)

  // A stdio server is arbitrary command execution, so management is admin-only without exception.
  router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Admin access required' })
      return
    }
    next()
  })

  router.get('/servers', controller.listServers)
  router.post('/servers', controller.createServer)
  router.put('/servers/:name', controller.updateServer)
  router.put('/servers/:name/enabled', controller.setEnabled)
  router.delete('/servers/:name', controller.deleteServer)
  router.put('/servers/:name/credentials', controller.setCredentials)

  return router
}
