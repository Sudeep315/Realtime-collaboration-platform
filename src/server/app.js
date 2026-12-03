import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createDatabase } from './db.js';
import { createOtService } from './otService.js';
import { setupRealtime } from './realtime.js';
import { createApiRouter } from './routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(SRC_ROOT, '..');

export function createApp({ dbPath = './data/rtcp.db', seed = true } = {}) {
  const store = createDatabase(dbPath);
  if (seed) {
    store.seedDemoData();
  }

  const otService = createOtService(store);
  const app = express();
  const httpServer = http.createServer(app);
  const realtime = setupRealtime(httpServer, store, otService);

  app.use(express.json({ limit: '1mb' }));

  // Serve isomorphic OT module & marked parser directly from node_modules / shared
  app.use('/shared', express.static(path.join(SRC_ROOT, 'shared')));
  app.get('/vendor/marked.esm.js', (_req, res) => {
    res.sendFile(path.join(PROJECT_ROOT, 'node_modules/marked/lib/marked.esm.js'));
  });

  // REST API
  app.use('/api', createApiRouter({ store, otService, realtime }));

  // Static Frontend
  const publicDir = path.join(SRC_ROOT, 'public');
  app.use(express.static(publicDir));

  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
      return next();
    }
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return {
    app,
    httpServer,
    store,
    otService,
    realtime,
    close: async () => {
      await new Promise((resolve) => realtime.io.close(resolve));
      if (httpServer.listening) {
        await new Promise((resolve) => httpServer.close(resolve));
      }
      store.close();
    }
  };
}
