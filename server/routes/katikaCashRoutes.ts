import { randomBytes } from 'crypto';
import express, { type Express } from 'express';
import { createLiveWithdrawalDeps, readCampayBalance, testCampayConnection } from '../cash/campayClient';
import { AUDIT_CODES } from '../cash/cashAuditRules';
import { auditEnabled, listAuditFindings, readAuditState, requestFullCashAudit } from '../cash/cashAuditStore';
import { parseConfigPatch } from '../cash/cashConfigRules';
import { getKoraCashConfig, readKoraCashConfigStrict, updateKoraCashConfig } from '../cash/cashConfigStore';
import { buildJournalCsv, formatDoualaDateTime, parseJournalQuery, resolvePlayerFilter, scanJournal, toJournalLine } from '../cash/cashJournalRules';
import { getProviderCredentialsMasked, isCashSecretsKeyConfigured, saveProviderCredentials } from '../cash/cashSecrets';
import { parseCashTableSettingsPatch } from '../cash/cashTableRules';
import { getCashTableSettings, getLiveCashTableBook, listOpenCashSeats, listRecentCashParties, updateCashTableSettings } from '../cash/cashTableStore';
import { CashLedgerError } from '../cash/cashTypes';
import { applyDemoCleanup, previewDemoCleanup } from '../cash/demoCleanup';
import { totalDeduction } from '../cash/demoCleanupRules';
import { listRecentCampayDeposits } from '../cash/depositStore';
import {
  EMPTY_FINANCE_COUNTERS,
  addCounters,
  computeReconciliation,
  parseDashboardDays,
  parseFinanceSettingsPatch,
  parseManualBalance,
  parseOperatorWithdrawal,
  summarize,
} from '../cash/financeRules';
import {
  OperatorWithdrawalError,
  cancelOperatorWithdrawal,
  createOperatorWithdrawal,
  getFinanceDaily,
  getFinancePeriods,
  getFinanceSettings,
  getFinanceTotals,
  getLatestBaseline,
  getOwedToPlayers,
  listOperatorWithdrawals,
  listReconciliations,
  saveReconciliation,
  updateFinanceSettings,
} from '../cash/financeStore';
import { createLedgerBatchReader, getJournalLimits, loadJournalNames } from '../cash/journalStore';
import { maskPhone } from '../cash/phoneBookRules';
import { COLLUSION_REASON_LABELS, exclusionEnd, parseProtectionSettingsPatch, REVIEW_REASON_LABELS } from '../cash/protectionRules';
import {
  closeCollusionAlert,
  getPlayerProtection,
  getProtectionSettings,
  liftPlayerExclusion,
  listOpenCollusionAlerts,
  listWatchedPlayers,
  ProtectionError,
  setPlayerFreeze,
  updateProtectionSettings,
} from '../cash/protectionStore';
import { dateKeyFor, parseWithdrawalSettingsPatch } from '../cash/withdrawalRules';
import { approveWithdrawal, recheckWithdrawal, rejectWithdrawal, resolveWithdrawal } from '../cash/withdrawals';
import { getWithdrawalSettings, listRecentWithdrawals, updateWithdrawalSettings } from '../cash/withdrawalStore';
import { isQuotaError, katikaReadsBlocked, QUOTA_MESSAGE, READ_LIMIT_MESSAGE } from '../katika/activityData';
import { RoomManager } from '../rooms/roomManager';
import { sendWithdrawalResult } from './cashPlayerRoutes';

/**
 * Enregistre les routes administrateur Kora Cash (/api/katika/cash/*).
 * Doit être monté APRÈS `registerKatikaAdminRoutes` afin d'hériter du middleware `/api/katika`.
 */
export function registerKatikaCashRoutes(app: Express, deps: { invalidateCashPublicStatusCache: () => void }): void {
  // Texte d'erreur montré à l'admin Katika : jamais de secret dedans (cashSecrets ne met aucune valeur dans ses erreurs).
  function errorText(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).slice(0, 300);
  }

  // Kora Cash — identifiants prestataire (jamais exposés en clair)
  app.get('/api/katika/cash/providers/:provider/:environment', async (req, res) => {
    const { provider, environment } = req.params;
    if (!['campay', 'notchpay'].includes(provider) || !['demo', 'live'].includes(environment)) {
      return res.status(400).json({ success: false, error: 'Paramètres invalides.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    try {
      const masked = await getProviderCredentialsMasked(provider as any, environment as any);
      res.json({ success: true, credentials: masked, masterKeyConfigured: isCashSecretsKeyConfigured() });
    } catch (err) {
      console.error('[KoraCash] Lecture des identifiants impossible.', errorText(err));
      res.status(500).json({ success: false, error: `Lecture des identifiants impossible : ${errorText(err)}` });
    }
  });

  app.post('/api/katika/cash/providers/:provider/:environment', express.json(), async (req, res) => {
    const { provider, environment } = req.params;
    if (!['campay', 'notchpay'].includes(provider) || !['demo', 'live'].includes(environment)) {
      return res.status(400).json({ success: false, error: 'Paramètres invalides.' });
    }
    const fields = req.body?.fields;
    if (!fields || typeof fields !== 'object') {
      return res.status(400).json({ success: false, error: 'Champs manquants.' });
    }
    // Si le nom de la variable identifiant l'admin authentifié diffère de
    // req.katikaAdminUid ailleurs dans ce fichier, utilise la variable
    // réellement posée par le middleware d'auth Katika existant.
    const adminUid = (req as any).katikaUser?.uid || (req as any).katikaAdminUid || 'unknown';
    // Toute erreur revient à Katika : sans réponse, l'écran attendrait indéfiniment.
    try {
      await saveProviderCredentials(provider as any, environment as any, fields, adminUid);
      res.json({ success: true });
    } catch (err) {
      console.error('[KoraCash] Enregistrement des identifiants impossible.', errorText(err));
      res.status(500).json({ success: false, error: `Enregistrement impossible : ${errorText(err)}` });
    }
  });

  app.post('/api/katika/cash/providers/:provider/:environment/test', async (req, res) => {
    const { provider, environment } = req.params;
    if (provider !== 'campay') {
      return res.status(400).json({ success: false, error: 'Seul Campay est testable dans ce lot.' });
    }
    try {
      const result = await testCampayConnection(environment as any);
      res.json({ success: result.ok, message: result.message });
    } catch (err) {
      res.status(500).json({ success: false, message: `Test impossible : ${errorText(err)}` });
    }
  });

  // Kora Cash — correction des soldes fictifs de démo : aperçu (ne modifie rien), puis application confirmée par l'admin.
  app.get('/api/katika/cash/demo-cleanup', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const lines = await previewDemoCleanup();
      res.json({ success: true, lines, totalDeduction: totalDeduction(lines) });
    } catch (err) {
      console.error('[KoraCash] Aperçu de la correction des soldes de démo impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Aperçu de la correction impossible.' });
    }
  });

  app.post('/api/katika/cash/demo-cleanup', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.body?.confirm !== true) {
      return res.status(400).json({ success: false, error: 'Confirmation explicite requise.' });
    }
    try {
      const adminUid = (req as any).katikaUser?.uid || (req as any).katikaAdminUid || 'unknown';
      const result = await applyDemoCleanup(String(adminUid));
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[KoraCash] Correction des soldes de démo impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Correction impossible.' });
    }
  });

  // Kora Cash — audit d'intégrité des portefeuilles (lecture seule sur l'argent) : état, compteurs et fiches en écart.
  app.get('/api/katika/cash/audit', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (katikaReadsBlocked()) {
      return res.status(503).json({ success: false, code: 'READ_LIMIT', error: READ_LIMIT_MESSAGE });
    }
    try {
      // ?summary=1 : compteurs seulement (accueil de katika), sans relire les fiches.
      const summaryOnly = req.query.summary === '1';
      const [state, findings] = await Promise.all([readAuditState(), summaryOnly ? Promise.resolve([]) : listAuditFindings(100)]);
      const none = { errors: 0, infos: 0 };
      res.json({
        success: true,
        enabled: auditEnabled(),
        running: Boolean(state.lease && state.lease.until > Date.now()),
        lastRun: state.lastRun ?? null,
        lastFullCompletedAt: state.lastFullCompletedAt ?? null,
        full: state.full ? { active: state.full.active === true, startedAt: state.full.startedAt } : null,
        counts: { DEMO: state.counts?.DEMO ?? none, LIVE: state.counts?.LIVE ?? none },
        codes: AUDIT_CODES,
        findings,
      });
    } catch (err) {
      console.error('[CashAudit] Lecture impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de l\'audit impossible.' });
    }
  });

  // Lance (ou poursuit) un contrôle complet de tous les portefeuilles. Répond tout de suite ; la suite avance en arrière-plan.
  app.post('/api/katika/cash/audit/run', express.json(), (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!auditEnabled()) {
      return res.status(409).json({ success: false, error: 'L\'audit est désactivé dans les réglages.' });
    }
    if (katikaReadsBlocked()) {
      return res.status(503).json({ success: false, code: 'READ_LIMIT', error: READ_LIMIT_MESSAGE });
    }
    void requestFullCashAudit().catch((err) => console.warn('[CashAudit] Contrôle complet :', err instanceof Error ? err.message : String(err)));
    res.status(202).json({ success: true, started: true });
  });

  // Kora Cash — journal global des transactions (lecture seule). La période borne la requête ; type et joueur filtrent les lignes lues ;
  // le balayage s'arrête au plafond de lectures du registre. Ni e-mail ni téléphone ne sortent.
  async function readJournal(req: any, res: any, mode: 'page' | 'export') {
    res.setHeader('Cache-Control', 'no-store');
    if (katikaReadsBlocked()) {
      return res.status(503).json({ success: false, code: 'READ_LIMIT', error: READ_LIMIT_MESSAGE });
    }
    try {
      const cfg = await getKoraCashConfig();
      const parsed = parseJournalQuery(req.query || {}, Date.now(), cfg.environment === 'LIVE' ? 'LIVE' : 'DEMO');
      if (parsed.ok === false) return res.status(400).json({ success: false, error: parsed.error });
      const { query } = parsed;

      const names = await loadJournalNames();
      let uids: Set<string> | null = null;
      if (query.player) {
        uids = resolvePlayerFilter(query.player, names);
        if (uids.size === 0) {
          return res.json({ success: true, lines: [], nextCursor: null, scanned: 0, capped: false, from: query.from, to: query.to, environment: query.environment, playerNotFound: true });
        }
      }

      const limits = getJournalLimits();
      const result = await scanJournal(createLedgerBatchReader(query.environment, query.from, query.to), mode === 'export' ? null : query.cursor, {
        pageSize: mode === 'export' ? limits.exportMaxLines : limits.pageLines,
        maxReads: mode === 'export' ? limits.exportMaxReads : limits.maxReads,
        kinds: query.kinds,
        uids,
      });
      const lines = result.entries.map((entry) => toJournalLine(entry, names.get(entry.uid) ?? `Joueur #${entry.uid.replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase()}`));

      if (mode === 'export') {
        const admin = (req as any).katikaUser;
        // Plus de lignes existent au-delà de ce qui est écrit, ou le plafond de lectures a coupé le balayage.
        const truncated = result.nextCursor !== null;
        RoomManager.addAuditLog({
          id: 'cash_journal_export_' + Date.now().toString(36),
          timestamp: Date.now(),
          type: 'KATIKA_ACTION',
          severity: 'INFO',
          actor: String(admin?.email || admin?.uid || 'admin'),
          summary: `Export CSV du journal Kora Cash : ${lines.length} ligne(s)${truncated ? ' (incomplet)' : ''}`,
          details: { environment: query.environment, from: query.from, to: query.to, kinds: query.kinds, player: query.player, lines: lines.length, scanned: result.scanned, truncated },
        });
        const stamp = formatDoualaDateTime(Date.now()).slice(0, 16).replace(/[-: ]/g, '');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="journal-kora-cash-${query.environment.toLowerCase()}-${stamp}.csv"`);
        res.setHeader('X-Journal-Lines', String(lines.length));
        res.setHeader('X-Journal-Truncated', truncated ? '1' : '0');
        return res.send(buildJournalCsv(lines));
      }

      return res.json({
        success: true,
        lines,
        nextCursor: result.nextCursor,
        scanned: result.scanned,
        capped: result.capped,
        from: query.from,
        to: query.to,
        environment: query.environment,
      });
    } catch (err) {
      console.error('[KoraCash] Lecture du journal impossible.', err instanceof Error ? err.message : String(err));
      if (isQuotaError(err)) return res.status(503).json({ success: false, code: 'QUOTA', error: QUOTA_MESSAGE });
      return res.status(500).json({ success: false, error: 'Lecture du journal impossible.' });
    }
  }

  app.get('/api/katika/cash/journal', (req, res) => readJournal(req, res, 'page'));
  // Export : réservé au droit « Kora Cash : agir » (voir adminRights) et inscrit au journal d'audit.
  app.get('/api/katika/cash/journal/export', (req, res) => readJournal(req, res, 'export'));

  // Kora Cash — derniers dépôts Mobile Money et dernière réponse de Campay pour chacun (statut, opérateur, motif). Lecture seule.
  app.get('/api/katika/cash/campay-deposits', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const deposits = await listRecentCampayDeposits();
      res.json({ success: true, deposits });
    } catch (err) {
      console.error('[KoraCash] Lecture des dépôts Campay impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des dépôts impossible.' });
    }
  });

  // Kora Cash — file de suivi des retraits et décisions de l'admin. Les numéros restent masqués.
  app.get('/api/katika/cash/withdrawals', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const [withdrawals, settings] = await Promise.all([listRecentWithdrawals(), getWithdrawalSettings()]);
      res.json({
        success: true,
        settings,
        withdrawals: withdrawals.map((w) => ({
          id: w.id,
          uid: w.uid,
          amount: w.amount,
          fee: w.fee,
          net: w.net,
          phone: maskPhone(w.phone),
          status: w.status,
          autoApproved: w.autoApproved,
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
          note: w.note,
          reviewLabels: (w.reviewReasons || []).map((reason) => REVIEW_REASON_LABELS[reason as keyof typeof REVIEW_REASON_LABELS] || reason),
          campayStatus: w.campayStatus,
          campayOperator: w.campayOperator,
          campayReason: w.campayReason,
          decidedBy: w.decidedBy,
        })),
      });
    } catch (err) {
      console.error('[KoraCash] Lecture de la file des retraits impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des retraits impossible.' });
    }
  });

  // Finances : recettes et marge par période, ce qui est dû aux joueurs, derniers rapprochements.
  app.get('/api/katika/cash/finance', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const settings = await getFinanceSettings();
      const [periods, owed, reports, baseline] = await Promise.all([getFinancePeriods(settings), getOwedToPlayers(), listReconciliations(), getLatestBaseline()]);
      res.json({ success: true, settings, periods, owed, reports, hasBaseline: baseline !== null });
    } catch (err) {
      console.error('[KoraCash] Lecture des finances impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des finances impossible.' });
    }
  });

  // Tableau de bord des dépôts, retraits et du rake : l'environnement suit celui de Kora Cash (démo aujourd'hui, live demain).
  app.get('/api/katika/cash/dashboard', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const days = parseDashboardDays(req.query.days);
      const environment = (await getKoraCashConfig()).environment;
      const [settings, daily, totals, operatorWithdrawals] = await Promise.all([
        getFinanceSettings(),
        getFinanceDaily(environment, days),
        getFinanceTotals(environment),
        listOperatorWithdrawals(environment),
      ]);
      const windowCounters = daily.reduce((sum, point) => addCounters(sum, point.counters), { ...EMPTY_FINANCE_COUNTERS });
      res.json({
        success: true,
        environment,
        days,
        generatedAt: Date.now(),
        window: summarize(windowCounters, settings),
        total: summarize(totals, settings),
        daily: daily.map((point) => ({
          dateKey: point.dateKey,
          depositsGross: point.counters.depositsGross,
          withdrawalsNet: point.counters.withdrawalsNet,
          rake: point.counters.rake,
          operatorWithdrawals: point.counters.operatorWithdrawals,
        })),
        operatorWithdrawals,
      });
    } catch (err) {
      console.error('[KoraCash] Lecture du tableau de bord impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture du tableau de bord impossible.' });
    }
  });

  // Retrait que l'exploitant fait lui-même chez Campay : saisi à la main, tracé (auteur, heure), annulable.
  app.post('/api/katika/cash/operator-withdrawals', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = parseOperatorWithdrawal(req.body, Date.now(), dateKeyFor);
    if (!parsed.ok || !parsed.value) return res.status(400).json({ success: false, error: parsed.error || 'Saisie invalide.' });
    try {
      const environment = (await getKoraCashConfig()).environment;
      const withdrawal = await createOperatorWithdrawal(environment, parsed.value, String((req as any).katikaUser?.email || 'katika'));
      res.json({ success: true, withdrawal });
    } catch (err) {
      console.error('[KoraCash] Enregistrement du retrait de l’exploitant impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement impossible.' });
    }
  });

  app.post('/api/katika/cash/operator-withdrawals/:id/cancel', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const withdrawal = await cancelOperatorWithdrawal(req.params.id, String((req as any).katikaUser?.email || 'katika'));
      res.json({ success: true, withdrawal });
    } catch (err) {
      if (err instanceof OperatorWithdrawalError) return res.status(err.code === 'NOT_FOUND' ? 404 : 409).json({ success: false, error: err.message });
      console.error('[KoraCash] Annulation du retrait de l’exploitant impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Annulation impossible.' });
    }
  });

  app.post('/api/katika/cash/finance-settings', express.json(), async (req, res) => {
    const parsed = parseFinanceSettingsPatch(req.body);
    if (!parsed.ok || !parsed.patch) {
      return res.status(400).json({ success: false, error: parsed.error || 'Corps de requête invalide.' });
    }
    try {
      const settings = await updateFinanceSettings(parsed.patch, (req as any).katikaUser?.email as string | undefined);
      deps.invalidateCashPublicStatusCache();
      res.json({ success: true, settings });
    } catch (err) {
      console.error('[KoraCash] Enregistrement des réglages financiers impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement impossible.' });
    }
  });

  // Rapprochement à la demande. Un écart est seulement signalé : rien n'est gelé ni modifié ici.
  app.post('/api/katika/cash/reconciliation', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const isBaseline = req.body?.baseline === true;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    if (isBaseline && !note) {
      return res.status(400).json({ success: false, error: 'Indique pourquoi tu enregistres ce point de départ.' });
    }
    try {
      let campayBalance: number;
      let source: 'API' | 'MANUAL';
      if (req.body?.manualBalance !== undefined && req.body?.manualBalance !== null) {
        const manual = parseManualBalance(req.body.manualBalance);
        if (manual === null) return res.status(400).json({ success: false, error: 'Solde saisi invalide.' });
        campayBalance = manual;
        source = 'MANUAL';
      } else {
        const read = await readCampayBalance();
        if (read.kind !== 'OK') return res.status(200).json({ success: false, needsManual: true, error: read.message });
        campayBalance = read.balance;
        source = 'API';
      }
      const [settings, owed, counters, baseline] = await Promise.all([getFinanceSettings(), getOwedToPlayers(), getFinanceTotals(), getLatestBaseline()]);
      const result = computeReconciliation({
        campayBalance,
        owed: owed.owed,
        counters,
        baseline: isBaseline || !baseline ? null : { realMargin: baseline.realMargin, counters: baseline.counters },
        settings,
      });
      const now = Date.now();
      const doc = {
        id: `rec_${now}_${randomBytes(4).toString('hex')}`,
        environment: 'DEMO' as const,
        source,
        ...result,
        ...(isBaseline ? { expectedMargin: result.realMargin, gap: 0, alert: false } : {}),
        available: owed.available,
        locked: owed.locked,
        inFlight: owed.inFlight,
        inFlightCount: owed.inFlightCount,
        counters,
        isBaseline,
        ...(note ? { note } : {}),
        actor: String((req as any).katikaUser?.email || 'katika'),
        createdAt: now,
      };
      await saveReconciliation(doc);
      res.json({ success: true, report: doc });
    } catch (err) {
      console.error('[KoraCash] Rapprochement impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Rapprochement impossible.' });
    }
  });

  // Protection : réglages, joueurs gelés ou exclus, signalements de collusion ouverts.
  app.get('/api/katika/cash/protection', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const [settings, players, alerts] = await Promise.all([getProtectionSettings(), listWatchedPlayers(), listOpenCollusionAlerts()]);
      const now = Date.now();
      res.json({
        success: true,
        settings,
        players: players.map((p) => {
          const end = exclusionEnd(p, now);
          return {
            uid: p.uid,
            freeze: p.freeze ?? null,
            exclusion: end !== null && p.exclusion ? { ...p.exclusion, end: Number.isFinite(end) ? end : null } : null,
          };
        }),
        alerts: alerts.map((a) => ({ ...a, label: COLLUSION_REASON_LABELS[a.reason] })),
      });
    } catch (err) {
      console.error('[KoraCash] Lecture de la protection impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture de la protection impossible.' });
    }
  });

  app.post('/api/katika/cash/protection-settings', express.json(), async (req, res) => {
    const parsed = parseProtectionSettingsPatch(req.body);
    if (!parsed.ok || !parsed.patch) {
      return res.status(400).json({ success: false, error: parsed.error || 'Corps de requête invalide.' });
    }
    try {
      const settings = await updateProtectionSettings(parsed.patch, (req as any).katikaUser?.email as string | undefined);
      res.json({ success: true, settings });
    } catch (err) {
      console.error('[KoraCash] Enregistrement de la protection impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement impossible.' });
    }
  });

  app.post('/api/katika/cash/protection-players/:uid/:action', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = String((req as any).katikaUser?.email || 'katika');
    const uid = req.params.uid;
    try {
      if (!uid || uid.length > 128 || uid.includes('/')) {
        return res.status(400).json({ success: false, error: 'Identifiant joueur invalide.' });
      }
      switch (req.params.action) {
        case 'freeze':
          await setPlayerFreeze(uid, { frozen: true, actor, note: req.body?.note });
          break;
        case 'unfreeze':
          await setPlayerFreeze(uid, { frozen: false, actor, note: '' });
          break;
        case 'lift-exclusion':
          await liftPlayerExclusion(uid, { actor, note: req.body?.note });
          break;
        default:
          return res.status(404).json({ success: false, error: 'Action inconnue.' });
      }
      const player = await getPlayerProtection(uid);
      res.json({ success: true, liftAt: player.exclusion?.liftAt ?? null });
    } catch (err) {
      if (err instanceof ProtectionError) return res.status(400).json({ success: false, error: err.message });
      console.error('[KoraCash] Action de protection impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Action impossible.' });
    }
  });

  app.post('/api/katika/cash/collusion-alerts/:id/close', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await closeCollusionAlert(req.params.id, { actor: String((req as any).katikaUser?.email || 'katika'), note: req.body?.note });
      res.json({ success: true });
    } catch (err) {
      if (err instanceof ProtectionError) return res.status(400).json({ success: false, error: err.message });
      console.error('[KoraCash] Clôture du signalement impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Clôture impossible.' });
    }
  });

  // Tables Cash : réglages, tables en cours, sièges dont la table a disparu, commission des dernières parties.
  app.get('/api/katika/cash/tables', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const [settings, seats, parties] = await Promise.all([getCashTableSettings(), listOpenCashSeats(), listRecentCashParties()]);
      res.json({
        success: true,
        settings,
        tables: RoomManager.listCashTables(),
        strandedSeats: seats
          .filter((s) => !RoomManager.isCashTableLive(s.tableId))
          .map((s) => ({ tableId: s.tableId, uid: s.uid, roomCode: s.roomCode, betLevel: s.betLevel, buyInTotal: s.buyInTotal, openedAt: s.openedAt })),
        recentRake: { total: parties.reduce((sum, p) => sum + p.rake, 0), parties: parties.length },
      });
    } catch (err) {
      console.error('[KoraCash] Lecture du suivi des tables impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Lecture des tables impossible.' });
    }
  });

  app.post('/api/katika/cash/table-settings', express.json(), async (req, res) => {
    try {
      const parsed = parseCashTableSettingsPatch(req.body, await getCashTableSettings());
      if (!parsed.ok || !parsed.patch) {
        return res.status(400).json({ success: false, error: parsed.error || 'Corps de requête invalide.' });
      }
      const settings = await updateCashTableSettings(parsed.patch, (req as any).katikaUser?.email as string | undefined);
      res.json({ success: true, settings });
    } catch (err) {
      console.error('[KoraCash] Enregistrement des réglages des tables impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement des réglages impossible.' });
    }
  });

  // Rend l'argent d'un siège dont la table n'existe plus. Le montant vient du registre, jamais de la requête.
  app.post('/api/katika/cash/table-seats/:tableId/:uid/refund', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { tableId, uid } = req.params;
    if (RoomManager.isCashTableLive(tableId)) {
      return res.status(409).json({ success: false, error: 'Cette table est encore en cours : ferme-la d’abord, le capital sera rendu automatiquement.' });
    }
    try {
      const amount = await getLiveCashTableBook().adminRefund({ tableId, uid, actor: String((req as any).katikaUser?.email || 'katika') });
      res.json({ success: true, amount });
    } catch (err) {
      console.error('[KoraCash] Remboursement de siège impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: err instanceof CashLedgerError ? err.message : 'Remboursement impossible.' });
    }
  });

  app.post('/api/katika/cash/withdrawal-settings', express.json(), async (req, res) => {
    const parsed = parseWithdrawalSettingsPatch(req.body);
    if (!parsed.ok || !parsed.patch) {
      return res.status(400).json({ success: false, error: parsed.error || 'Corps de requête invalide.' });
    }
    try {
      const settings = await updateWithdrawalSettings(parsed.patch, (req as any).katikaUser?.email as string | undefined);
      res.json({ success: true, settings });
    } catch (err) {
      console.error('[KoraCash] Enregistrement des réglages de retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Enregistrement des réglages impossible.' });
    }
  });

  app.post('/api/katika/cash/withdrawals/:id/:action', express.json(), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = String((req as any).katikaUser?.email || 'katika');
    const depsWithdrawal = createLiveWithdrawalDeps();
    const id = req.params.id;
    try {
      switch (req.params.action) {
        case 'approve':
          return sendWithdrawalResult(res, await approveWithdrawal(depsWithdrawal, { id, actor }));
        case 'reject':
          return sendWithdrawalResult(res, await rejectWithdrawal(depsWithdrawal, { id, actor, note: req.body?.note }));
        case 'recheck':
          return sendWithdrawalResult(res, await recheckWithdrawal(depsWithdrawal, { id }));
        case 'resolve':
          return sendWithdrawalResult(res, await resolveWithdrawal(depsWithdrawal, { id, outcome: req.body?.outcome, actor }));
        default:
          return res.status(404).json({ success: false, error: 'Action inconnue.' });
      }
    } catch (err) {
      console.error('[KoraCash] Action sur un retrait impossible.', err instanceof Error ? err.message : String(err));
      res.status(500).json({ success: false, error: 'Action impossible.' });
    }
  });

  // Kora Cash — configuration générale (activation, prestataire actif, environnement), réservée à l'admin Katika.
  app.get('/api/katika/cash/config', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const config = await readKoraCashConfigStrict();
      res.json({ success: true, config });
    } catch (err) {
      console.error('[KoraCash] Lecture de la configuration impossible.', err);
      res.status(500).json({ success: false, error: `Lecture de la configuration Kora Cash impossible : ${errorText(err)}` });
    }
  });

  app.post('/api/katika/cash/config', express.json(), async (req, res) => {
    const parsed = parseConfigPatch(req.body);
    if (!parsed.ok || !parsed.patch) {
      return res.status(400).json({ success: false, error: parsed.error || 'Corps de requête invalide.' });
    }
    try {
      const actorEmail = (req as any).katikaUser?.email as string | undefined;
      const config = await updateKoraCashConfig(parsed.patch, actorEmail);
      deps.invalidateCashPublicStatusCache();
      res.json({ success: true, config });
    } catch (err) {
      console.error('[KoraCash] Enregistrement de la configuration impossible.', err);
      res.status(500).json({ success: false, error: 'Enregistrement de la configuration Kora Cash impossible.' });
    }
  });
}
