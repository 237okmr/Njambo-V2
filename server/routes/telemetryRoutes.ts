import express, { type Express } from 'express';
import firebaseAppletConfig from '../../firebase-applet-config.json';
import { relayAuthRequest } from '../auth/authRelayRules';
import { sanitizeAuthSignal } from '../diagnostics/authStatsRules';
import { recordAuthSignal } from '../diagnostics/authStatsStore';
import { sanitizeBootSignal } from '../diagnostics/bootStatsRules';
import { recordBootSignal } from '../diagnostics/bootStatsStore';
import { createCrashLimiter } from '../diagnostics/crashReportRules';
import { createCrashReportService } from '../diagnostics/crashReports';
import { firestoreCrashStore } from '../diagnostics/crashReportStore';
import { sanitizeInviteSignal } from '../diagnostics/inviteStatsRules';
import { recordInviteSignal } from '../diagnostics/inviteStatsStore';
import { getConfigStoreStatus } from '../engine/configStore';
import { getEngineConfig, getEngineConfigVersion } from '../engine/engineConfig';
import { verifyFirebaseIdToken } from '../firebaseAdmin';
import { recordClientReads } from '../katika/clientReads';
import { buildFreeTablePreview } from '../linkPreview/tablePreview';
import { getPublicSnapshot } from '../rooms/connectionMetrics';
import { saveSoloPartieBatch } from '../rooms/gameRecordStore';
import { RoomManager } from '../rooms/roomManager';

/**
 * Enregistre les routes de télémétrie anonyme, santé, aperçu de table et relais d'authentification Firebase.
 */
export function registerTelemetryRoutes(app: Express, ctx: { instanceId: string; bootedAt: string }): void {
  const { instanceId, bootedAt } = ctx;

  // Mesure des lectures Firestore faites par les téléphones : rapport anonyme (types de document et nombres), validé et borné.
  app.post('/api/telemetry/client-reads', (req, res) => {
    recordClientReads(req.body?.reads);
    res.status(204).end();
  });

  // Plantages des navigateurs : rapport anonyme (appareil, système, navigateur, erreur), nettoyé, plafonné et regroupé par signature.
  // Réponse toujours vide et rapide : le navigateur qui plante n'attend rien du serveur.
  const crashReports = createCrashReportService({
    store: firestoreCrashStore,
    now: () => Date.now(),
    limits: () => {
      const cfg = getEngineConfig();
      return {
        windowMs: Number(cfg.crashReportWindowSeconds ?? 60) * 1000,
        maxPerKey: Number(cfg.crashReportMaxPerClient ?? 5),
        maxGlobal: Number(cfg.crashReportMaxPerWindow ?? 60),
      };
    },
    onNewSignature: (summary) => console.warn('[Plantage client] nouveau type :', summary),
  });
  app.post('/api/telemetry/client-crash', express.json({ type: ['application/json', 'text/plain'], limit: '8kb' }), async (req, res) => {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    await crashReports.receive({
      body: req.body,
      userAgent: req.headers['user-agent'],
      clientKey: forwarded || req.socket.remoteAddress || '',
    });
    res.status(204).end();
  });

  // Démarrages de l'application : deux signaux anonymes par chargement de page (démarrage commencé, accueil affiché).
  // Seuls le type de signal et la version de l'application sont lus ; l'appareil vient de l'user-agent. Plafonné par appareil
  // et pour tout le serveur ; réponse toujours vide et rapide.
  const bootLimiter = createCrashLimiter();
  app.post('/api/telemetry/client-boot', express.json({ type: ['application/json', 'text/plain'], limit: '1kb' }), (req, res) => {
    try {
      const cfg = getEngineConfig();
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const allowed = bootLimiter.allow(forwarded || req.socket.remoteAddress || 'inconnu', Date.now(), {
        windowMs: Number(cfg.bootStatsWindowSeconds ?? 60) * 1000,
        maxPerKey: Number(cfg.bootStatsMaxPerClient ?? 6),
        maxGlobal: Number(cfg.bootStatsMaxPerWindow ?? 3000),
      });
      if (allowed) {
        const signal = sanitizeBootSignal(req.body, req.headers['user-agent']);
        if (signal.ok) recordBootSignal(signal.step, signal.family);
      }
    } catch {
      // la mesure ne gêne jamais le jeu
    }
    res.status(204).end();
  });

  // Parcours d'invitation : signaux anonymes (lien ouvert, carte affichée, clic, pas maintenant, rejoint, échec avec motif).
  // Jamais de code de table ni de nom ; plafonné par appareil et pour tout le serveur ; réponse toujours vide et rapide.
  const inviteLimiter = createCrashLimiter();
  app.post('/api/telemetry/client-invite', express.json({ type: ['application/json', 'text/plain'], limit: '1kb' }), (req, res) => {
    try {
      const cfg = getEngineConfig();
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const allowed = inviteLimiter.allow(forwarded || req.socket.remoteAddress || 'inconnu', Date.now(), {
        windowMs: Number(cfg.inviteStatsWindowSeconds ?? 60) * 1000,
        maxPerKey: Number(cfg.inviteStatsMaxPerClient ?? 12),
        maxGlobal: Number(cfg.inviteStatsMaxPerWindow ?? 1500),
      });
      if (allowed) {
        const signal = sanitizeInviteSignal(req.body, req.headers['user-agent']);
        if (signal.ok) recordInviteSignal(signal.counter, signal.group);
      }
    } catch {
      // la mesure ne gêne jamais le jeu
    }
    res.status(204).end();
  });

  // Connexion Google : signaux anonymes (fenêtre ou redirection : lancée, réussie, échouée avec code d'erreur Firebase).
  // Jamais de nom, de courriel ni de compte ; plafonné par appareil et pour tout le serveur ; réponse toujours vide et rapide.
  const authStatsLimiter = createCrashLimiter();
  app.post('/api/telemetry/client-auth', express.json({ type: ['application/json', 'text/plain'], limit: '1kb' }), (req, res) => {
    try {
      const cfg = getEngineConfig();
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const allowed = authStatsLimiter.allow(forwarded || req.socket.remoteAddress || 'inconnu', Date.now(), {
        windowMs: Number(cfg.authStatsWindowSeconds ?? 60) * 1000,
        maxPerKey: Number(cfg.authStatsMaxPerClient ?? 12),
        maxGlobal: Number(cfg.authStatsMaxPerWindow ?? 1500),
      });
      if (allowed) {
        const signal = sanitizeAuthSignal(req.body, req.headers['user-agent']);
        if (signal.ok) recordAuthSignal(signal.counter, signal.group);
      }
    } catch {
      // la mesure ne gêne jamais le jeu
    }
    res.status(204).end();
  });

  // Relais de la connexion Firebase sur le domaine du jeu (secours iPhone). Fermé tant que authRedirectEnabled est faux : 404.
  // Lecture seule, un seul hôte amont (celui du projet), plafonné par appareil et pour tout le serveur.
  const authRelayLimiter = createCrashLimiter();
  app.use(['/__/auth', '/__/firebase'], async (req, res) => {
    const cfg = getEngineConfig();
    const enabled = cfg.authRedirectEnabled === true;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const allowed =
      !enabled ||
      authRelayLimiter.allow(forwarded || req.socket.remoteAddress || 'inconnu', Date.now(), {
        windowMs: Number(cfg.authRelayWindowSeconds ?? 60) * 1000,
        maxPerKey: Number(cfg.authRelayMaxPerClient ?? 60),
        maxGlobal: Number(cfg.authRelayMaxPerWindow ?? 2000),
      });
    if (!allowed) {
      res.status(502).setHeader('Cache-Control', 'no-store').type('text/plain').send('Relais indisponible');
      return;
    }
    const full = req.originalUrl || '';
    const q = full.indexOf('?');
    const relayed = await relayAuthRequest(
      { method: req.method, path: q === -1 ? full : full.slice(0, q), search: q === -1 ? '' : full.slice(q), headers: req.headers },
      {
        enabled,
        projectId: process.env.FIREBASE_PROJECT_ID || firebaseAppletConfig.projectId || '',
        timeoutMs: Number(cfg.authRelayTimeoutSeconds ?? 8) * 1000,
        fetchImpl: (url, init) => fetch(url, init) as any,
      }
    );
    res.status(relayed.status);
    for (const [k, v] of Object.entries(relayed.headers)) res.setHeader(k, v);
    res.end(relayed.body);
  });

  // Carte d'arrivée d'un lien de table gratuite : hôte et places, jamais de capital ni de noms de joueurs.
  // Plafonné par appareil : au-delà, réponse neutre (on ne laisse pas deviner les codes un par un).
  const tablePreviewLimiter = createCrashLimiter();
  app.get('/api/table-preview/:code', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const cfg = getEngineConfig();
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const allowed = tablePreviewLimiter.allow(forwarded || req.socket.remoteAddress || '', Date.now(), {
      windowMs: Number(cfg.tablePreviewWindowSeconds ?? 60) * 1000,
      maxPerKey: Number(cfg.tablePreviewMaxPerClient ?? 20),
      maxGlobal: Number(cfg.tablePreviewMaxPerWindow ?? 600),
    });
    if (!allowed) {
      res.json({ state: 'UNAVAILABLE' });
      return;
    }
    const code = String(req.params.code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
    res.json(buildFreeTablePreview(code ? RoomManager.getRoom(code) : undefined));
  });

  // Télémétrie : réception des parties SOLO (jouées sur l'appareil, parfois hors ligne).
  // Le serveur valide, déduplique et écrit la fiche de manche + le journal de partie.
  app.post('/api/telemetry/solo-batch', express.json(), async (req, res) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const verified = token ? await verifyFirebaseIdToken(token) : null;
      const result = await saveSoloPartieBatch({
        tokenProvided: Boolean(token),
        verified: verified ? { uid: verified.uid, email: verified.email } : null,
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err: unknown) {
      console.warn('[Telemetry API] solo-batch error:', err instanceof Error ? err.message : err);
      res.status(500).json({ success: false, error: 'Erreur interne' });
    }
  });

  app.get(['/health', '/healthz'], (_req, res) => {
    res.status(200).send('OK');
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      instanceId,
      bootedAt,
      activeRooms: RoomManager.getActiveRoomsCount(),
      configVersion: getEngineConfigVersion(),
      configStore: getConfigStoreStatus(),
      connectionMetrics: getPublicSnapshot(),
      timestamp: Date.now(),
    });
  });
}
