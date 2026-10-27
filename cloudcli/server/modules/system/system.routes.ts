import express from 'express';

import type { createSystemService } from './system.service.js';

/** Creates thin system routes that delegate rebuild execution to the service. */
export function createSystemRouter(
  systemService: ReturnType<typeof createSystemService>,
): express.Router {
  const router = express.Router();

  router.post('/rebuild', async (_request, response, next) => {
    try {
      const result = await systemService.rebuildSystem();
      response.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
