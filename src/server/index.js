import { createApp } from './app.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DB_PATH = process.env.DB_PATH || './data/rtcp.db';

const { httpServer, close } = createApp({ dbPath: DB_PATH, seed: true });

httpServer.listen(PORT, HOST, () => {
  console.log(`SyncPulse Real-Time Collaboration Platform running at http://${HOST}:${PORT}`);
});

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);
  await close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
