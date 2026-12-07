import express from 'express';
import { openStore } from './store.js';
import { httpError } from './security.js';
import { registerFileRoutes } from './files.js';
import { cleanup } from './lifecycle.js';
import { registerAdminAuth } from './admin-auth.js';
import { registerAdminRoutes } from './admin.js';
import { registerChunkRoutes, CHUNK_BYTES } from './chunks.js';
import { registerExternalRoutes } from './external.js';
import { recoverSessions } from './upload-sessions.js';
import { createStorage } from './storage.js';
import { createUploadAccess } from './upload-access.js';
import { registerCloudSyncRoutes } from './cloud-sync.js';
import { registerBotRoutes } from './bot-api.js';

export function createApp(config) {
  const store = openStore(config.dataDir);
  store.storage = createStorage(store, config);
  store.config = config;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  const uploadAccess = createUploadAccess(config);

  // ---------------------------------------------------------
  // 1. MIDDLEWARE DE CORS (Añadido para peticiones directas a Altare)
  // ---------------------------------------------------------
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', 'https://vampdrop.vercel.app');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Upload-Token, X-Upload-Offset, X-CSRF-Token');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    
    // Responder a las peticiones preflight (OPTIONS) de inmediato
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  // ---------------------------------------------------------
  // 2. Middleware para reescribir URLs (quitar /api si sobra)
  // ---------------------------------------------------------
  app.use((req, res, next) => {
    if (!/^\/api(?:\/|\?|$)/.test(req.url)) req.url = `/api${req.url}`;
    next();
  });

  // ---------------------------------------------------------
  // 3. Cabeceras de seguridad
  // ---------------------------------------------------------
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    next();
  });

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) =>
    res.json({
      maxFileBytes: config.maxFileBytes,
      chunkSize: CHUNK_BYTES,
      externalUploadEnabled: config.externalUploadEnabled,
    }),
  );
  
  // 4. El parser de JSON
  app.use(express.json({ limit: '8kb' }));

  // 5. Rutas de la nube
  if (config.role === 'cloud') registerCloudSyncRoutes(app, store, config);

  // ---------------------------------------------------------
  // 6. Validación de Cross-Site (Se mantiene, pero CORS ya pasó antes)
  // ---------------------------------------------------------
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      // Si el origen está vacío (peticiones internas o curl), lo dejamos pasar.
      // Si hay origen y no es el configurado, lo bloqueamos.
      if (
        (req.headers.origin && req.headers.origin !== config.origin) ||
        (req.headers['sec-fetch-site'] === 'cross-site' && req.headers.origin !== 'https://vampdrop.vercel.app')
      ) {
        return next(httpError(403, 'Cross-site requests are not allowed.', 'cross_site'));
      }
    }
    next();
  });

  const requireAdmin = registerAdminAuth(app, config);
  registerExternalRoutes(app, store, config, requireAdmin);
  app.use('/api/uploads', uploadAccess.guard);
  uploadAccess.register(app);
  registerChunkRoutes(app, store, config);
  registerFileRoutes(app, store, config);
  
  let cleaning;
  let storageReady = false;
  const runCleanup = () =>
    !storageReady
      ? Promise.resolve({ files: 0, partials: 0 })
      : (cleaning ||= cleanup(store).finally(() => {
          cleaning = undefined;
        }));
  const cleanupTimer = setInterval(
    () => runCleanup().catch((err) => console.error('Cleanup failed:', err.message)),
    config.cleanupIntervalMs,
  );
  cleanupTimer.unref();
  
  const ready = store.storage
    .init()
    .then(() => recoverSessions(store))
    .then(() => {
      storageReady = true;
      return runCleanup();
    });
  ready.catch((err) => console.error('Startup cleanup failed:', err.message));
  
  registerAdminRoutes(app, store, requireAdmin, runCleanup);
  registerBotRoutes(app, store, config, runCleanup); 
  
  app.use('/api', (req, res) =>
    res.status(404).json({ error: 'API route not found.', code: 'route_not_found' }),
  );
  
  app.use((err, req, res, next) => {
    req.resume();
    if (res.destroyed) return;
    if (res.headersSent) return next(err);
    res
      .status(err.status || 500)
      .json(
        err.status
          ? { error: err.message, code: err.code || 'request_failed' }
          : { error: 'Something went wrong. Please try again.', code: 'internal_error' },
      );
  });
  
  let closed = false;
  return {
    app,
    store,
    ready,
    runCleanup,
    requireAdmin,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(cleanupTimer);
      for (const operation of store.uploadOperations.values()) operation.controller.abort();
      await Promise.allSettled(
        [...store.uploadOperations.values()].map((operation) => operation.promise),
      );
      await cleaning?.catch(() => {});
      store.storage.close();
      store.db.close();
    },
  };
}
