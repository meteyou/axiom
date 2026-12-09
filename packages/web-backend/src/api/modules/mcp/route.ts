import { Router } from 'express'
import type { NextFunction, Response } from 'express'
import { jwtMiddleware } from '../../../auth.js'
import type { AuthenticatedRequest } from '../../../auth.js'
import { createMcpController } from './controller.js'
import { createMcpService } from './service.js'
import type { McpServiceOptions } from './service.js'

export type McpRouterOptions = McpServiceOptions

export function createMcpRouter(options: McpRouterOptions = {}): Router {
  const router = Router()
  const controller = createMcpController(createMcpService(options))

  // The authorization server redirects the browser here without an Axiom token; the `state` ties it to a pending sign-in.
  router.get('/oauth/callback', controller.oauthCallback)

  router.use(jwtMiddleware)

  router.get('/me/servers', controller.listOwnServers)
  router.put('/me/servers/:name/credentials', controller.setOwnCredentials)
  router.delete('/me/servers/:name/credentials', controller.clearOwnCredentials)
  router.post('/me/servers/:name/oauth/start', controller.startOwnSignIn)
  router.post('/me/servers/:name/oauth/complete', controller.completeOwnSignIn)
  router.delete('/me/servers/:name/oauth', controller.ownSignOut)
  router.get('/me/oauth/status/:loginId', controller.getOwnSignInStatus)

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
  router.post('/servers/import', controller.importServers)
  router.post('/servers/test', controller.testServer)
  router.put('/servers/:name', controller.updateServer)
  router.put('/servers/:name/enabled', controller.setEnabled)
  router.delete('/servers/:name', controller.deleteServer)
  router.put('/servers/:name/credentials', controller.setCredentials)
  router.post('/servers/:name/oauth/start', controller.startSignIn)
  router.post('/servers/:name/oauth/complete', controller.completeSignIn)
  router.delete('/servers/:name/oauth', controller.signOut)
  router.get('/oauth/status/:loginId', controller.getSignInStatus)

  return router
}
