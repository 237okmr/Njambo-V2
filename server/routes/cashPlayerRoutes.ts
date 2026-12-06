import express, { type Express } from 'express';
import { createLiveCampayDeps, createLiveWithdrawalDeps } from '../cash/campayClient';
import { handleCampayWebhook, startCampayDeposit, verifyMyDeposit } from '../cash/campayDeposits';
import { extractWebhookEvent, normalizeCameroonPhone } from '../cash/campayRules';
import { toPublicStatus } from '../cash/cashConfigRules';
import { getKoraCashConfig, readKoraCashConfigStrict } from '../cash/cashConfigStore';
import { toPublicMovements } from '../cash/cashHistoryRules';
import { getCashTablesAccess, hasCashTableConsent, recordCashTableConsent } from '../cash/cashTableStore';
import { CashLedgerError } from '../cash/cashTypes';
import { DepositError } from '../cash/depositRules';
import { listPendingDeposits } from '../cash/depositStore';
import { getFinanceSettings } from '../cash/financeStore';
import { addPhone, listPhones, removePhone } from '../cash/phoneBookStore';
import { checkDepositAllowed, getProtectionView, ProtectionError, requestExclusion, setPersonalLimit } from '../cash/protectionStore';
import { getWallet, listPlayerLedger } from '../cash/walletLedger';
import { dateKeyFor, isValidWithdrawalId, WITHDRAWAL_DEMO_MAX_FCFA, WITHDRAWAL_DEMO_MIN_FCFA } from '../cash/withdrawalRules';
import { cancelMyWithdrawal, handleWithdrawalWebhook, requestWithdrawal, toPublicWithdrawal, verifyMyWithdrawal } from '../cash/withdrawals';
import { getWithdrawalSettings, listPlayerWithdrawals } from '../cash/withdrawalStore';
import { getEngineConfig } from '../engine/engineConfig';
import { PARAM_BY_KEY } from '../engine/engineParams';
import { verifyFirebaseIdToken } from '../firebaseAdmin';
import { RoomManager } from '../rooms/roomManager';

export function sendWithdrawalResult(
  res: express.Response,
  result: { httpStatus: number; success: boolean; message?: string; withdrawal?: unknown }
): void {
  const { httpStatus, message, ...rest } = result;
  res.status(httpStatus).json(result.success ? { ...rest, message } : { ...rest, error: message });
}

/**
 * Enregistre les routes Kora Cash côté joueur (/api/cash/*) et le webhook Campay.
 * Retourne un callback permettant aux routes Katika d'invalider le cache du statut public.
 */
export function registerCashPlayerRoutes(app: Express): { invalidateCashPublicStatusCache: () => void } {
  // Kora Cash — statut public lu par l'application des joueurs : « activé ou non » et l'environnement, rien d'autre.
  // En cas de doute (erreur de lecture), le statut renvoyé est « désactivé ».
  // Le statut est demandé à chaque ouverture de l'accueil : il est gardé publicConfigCacheSeconds (2 lectures Firestore évitées par appel).
  // Seul l'affichage en profite ; dépôts, retraits et tables relisent toujours la configuration. Un enregistrement dans katika vide ce cache.
  let cashPublicStatusCache: { body: Record<string, unknown>; at: number } | null = null;
  app.get('/api/cash/status', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const engineCfg = getEngineConfig() as unknown as Record<string, unknown>;
      const cacheMs = Math.max(0, Number(engineCfg.publicConfigCacheSeconds ?? PARAM_BY_KEY.publicConfigCacheSeconds.default) || 0) * 1000;
      if (cashPublicStatusCache && cacheMs > 0 && Date.now() - cashPublicStatusCache.at < cacheMs) {
        return res.json(cashPublicStatusCache.body);
      }
      const [cfg, finance] = await Promise.all([readKoraCashConfigStrict(), getFinanceSettings()]);
      const body = { success: true, ...toPublicStatus(cfg), depositFeePercent: finance.depositFeePercent };
      cashPublicStatusCache = { body, at: Date.now() };
      res.json(body);
    } catch (err) {
      console.warn('[KoraCash] Lecture du statut public impossible, statut « désactivé » renvoyé.', err instanceof Error ? err.message : String(err));
      res.json({ success: true, enabled: false, environment: 'DEMO', depositMode: 'SIMULATED' });
    }
  });

  // Kora Cash — accès joueur : jeton Firebase valide ET compte Google (jamais anonyme ni invité).
  async function requireGooglePlayer(req: any, res: any): Promise<{ uid: string; email?: string } | null> {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = token ? await verifyFirebaseIdToken(token) : null;
    if (!verified) {
      res.status(401).json({ success: false, error: 'Connexion requise.' });
      return null;
    }
    if (verified.signInProvider !== 'google.com') {
      res.status(403).json({ success: false, error: 'Un compte Google est requis pour Kora Cash.' });
      return null;
    }
    return { uid: verified.uid, email: verified.email };
  }

  // Kora Cash — solde du joueur connecté (disponible et engagé en table, FCFA entiers).
  app.get('/api/cash/wallet', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      // Le portefeuille affiché suit l'environnement actif : la démo et l'argent réel ne se mélangent jamais.
      const cfg = await getKoraCashConfig();
      const wallet = await getWallet(player.uid, cfg.environment === 'LIVE' ? 'LIVE' : 'DEMO');
      res.json({ success: true, wallet: { available: wallet.available, locked: wallet.locked } });
    } catch (err) {
      console.error('[KoraCash] Lecture du portefeuille impossible.', err);
      res.status(500).json({ success: false, error: 'Lecture du portefeuille impossible.' });
    }
  });

  // Kora Cash — historique des mouvements du joueur connecté. Lecture seule, dans le même environnement que le solde.
  app.get('/api/cash/history', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const cfg = await getKoraCashConfig();
      const entries = await listPlayerLedger(player.uid, cfg.environment === 'LIVE' ? 'LIVE' : 'DEMO');
      res.json({ success: true, movements: toPublicMovements(entries) });
    } catch (err) {
      console.error('[KoraCash] Lecture de l\'historique impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de ton historique impossible.' });
    }
  });

  // Kora Cash — dépôt Mobile Money par Campay (bac à sable uniquement tant que le retrait n'est pas livré).
  // Ni le joueur ni la notification seule ne décident du crédit : voir server/cash/campayDeposits.ts.
  app.post('/api/cash/deposit/campay', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const cfg = await getKoraCashConfig();
      if (!cfg.isEnabled) {
        return res.status(403).json({ success: false, error: 'Kora Cash est désactivé.' });
      }
      if (cfg.environment !== 'DEMO') {
        return res.status(403).json({ success: false, error: 'Le dépôt Mobile Money réel n\'est pas encore ouvert.' });
      }
      if (cfg.activeProviderId !== 'campay') {
        return res.status(403).json({ success: false, error: 'Le dépôt Mobile Money n\'est pas activé.' });
      }
      const refusal = await checkDepositAllowed(player.uid, req.body?.amount, async () =>
        // Seuls les dépôts lancés aujourd'hui comptent : un paiement abandonné un autre jour ne doit pas réduire la limite du jour.
        (await listPendingDeposits(player.uid, 50))
          .filter((d) => dateKeyFor(d.createdAt) === dateKeyFor(Date.now()))
          .reduce((total, d) => total + d.amount, 0)
      );
      if (refusal) {
        return res.status(403).json({ success: false, error: refusal });
      }
      const result = await startCampayDeposit(createLiveCampayDeps(), {
        uid: player.uid,
        amount: req.body?.amount,
        phone: req.body?.phone,
      });
      const { httpStatus, message, ...rest } = result;
      res.status(httpStatus).json(result.success ? { ...rest, message } : { ...rest, error: message });
    } catch (err) {
      if (err instanceof DepositError || err instanceof CashLedgerError) {
        return res.status(400).json({ success: false, error: err.message });
      }
      console.error('[KoraCash] Dépôt Campay impossible.', err);
      res.status(500).json({ success: false, error: 'Dépôt impossible.' });
    }
  });

  // Kora Cash — dépôts Mobile Money du joueur encore en attente (pour les vérifier après avoir fermé la fenêtre)
  app.get('/api/cash/deposits/pending', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const deposits = await listPendingDeposits(player.uid);
      res.json({ success: true, deposits });
    } catch (err) {
      console.error('[KoraCash] Lecture des dépôts en attente impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des dépôts en attente impossible.' });
    }
  });

  // Kora Cash — « Vérifier mon paiement » : relit le paiement chez Campay et crédite seulement s'il est confirmé.
  // Pas de contrôle d'activation : un paiement déjà fait doit pouvoir être retrouvé même si Kora Cash est coupé depuis.
  app.post('/api/cash/deposit/:id/verify', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const result = await verifyMyDeposit(createLiveCampayDeps(), { uid: player.uid, depositId: req.params.id });
      const { httpStatus, message, ...rest } = result;
      res.status(httpStatus).json(result.success ? { ...rest, message } : { ...rest, error: message });
    } catch (err) {
      if (err instanceof DepositError || err instanceof CashLedgerError) {
        return res.status(400).json({ success: false, error: err.message });
      }
      console.error('[KoraCash] Vérification du dépôt impossible.', err);
      res.status(500).json({ success: false, error: 'Vérification impossible.' });
    }
  });

  // Kora Cash — notification de Campay (GET avec paramètres d'URL ou POST JSON). Publique par nature : la signature
  // est vérifiée puis le paiement relu chez Campay avant tout crédit. La réponse ne contient aucune donnée sensible.
  const campayWebhookHandler = async (req: any, res: any) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      // Un retrait porte son propre identifiant : la notification suit alors le service de retrait.
      if (isValidWithdrawalId(extractWebhookEvent(req.query, req.body).externalReference)) {
        const withdrawal = await handleWithdrawalWebhook(createLiveWithdrawalDeps(), { query: req.query, body: req.body });
        return res.status(withdrawal.httpStatus).json({ success: withdrawal.success });
      }
      const result = await handleCampayWebhook(createLiveCampayDeps(), { query: req.query, body: req.body });
      res.status(result.httpStatus).json({ success: result.success });
    } catch (err) {
      console.error('[KoraCash] Notification Campay : traitement impossible.', err);
      res.status(500).json({ success: false });
    }
  };
  app.get('/api/cash/campay/webhook', campayWebhookHandler);
  app.post('/api/cash/campay/webhook', campayWebhookHandler);

  // Kora Cash — protection du joueur connecté : ses limites, ses totaux du jour, sa pause en cours.
  app.get('/api/cash/protection', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      res.json({ success: true, protection: await getProtectionView(player.uid) });
    } catch (err) {
      console.error('[KoraCash] Lecture de la protection impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de tes limites impossible.' });
    }
  });

  app.post('/api/cash/protection/limit', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    const kind = req.body?.kind;
    if (kind !== 'deposit' && kind !== 'loss') {
      return res.status(400).json({ success: false, error: 'Limite inconnue.' });
    }
    try {
      const { delayed } = await setPersonalLimit(player.uid, kind, req.body?.value);
      res.json({ success: true, delayed, protection: await getProtectionView(player.uid) });
    } catch (err) {
      if (err instanceof ProtectionError) return res.status(400).json({ success: false, error: err.message });
      console.error('[KoraCash] Changement de limite impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Changement de limite impossible.' });
    }
  });

  app.post('/api/cash/protection/exclusion', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      await requestExclusion(player.uid, { kind: req.body?.kind, days: req.body?.days });
      res.json({ success: true, protection: await getProtectionView(player.uid) });
    } catch (err) {
      if (err instanceof ProtectionError) return res.status(400).json({ success: false, error: err.message });
      console.error('[KoraCash] Pause impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Pause impossible pour le moment.' });
    }
  });

  // Kora Cash — ce que la fenêtre du joueur doit savoir des tables : ouvertes ou non, niveaux, commission, sa table en cours.
  app.get('/api/cash/tables', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const { open, settings } = await getCashTablesAccess();
      res.json({
        success: true,
        enabled: open,
        betLevels: settings.betLevels,
        minBuyInMultiple: settings.minBuyInMultiple,
        maxBuyInMultiple: settings.maxBuyInMultiple,
        rakePercent: settings.rakePercent,
        consented: await hasCashTableConsent(player.uid),
        myTableCode: RoomManager.getCashSeatRoomCode(player.uid),
      });
    } catch (err) {
      console.error('[KoraCash] Lecture des tables impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des tables impossible.' });
    }
  });

  // Kora Cash — aperçu d'une table par son code, pour la page d'invitation. Lecture seule, compte Google requis.
  // Ne renvoie jamais de solde ni de capital, ni le nom des autres joueurs ; entrer à la table reste décidé par le serveur de salons.
  app.get('/api/cash/tables/preview', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const { open } = await getCashTablesAccess();
      if (!open) {
        res.json({ success: true, enabled: false });
        return;
      }
      const { limited, preview } = RoomManager.previewCashTable(player.uid, req.query.code);
      if (limited) {
        res.status(429).json({ success: false, error: 'Trop de tentatives. Patiente quelques secondes.' });
        return;
      }
      res.json({ success: true, enabled: true, preview });
    } catch (err) {
      console.error('[KoraCash] Aperçu de table impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de la table impossible.' });
    }
  });

  // Kora Cash — confirmation « 18 ans et argent réel » : la preuve est conservée côté serveur.
  app.post('/api/cash/tables/consent', async (req, res) => {
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      await recordCashTableConsent(player.uid);
      res.json({ success: true });
    } catch (err) {
      console.error('[KoraCash] Confirmation des tables non enregistrée.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement impossible.' });
    }
  });

  // Kora Cash — le retrait n'est ouvert qu'en démo, avec Campay actif : le serveur reste seul juge.
  async function isWithdrawalOpen(): Promise<boolean> {
    const [cfg, settings] = await Promise.all([getKoraCashConfig(), getWithdrawalSettings()]);
    return cfg.isEnabled && cfg.environment === 'DEMO' && cfg.activeProviderId === 'campay' && settings.enabled;
  }

  // Kora Cash — ce que la fenêtre du joueur doit savoir du retrait : ouvert ou non, frais, limites. Rien d'autre.
  app.get('/api/cash/withdrawal-settings', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const settings = await getWithdrawalSettings();
      res.json({
        success: true,
        enabled: await isWithdrawalOpen(),
        feePercent: settings.feePercent,
        maxPhones: settings.maxPhones,
        minAmount: WITHDRAWAL_DEMO_MIN_FCFA,
        maxAmount: WITHDRAWAL_DEMO_MAX_FCFA,
      });
    } catch (err) {
      console.error('[KoraCash] Lecture des réglages de retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des réglages impossible.' });
    }
  });

  // Kora Cash — carnet de numéros du joueur connecté.
  app.get('/api/cash/phones', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      res.json({ success: true, phones: await listPhones(player.uid) });
    } catch (err) {
      console.error('[KoraCash] Lecture du carnet de numéros impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de tes numéros impossible.' });
    }
  });

  app.post('/api/cash/phones', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    const phone = normalizeCameroonPhone(req.body?.phone);
    if (!phone.ok || !phone.phone) {
      return res.status(400).json({ success: false, error: phone.error || 'Numéro invalide.' });
    }
    try {
      const settings = await getWithdrawalSettings();
      const result = await addPhone(player.uid, phone.phone, settings.maxPhones);
      if (!result.ok) return res.status(400).json({ success: false, error: result.error });
      res.json({ success: true, phones: result.entries });
    } catch (err) {
      console.error('[KoraCash] Ajout du numéro impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Ajout du numéro impossible.' });
    }
  });

  app.delete('/api/cash/phones/:phone', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    const phone = normalizeCameroonPhone(req.params.phone);
    if (!phone.ok || !phone.phone) {
      return res.status(400).json({ success: false, error: phone.error || 'Numéro invalide.' });
    }
    try {
      // Un numéro qui attend de recevoir un retrait ne peut pas être retiré du carnet.
      const recent = await listPlayerWithdrawals(player.uid);
      const inUse = recent.some((w) => w.phone === phone.phone && !['SUCCESS', 'FAILED', 'CANCELLED'].includes(w.status));
      if (inUse) {
        return res.status(409).json({ success: false, error: 'Ce numéro attend un retrait en cours.' });
      }
      res.json({ success: true, phones: await removePhone(player.uid, phone.phone) });
    } catch (err) {
      console.error('[KoraCash] Retrait du numéro impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Suppression du numéro impossible.' });
    }
  });

  // Kora Cash — retraits du joueur connecté.
  app.get('/api/cash/withdrawals', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      const withdrawals = await listPlayerWithdrawals(player.uid);
      res.json({ success: true, withdrawals: withdrawals.map(toPublicWithdrawal) });
    } catch (err) {
      console.error('[KoraCash] Lecture des retraits impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de tes retraits impossible.' });
    }
  });

  app.post('/api/cash/withdrawal', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      if (!(await isWithdrawalOpen())) {
        return res.status(403).json({ success: false, error: 'Le retrait n\'est pas ouvert pour le moment.' });
      }
      sendWithdrawalResult(res, await requestWithdrawal(createLiveWithdrawalDeps(), { uid: player.uid, amount: req.body?.amount, phone: req.body?.phone }));
    } catch (err) {
      console.error('[KoraCash] Demande de retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Demande de retrait impossible.' });
    }
  });

  // Relecture et annulation restent possibles même si le retrait est coupé depuis : une demande en cours doit pouvoir aboutir.
  app.post('/api/cash/withdrawal/:id/verify', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      sendWithdrawalResult(res, await verifyMyWithdrawal(createLiveWithdrawalDeps(), { uid: player.uid, id: req.params.id }));
    } catch (err) {
      console.error('[KoraCash] Relecture du retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Relecture impossible.' });
    }
  });

  app.post('/api/cash/withdrawal/:id/cancel', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const player = await requireGooglePlayer(req, res);
    if (!player) return;
    try {
      sendWithdrawalResult(res, await cancelMyWithdrawal(createLiveWithdrawalDeps(), { uid: player.uid, id: req.params.id }));
    } catch (err) {
      console.error('[KoraCash] Annulation du retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Annulation impossible.' });
    }
  });

  return {
    invalidateCashPublicStatusCache: () => {
      cashPublicStatusCache = null;
    },
  };
}
