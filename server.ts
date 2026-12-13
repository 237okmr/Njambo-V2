/**
 * RÈGLE PERMANENTE DU PALMARÈS :
 * Le Palmarès ne contient que des joueurs humains authentifiés par Google, avec des statistiques valides.
 * Toute évolution future doit la respecter, sauf demande explicite du propriétaire.
 */

import express from 'express';
import http from 'http';
import path from 'path';
import compression from 'compression';
import { WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import fs from 'node:fs';
import { RoomManager } from './server/rooms/roomManager';
import { buildLinkPreview, injectLinkPreview, requestOrigin } from './server/linkPreview/linkPreviewRules';
import { loadEngineConfigFromStore } from './server/engine/configStore';
import { recordConnection, recordDisconnection, startMetricsFlushLoop } from './server/rooms/connectionMetrics';
import { getEngineConfig, getEngineConfigVersion } from './server/engine/engineConfig';
import { enableGameRecording } from './server/rooms/gameRecordStore';
import { pushService } from './server/pushService';
import { setWalletChangeListener } from './server/cash/walletEvents';
import { startCashAuditLoop } from './server/cash/cashAuditStore';
import { katikaAuditStore } from './server/katika/auditStore';
import { flushBootStats } from './server/diagnostics/bootStatsStore';
import { flushInviteStats } from './server/diagnostics/inviteStatsStore';
import { flushAuthStats } from './server/diagnostics/authStatsStore';
import { registerPushRoutes } from './server/routes/pushRoutes';
import { registerTelemetryRoutes } from './server/routes/telemetryRoutes';
import { registerLeaderboardRoutes } from './server/routes/leaderboardRoutes';
import { registerCashPlayerRoutes } from './server/routes/cashPlayerRoutes';
import { registerKatikaAdminRoutes } from './server/routes/katikaAdminRoutes';
import { registerKatikaCashRoutes } from './server/routes/katikaCashRoutes';

const PORT = process.env.NODE_ENV === 'production'
  ? Number(process.env.PORT || 8080)
  : 3000;
const instanceId = 'inst_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now().toString(36);
const bootedAt = new Date().toISOString();

// Filet de sécurité : un rejet de promesse non géré (ex. client Google sans identifiants) est journalisé
// au lieu d'arrêter le serveur, qui garde les tables en mémoire.
process.on('unhandledRejection', (reason: unknown) => {
  console.warn('[Process] Rejet de promesse non géré (journalisé, le serveur continue) :', (reason as any)?.message || reason);
});

async function startServer() {
  // Config moteur persistée (Firestore) : chargée avant d'accepter la moindre connexion.
  await loadEngineConfigFromStore();
  RoomManager.refreshEngineConfig();

  // Tables en cours sauvegardées (Firestore) : restaurées avant d'accepter la moindre connexion.
  await RoomManager.restoreRoomsAtBoot();
  RoomManager.enableRoomSnapshots();
  RoomManager.enableSocialRelationsStore();
  pushService.enableFirestorePersistence();
  enableGameRecording();
  startMetricsFlushLoop();
  startCashAuditLoop();

  const app = express();
  app.use(compression());
  app.use(express.json({ limit: '15mb' }));

  const server = http.createServer(app);

  // Initialize Room Cleanup Interval (2h public / 24h private / 15m bots)
  RoomManager.setAuditSink((log) => katikaAuditStore.persist(log));
  RoomManager.initRoomCleanupInterval();

  // Arrêt propre : on tente de sauvegarder toutes les tables modifiées avant que le processus ne se ferme
  // (redéploiement, mise à l'échelle...). Le délai est volontairement court (shutdownFlushSeconds).
  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const flushSeconds = Number(RoomManager.getEngineConfig().shutdownFlushSeconds ?? 8);
    console.log(`[Server] Signal ${signal} reçu : sauvegarde des tables (max ${flushSeconds}s) avant arrêt.`);
    // Toutes les sauvegardes doivent finir (Promise.all) ; seul le délai maximal peut couper court (Promise.race).
    await Promise.race([
      Promise.all([RoomManager.flushAllRoomSnapshots(), flushBootStats(), flushInviteStats(), flushAuthStats()]),
      new Promise((resolve) => setTimeout(resolve, flushSeconds * 1000)),
    ]).catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('message', (msg) => {
    if (msg === 'shutdown') void gracefulShutdown('IPC');
  });

  // WebSocket Server Setup
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
      if (url.pathname === '/ws') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    } catch (e) {
      console.error('[WS] Upgrade error:', e);
    }
  });

  // Kora Cash : chaque mouvement de solde appliqué prévient le téléphone du joueur connecté (sans montant)
  setWalletChangeListener((uid) => RoomManager.notifyCashWalletChanged(uid));

  // Native Transport-Level Keep-Alive Heartbeat (RFC 6455 ws.ping/pong)
  // Keeps sockets active across Cloud Run ingress and 4G/5G mobile operators without killing sleeping clients
  let wsHeartbeatTimer: NodeJS.Timeout | null = null;
  const scheduleWsHeartbeat = () => {
    // Période relue à chaque tour : réglable dans katika (serverWsPingIntervalSeconds), effet immédiat.
    const periodMs = Number(getEngineConfig().serverWsPingIntervalSeconds ?? 20) * 1000;
    wsHeartbeatTimer = setTimeout(() => {
      wss.clients.forEach((client) => {
        const ws = client as any;
        if (ws.isAlive === false) {
          console.log(`[WS Heartbeat] Terminating inactive socket without pong response`);
          return ws.terminate();
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch (err) {
          // ignore socket errors during ping
        }
      });
      scheduleWsHeartbeat();
    }, periodMs);
  };
  scheduleWsHeartbeat();

  wss.on('close', () => {
    if (wsHeartbeatTimer) clearTimeout(wsHeartbeatTimer);
  });

  wss.on('connection', (ws: any, req) => {
    recordConnection();
    // Initial alive state
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Parse reconnect token, playerId, and sessionId from URL query if provided
    let reconnectToken: string | undefined;
    let requestedPlayerId: string | undefined;
    let sessionId: string | undefined;
    try {
      if (req.url) {
        const url = new URL(req.url, `http://localhost:${PORT}`);
        reconnectToken = url.searchParams.get('token') || undefined;
        requestedPlayerId = url.searchParams.get('playerId') || undefined;
        sessionId = url.searchParams.get('sessionId') || undefined;
      }
    } catch (e) {
      // ignore
    }

    const client = RoomManager.registerClient(ws, reconnectToken, requestedPlayerId, sessionId);
    console.log(`[WS] Client connected: ${client.playerId} (token: ${client.reconnectToken.slice(0, 8)}...)`);

    const isProvisional = Boolean((requestedPlayerId && !requestedPlayerId.startsWith('usr_')) || client.isProvisional);

    try {
      ws.send(
        JSON.stringify({
          type: 'SESSION_READY',
          playerId: client.playerId,
          reconnectToken: client.reconnectToken,
          provisional: isProvisional,
          configVersion: getEngineConfigVersion(),
          timestamp: Date.now(),
        })
      );
    } catch (err) {
      console.warn(`[WS] Error sending SESSION_READY to client ${client.playerId}:`, err);
    }

    ws.on('message', (data: any) => {
      ws.isAlive = true;
      RoomManager.handleMessage(client, data.toString());
    });

    ws.on('close', (code: number) => {
      console.log(`[WS] Client disconnected: ${client.playerId}`);
      recordDisconnection(client.playerId, code);
      RoomManager.handleDisconnect(client.playerId, ws);
    });

    ws.on('error', (err: any) => {
      console.error(`[WS] Client error: ${client.playerId}`, err);
    });
  });

  // REST API Routes — PWA metadata
  // Version metadata endpoint with strict no-cache headers for instant client update detection
  app.get('/version.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const versionPath = process.env.NODE_ENV === 'production'
      ? path.join(process.cwd(), 'dist', 'version.json')
      : path.join(process.cwd(), 'public', 'version.json');
    res.sendFile(versionPath, (err) => {
      if (err) {
        res.sendFile(path.join(process.cwd(), 'public', 'version.json'));
      }
    });
  });

  // Service Worker endpoint with strict no-cache headers to guarantee prompt updates
  app.get('/sw.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const swPath = process.env.NODE_ENV === 'production'
      ? path.join(process.cwd(), 'dist', 'sw.js')
      : path.join(process.cwd(), 'public', 'sw.js');
    res.sendFile(swPath, (err) => {
      if (err) {
        res.sendFile(path.join(process.cwd(), 'public', 'sw.js'));
      }
    });
  });

  // Manifests serving with strict JSON and no-cache headers to prevent HTML fallback / MIME mismatches
  const serveManifest = (manifestFileName: string) => (_req: express.Request, res: express.Response) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const primaryPath = process.env.NODE_ENV === 'production'
      ? path.join(process.cwd(), 'dist', manifestFileName)
      : path.join(process.cwd(), 'public', manifestFileName);
    res.sendFile(primaryPath, (err) => {
      if (err) {
        res.sendFile(path.join(process.cwd(), 'public', manifestFileName), (fallbackErr) => {
          if (fallbackErr) {
            res.status(404).json({ error: 'Manifest not found' });
          }
        });
      }
    });
  };

  // Dual PWA Manifest endpoints (root, scoped, and legacy JSON alias)
  app.get('/manifest.webmanifest', serveManifest('manifest.webmanifest'));
  app.get('/game/manifest.webmanifest', serveManifest('manifest.webmanifest'));
  app.get('/manifest.json', serveManifest('manifest.webmanifest'));
  app.get('/game/manifest.json', serveManifest('manifest.webmanifest'));

  app.get('/manifest-copilot.webmanifest', serveManifest('manifest-copilot.webmanifest'));
  app.get('/copilot/manifest-copilot.webmanifest', serveManifest('manifest-copilot.webmanifest'));
  app.get('/copilot/manifest.webmanifest', serveManifest('manifest-copilot.webmanifest'));
  app.get('/manifest-copilot.json', serveManifest('manifest-copilot.webmanifest'));
  app.get('/copilot/manifest-copilot.json', serveManifest('manifest-copilot.webmanifest'));

  // Routeurs métier (ordre strict : registerKatikaAdminRoutes monte le garde /api/katika avant registerKatikaCashRoutes)
  registerPushRoutes(app);
  registerTelemetryRoutes(app, { instanceId, bootedAt });
  registerLeaderboardRoutes(app);
  const { invalidateCashPublicStatusCache } = registerCashPlayerRoutes(app);
  registerKatikaAdminRoutes(app);
  registerKatikaCashRoutes(app, { invalidateCashPublicStatusCache });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');

    // Immutable caching for hashed assets (JS/CSS bundles in dist/assets)
    app.use('/assets', express.static(path.join(distPath, 'assets'), {
      maxAge: '1y',
      immutable: true,
    }));

    // Cache control for root assets (disable cache for version.json, sw.js, html)
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('version.json') || filePath.endsWith('sw.js') || filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=86400');
        }
      },
    }));

    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      // Lien de table (?join=, ?room=, ?cash=) : la page part avec son aperçu (titre, texte, image) pour les robots des messageries.
      const preview = buildLinkPreview(req.query as Record<string, unknown>, requestOrigin(req.headers as Record<string, unknown>, req.protocol));
      if (preview) {
        try {
          const html = fs.readFileSync(path.join(distPath, 'index.html'), 'utf8');
          res.type('html').send(injectLinkPreview(html, preview));
          return;
        } catch {
          // page illisible : on retombe sur l'envoi normal
        }
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Njambo Kora Server-Authoritative running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
