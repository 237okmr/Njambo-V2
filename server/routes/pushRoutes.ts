import express, { type Express } from 'express';
import { getEngineConfig } from '../engine/engineConfig';
import { verifyFirebaseIdToken } from '../firebaseAdmin';
import { buildGameUrl, pushService } from '../pushService';

/**
 * Enregistre les routes Web Push (/api/push/*).
 */
export function registerPushRoutes(app: Express): void {
  // Push Notifications API
  app.get('/api/push/public-key', (_req, res) => {
    res.json({
      status: 'ok',
      publicKey: pushService.getPublicKey(),
      vapidPersistent: pushService.isVapidPersistent(),
      subscribersCount: pushService.getSubscribersCount(),
    });
  });

  // Un identifiant Google (UID) ne peut être revendiqué qu'avec un jeton Firebase valide ;
  // seuls les identifiants invités ("usr_...") sont acceptés sans jeton (même règle que le WebSocket).
  const resolvePushUserId = async (req: express.Request, claimedUserId: string): Promise<string | null> => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (token) {
      const verified = await verifyFirebaseIdToken(token);
      if (verified) return verified.uid;
      return null;
    }
    return typeof claimedUserId === 'string' && claimedUserId.startsWith('usr_') ? claimedUserId : null;
  };

  app.post('/api/push/subscribe', express.json(), async (req, res) => {
    const { userId, userName, subscription, userAgent, preferences } = req.body || {};
    if (!userId || !subscription) {
      return res.status(400).json({ success: false, error: 'Champs userId ou subscription manquants' });
    }
    const resolvedId = await resolvePushUserId(req, userId);
    if (!resolvedId) {
      return res.status(401).json({ success: false, error: 'Identité non vérifiée' });
    }
    const registered = pushService.registerSubscription(resolvedId, userName, subscription, userAgent, preferences);
    res.json({ success: registered, subscribersCount: pushService.getSubscribersCount() });
  });

  app.post('/api/push/preferences', express.json(), async (req, res) => {
    const { userId, endpoint, preferences } = req.body || {};
    if (!userId || !endpoint || !preferences) {
      return res.status(400).json({ success: false, error: 'Champs manquants' });
    }
    const resolvedId = await resolvePushUserId(req, userId);
    if (!resolvedId) {
      return res.status(401).json({ success: false, error: 'Identité non vérifiée' });
    }
    res.json({ success: pushService.updatePreferences(resolvedId, endpoint, preferences) });
  });

  app.post('/api/push/unsubscribe', express.json(), async (req, res) => {
    const { userId, endpoint } = req.body || {};
    if (!userId || !endpoint) {
      return res.status(400).json({ success: false, error: 'Champs userId ou endpoint manquants' });
    }
    const resolvedId = await resolvePushUserId(req, userId);
    if (!resolvedId) {
      return res.status(401).json({ success: false, error: 'Identité non vérifiée' });
    }
    const removed = pushService.removeSubscription(resolvedId, endpoint);
    res.json({ success: removed });
  });

  // Test de notification : envoyé UNIQUEMENT à l'appareil qui le demande (endpoint), 1 fois / 15 s.
  const lastPushTestAt = new Map<string, number>();
  app.post('/api/push/send-test', express.json(), async (req, res) => {
    const { userId, endpoint } = req.body || {};
    if (!userId || !endpoint) {
      return res.status(400).json({ success: false, error: 'userId et endpoint requis pour le test' });
    }
    const resolvedId = await resolvePushUserId(req, userId);
    if (!resolvedId) {
      return res.status(401).json({ success: false, error: 'Identité non vérifiée' });
    }
    const now = Date.now();
    if (now - (lastPushTestAt.get(resolvedId) || 0) < Number(getEngineConfig().pushTestCooldownSeconds ?? 15) * 1000) {
      return res.status(429).json({ success: false, error: 'Patientez quelques secondes avant un nouveau test.' });
    }
    lastPushTestAt.set(resolvedId, now);

    const result = await pushService.sendNotificationToUser(
      resolvedId,
      {
        title: '🃏 Njambo Kora — test réussi',
        body: 'Les notifications fonctionnent sur cet appareil. Touchez pour ouvrir le jeu.',
        icon: '/icon-192.png',
        badge: '/badge-96.png',
        tag: 'njambo-test',
        data: { type: 'SYSTEM', url: buildGameUrl() },
      },
      { onlyEndpoint: endpoint }
    );
    res.json({ ...result, success: result.success > 0 });
  });
}
