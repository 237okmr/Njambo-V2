import express, { type Express } from 'express';
import { isKoraMoment } from '../../src/katika/visual/situation';
import { handleAdminChatMessage, streamAdminChatMessage } from '../aiAdminChat';
import { generateVisualVariants } from '../aiVisual';
import { analyzeAuthRows, sumAuthDays } from '../diagnostics/authStatsRules';
import { readAuthDays } from '../diagnostics/authStatsStore';
import { analyzeBootFamilies, sumBootDays } from '../diagnostics/bootStatsRules';
import { readBootDays } from '../diagnostics/bootStatsStore';
import { firestoreCrashStore } from '../diagnostics/crashReportStore';
import { analyzeInviteRows, sumInviteDays } from '../diagnostics/inviteStatsRules';
import { readInviteDays } from '../diagnostics/inviteStatsStore';
import { persistEngineConfigToStore } from '../engine/configStore';
import { getEngineConfig, getEngineConfigVersion } from '../engine/engineConfig';
import { PARAM_BY_KEY } from '../engine/engineParams';
import { getFirebaseAdminAppDb, getFirebaseAdminAuth, setAdminUserClaim, verifyFirebaseIdToken } from '../firebaseAdmin';
import { isActivityFailure, katikaActivityData, readStopThreshold, toActivityBucket } from '../katika/activityData';
import { adminRegistry, listAdminEntries, readAdminEntry, writeAdminEntry } from '../katika/adminRegistry';
import { ADMIN_TEMPLATES, AdminTemplateId, isAllowed, isTemplateId, KatikaPermission, PERMISSION_LABELS, routeRequirement, sanitizePermissions } from '../katika/adminRights';
import { createAiLimiter } from '../katika/aiLimiter';
import { buildClientAudit, katikaAuditStore, mergeAuditLogs } from '../katika/auditStore';
import { getClientReads } from '../katika/clientReads';
import { deleteThread, listThreads, sanitizeThread, saveThread, threadsToPrune } from '../katika/copilotThreads';
import { DASHBOARD_MAX_RECORDS, isDashboardFailure, katikaDashboardData, readWarnThreshold, toDashboardPart } from '../katika/dashboardData';
import { getReadBudget, recordServerReads } from '../katika/readBudget';
import { sanitizeRankTitles, summarizeUsers } from '../katika/usersSummary';
import { computeRepairPlan } from '../profileRepair';
import { listKoraMoments } from '../rooms/koraMomentStore';
import { createFirestoreLegacyStore, runLegacyAction } from '../rooms/legacyRecords';
import { RoomManager } from '../rooms/roomManager';

/**
 * Enregistre le middleware d'authentification/RBAC `/api/katika` et toutes les routes
 * d'administration Katika, télémétrie admin, copilote IA et génération de visuels.
 */
export function registerKatikaAdminRoutes(app: Express): void {
  // Katika Admin Auth Protection Middleware (Firebase ID Token verification)
  const KATIKA_ADMIN_EMAIL = (process.env.KATIKA_ADMIN_EMAIL || '237okmr@gmail.com').toLowerCase();
  app.use('/api/katika', async (req, res, next) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      console.warn('[Katika Admin Auth] Refus d\'accès 401: En-tête Authorization: Bearer <jeton> manquant ou invalide.', { path: req.path });
      return res.status(401).json({
        success: false,
        error: 'Accès administrateur Katika Master non autorisé. Jeton Bearer d\'identité Firebase requis.',
      });
    }

    const token = authHeader.substring(7).trim();
    if (!token) {
      console.warn('[Katika Admin Auth] Refus d\'accès 401: Jeton Bearer vide.', { path: req.path });
      return res.status(401).json({
        success: false,
        error: 'Accès administrateur Katika Master non autorisé. Jeton Bearer vide.',
      });
    }

    const verified = await verifyFirebaseIdToken(token);
    if (!verified || !verified.uid) {
      console.warn('[Katika Admin Auth] Refus d\'accès 401: Jeton ID Firebase invalide, expiré ou corrompu.', { path: req.path });
      return res.status(401).json({
        success: false,
        error: 'Accès administrateur Katika Master non autorisé. Jeton ID Firebase invalide ou expiré.',
      });
    }

    const email = (verified.email || '').toLowerCase().trim();
    if (verified.emailVerified !== true) {
      return res.status(401).json({ success: false, error: 'Accès refusé : adresse e-mail non vérifiée.' });
    }

    // Le propriétaire a tous les droits ; un admin ajouté n'a que ceux de sa fiche, relue régulièrement (server/katika/adminRegistry.ts).
    const isOwner = email === KATIKA_ADMIN_EMAIL;
    let permissions: KatikaPermission[] = [];
    if (!isOwner) {
      let entry;
      try {
        entry = await adminRegistry.get(verified.uid);
      } catch (err) {
        console.warn('[Katika Admin Auth] Fiche admin illisible.', err instanceof Error ? err.message : String(err));
        return res.status(503).json({ success: false, error: 'Droits illisibles pour le moment, réessaie dans un instant.' });
      }
      if (!entry || entry.status !== 'ACTIVE') {
        console.warn(`[Katika Admin Auth] Refus 401 : compte sans accès katika (uid: ${verified.uid}).`, { path: req.path });
        return res.status(401).json({ success: false, error: 'Accès refusé : ce compte n\'a pas accès à katika.' });
      }
      permissions = entry.permissions;
    }

    // Refus par défaut : une route non classée dans server/katika/adminRights.ts est réservée au propriétaire.
    if (!isAllowed({ isOwner, permissions }, routeRequirement(req.method, req.path))) {
      console.warn(`[Katika Admin Auth] Refus 403 ${req.method} ${req.path} (uid: ${verified.uid}).`);
      return res.status(403).json({ success: false, error: 'Tu n\'as pas le droit de faire cette action.' });
    }

    (req as any).katikaUser = { uid: verified.uid, email, isOwner, permissions };
    return next();
  });

  // Droits du compte connecté : l'écran s'en sert pour n'afficher que ce qui est permis (le serveur reste seul juge).
  app.get('/api/katika/me', (req, res) => {
    const user = (req as any).katikaUser;
    res.json({ success: true, uid: user.uid, email: user.email, isOwner: user.isOwner, permissions: user.permissions });
  });

  // Gestion des administrateurs : propriétaire seul (classé OWNER dans server/katika/adminRights.ts).
  app.get('/api/katika/admins', async (_req, res) => {
    try {
      const admins = await listAdminEntries();
      res.json({ success: true, admins, templates: ADMIN_TEMPLATES, permissionLabels: PERMISSION_LABELS, timestamp: Date.now() });
    } catch (err: any) {
      console.error('[Katika Admins] Lecture du registre impossible :', err);
      res.status(500).json({ success: false, error: 'Lecture des administrateurs impossible.' });
    }
  });

  /** Droits demandés : liste explicite, sinon ceux du modèle (lecture seule par défaut). */
  function requestedRights(body: any): { template: string; permissions: KatikaPermission[] } {
    if (Array.isArray(body?.permissions)) {
      return { template: isTemplateId(body.template) ? body.template : 'CUSTOM', permissions: sanitizePermissions(body.permissions) };
    }
    const rawTemplate: unknown = body?.template;
    const template: AdminTemplateId = isTemplateId(rawTemplate) ? rawTemplate : 'READ_ONLY';
    return { template, permissions: [...ADMIN_TEMPLATES[template].permissions] };
  }

  app.post('/api/katika/admins', express.json(), async (req, res) => {
    const owner = (req as any).katikaUser;
    const targetEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!targetEmail) {
      return res.status(400).json({ success: false, error: 'L\'adresse e-mail est requise.' });
    }
    if (targetEmail === KATIKA_ADMIN_EMAIL) {
      return res.status(400).json({ success: false, error: 'Le propriétaire a déjà tous les droits.' });
    }
    try {
      const account = await getFirebaseAdminAuth().getUserByEmail(targetEmail);
      const { template, permissions } = requestedRights(req.body);
      const now = new Date().toISOString();
      const entry = {
        uid: account.uid,
        email: account.email || targetEmail,
        status: 'ACTIVE' as const,
        template: template as any,
        permissions,
        grantedAt: now,
        grantedBy: owner.email,
        updatedAt: now,
        reason: String(req.body?.reason || '').slice(0, 300) || undefined,
      };
      await writeAdminEntry(entry);
      RoomManager.addAuditLog({
        id: 'adm_grant_' + Date.now().toString(36),
        timestamp: Date.now(),
        type: 'CONFIG_CHANGE',
        severity: 'WARNING',
        actor: owner.email,
        summary: `Accès katika accordé à ${entry.email} (${permissions.length} droit(s))`,
        details: { uid: entry.uid, email: entry.email, template, permissions },
      });
      return res.json({ success: true, admin: entry });
    } catch (err: any) {
      console.error('[Katika Admins] Ajout impossible :', err);
      if (err?.code === 'auth/user-not-found') {
        return res.status(404).json({
          success: false,
          error: `Aucun compte Google connu pour « ${targetEmail} » : la personne doit d'abord se connecter une fois au jeu.`,
        });
      }
      return res.status(500).json({ success: false, error: err?.message || 'Ajout impossible.' });
    }
  });

  app.put('/api/katika/admins/:uid', express.json(), async (req, res) => {
    const owner = (req as any).katikaUser;
    try {
      const current = await readAdminEntry(String(req.params.uid));
      if (!current) return res.status(404).json({ success: false, error: 'Administrateur introuvable.' });
      const { template, permissions } = requestedRights(req.body);
      const entry = { ...current, template: template as any, permissions, updatedAt: new Date().toISOString() };
      await writeAdminEntry(entry);
      RoomManager.addAuditLog({
        id: 'adm_rights_' + Date.now().toString(36),
        timestamp: Date.now(),
        type: 'CONFIG_CHANGE',
        severity: 'WARNING',
        actor: owner.email,
        summary: `Droits katika modifiés pour ${current.email}`,
        details: { uid: current.uid, before: current.permissions, after: permissions },
      });
      return res.json({ success: true, admin: entry });
    } catch (err: any) {
      console.error('[Katika Admins] Modification impossible :', err);
      return res.status(500).json({ success: false, error: err?.message || 'Modification impossible.' });
    }
  });

  app.delete('/api/katika/admins/:uid', async (req, res) => {
    const owner = (req as any).katikaUser;
    const uid = String(req.params.uid || '');
    try {
      const current = await readAdminEntry(uid);
      if (!current) return res.status(404).json({ success: false, error: 'Administrateur introuvable.' });
      const now = new Date().toISOString();
      await writeAdminEntry({ ...current, status: 'REVOKED', permissions: [], revokedAt: now, revokedBy: owner.email, updatedAt: now });
      // Ancien droit global (claim « admin ») : retiré s'il existe encore, sans bloquer le retrait si l'opération échoue.
      setAdminUserClaim({ uid }, false).catch((err) =>
        console.warn('[Katika Admins] Ancien droit global non retiré :', err instanceof Error ? err.message : String(err))
      );
      RoomManager.addAuditLog({
        id: 'adm_revoke_' + Date.now().toString(36),
        timestamp: Date.now(),
        type: 'CONFIG_CHANGE',
        severity: 'WARNING',
        actor: owner.email,
        summary: `Accès katika retiré à ${current.email}`,
        details: { uid, email: current.email },
      });
      return res.json({ success: true, uid, email: current.email });
    } catch (err: any) {
      console.error('[Katika Admins] Retrait impossible :', err);
      return res.status(500).json({ success: false, error: err?.message || 'Retrait impossible.' });
    }
  });

  // Historique cloud d'un joueur (lecture seule, droits serveur) : alimente le diagnostic du dossier joueur de katika.
  // Protégé par le middleware admin ci-dessus ; ne renvoie que les champs utiles au diagnostic.
  app.get('/api/katika/player-history/:uid', async (req, res) => {
    try {
      const uid = String(req.params.uid || '').trim();
      if (!uid || uid.length > 128 || uid.includes('/')) {
        return res.status(400).json({ success: false, error: 'Identifiant joueur invalide.' });
      }
      const adminDb = getFirebaseAdminAppDb();
      const snap = await adminDb
        .collection('users')
        .doc(uid)
        .collection('history')
        .orderBy('createdAt', 'desc')
        .limit(300)
        .get();
      const items = snap.docs.map((d) => {
        const x = d.data() as any;
        return {
          mode: typeof x.mode === 'string' ? x.mode : null,
          recordType: typeof x.recordType === 'string' ? x.recordType : null,
          isWinner: x.isWinner === true,
          createdAt: typeof x.createdAt === 'number' ? x.createdAt : null,
          masteryPointsAwarded: typeof x.masteryPointsAwarded === 'number' ? x.masteryPointsAwarded : null,
        };
      });
      return res.json({ success: true, items });
    } catch (err: any) {
      console.error('[Katika] Lecture historique joueur impossible:', err);
      return res.status(500).json({ success: false, error: err?.message || 'Lecture de l\'historique impossible.' });
    }
  });

  // Réparation d'un profil joueur en retard sur son journal (droits serveur, réservée à katika par le middleware admin ci-dessus).
  // Corps : { apply?: boolean, alreadyCredited?: number, targets?: { manchesWon, partiesWon, koraCount } }.
  // Sans apply=true, renvoie seulement l'aperçu avant/après (aucune écriture).
  app.post('/api/katika/repair-profile/:uid', async (req, res) => {
    try {
      const uid = String(req.params.uid || '').trim();
      if (!uid || uid.length > 128 || uid.includes('/')) {
        return res.status(400).json({ success: false, error: 'Identifiant joueur invalide.' });
      }
      const body: any = req.body || {};
      const t: any = body.targets || {};
      const targets = {
        manchesWon: typeof t.manchesWon === 'number' ? t.manchesWon : undefined,
        partiesWon: typeof t.partiesWon === 'number' ? t.partiesWon : undefined,
        koraCount: typeof t.koraCount === 'number' ? t.koraCount : undefined,
      };
      const alreadyCredited = typeof body.alreadyCredited === 'number' && isFinite(body.alreadyCredited) ? body.alreadyCredited : 0;
      const adminDb = getFirebaseAdminAppDb();
      const userRef = adminDb.collection('users').doc(uid);
      const userSnap = await userRef.get();
      if (!userSnap.exists) {
        return res.status(404).json({ success: false, error: 'Profil cloud introuvable.' });
      }
      const histSnap = await userRef.collection('history').orderBy('createdAt', 'desc').limit(300).get();
      const journal = histSnap.docs.map((d) => {
        const x = d.data() as any;
        return {
          mode: typeof x.mode === 'string' ? x.mode : null,
          recordType: typeof x.recordType === 'string' ? x.recordType : null,
          isWinner: x.isWinner === true,
          createdAt: typeof x.createdAt === 'number' ? x.createdAt : null,
          masteryPointsAwarded: typeof x.masteryPointsAwarded === 'number' ? x.masteryPointsAwarded : null,
        };
      });
      const plan = computeRepairPlan(userSnap.data(), journal, targets, alreadyCredited, Date.now());
      if (body.apply !== true) {
        return res.json({ success: true, applied: false, plan });
      }
      if (plan.nothingToDo) {
        return res.json({ success: true, applied: false, plan });
      }
      const patch: Record<string, any> = {
        'stats.masteryScore': plan.scoreAfter,
        soloDaily: plan.soloDailyAfter,
        updatedAt: Date.now(),
      };
      plan.counters.forEach((c) => {
        patch[`stats.${c.key}`] = c.after;
      });
      await userRef.update(patch);
      console.log('[Katika] Profil joueur réparé', { uid, scoreBefore: plan.scoreBefore, scoreAfter: plan.scoreAfter, counters: plan.counters.length });
      return res.json({ success: true, applied: true, plan });
    } catch (err: any) {
      console.error('[Katika] Réparation du profil impossible:', err);
      return res.status(500).json({ success: false, error: err?.message || 'Réparation impossible.' });
    }
  });

  // Actions sur un joueur, faites par le serveur : un admin ajouté n'a aucun accès direct à la base.
  async function playerAction(req: any, res: any, action: 'VALIDATE' | 'BOT' | 'DELETE') {
    const uid = String(req.params.uid || '').trim();
    if (!uid || uid.length > 128 || uid.includes('/')) {
      return res.status(400).json({ success: false, error: 'Identifiant joueur invalide.' });
    }
    try {
      const ref = getFirebaseAdminAppDb().collection('users').doc(uid);
      if (action === 'DELETE') await ref.delete();
      else if (action === 'BOT') await ref.set({ isBot: true, updatedAt: Date.now() }, { merge: true });
      else await ref.set({ isGuest: false, authProvider: 'google.com', isBot: false, updatedAt: Date.now() }, { merge: true });
      RoomManager.addAuditLog({
        id: `adm_player_${action.toLowerCase()}_${Date.now().toString(36)}`,
        timestamp: Date.now(),
        type: 'KATIKA_ACTION',
        severity: action === 'DELETE' ? 'CRITICAL' : 'WARNING',
        actor: req.katikaUser.email,
        summary:
          action === 'DELETE'
            ? `Suppression définitive du compte ${uid} de la base /users`
            : action === 'BOT'
            ? `Compte ${uid} marqué comme robot`
            : `Validation manuelle Palmarès pour le compte ${uid}`,
        details: { playerId: uid, action },
      });
      return res.json({ success: true, uid });
    } catch (err: any) {
      console.error('[Katika] Action joueur impossible :', err);
      return res.status(500).json({ success: false, error: err?.message || 'Action impossible.' });
    }
  }
  app.post('/api/katika/players/:uid/leaderboard-validate', (req, res) => playerAction(req, res, 'VALIDATE'));
  app.post('/api/katika/players/:uid/mark-bot', (req, res) => playerAction(req, res, 'BOT'));
  app.delete('/api/katika/players/:uid', (req, res) => playerAction(req, res, 'DELETE'));

  // Carnet de bord : lu et écrit par le serveur (collection fermée aux téléphones).
  const notesRef = () => getFirebaseAdminAppDb().collection('katika_admin_notes');
  const NOTE_TYPES = ['BUG', 'FEEDBACK', 'IDEE', 'ROADMAP', 'TACHE'];
  const NOTE_PRIORITIES = ['P1', 'P2', 'P3'];
  const NOTE_STATUSES = ['OUVERT', 'EN_COURS', 'FAIT'];
  function cleanNotePatch(body: any): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (NOTE_TYPES.includes(body?.type)) patch.type = body.type;
    if (typeof body?.title === 'string') patch.title = body.title.trim().slice(0, 120);
    if (typeof body?.details === 'string') patch.details = body.details.trim().slice(0, 600);
    if (NOTE_PRIORITIES.includes(body?.priority)) patch.priority = body.priority;
    if (NOTE_STATUSES.includes(body?.status)) patch.status = body.status;
    if (typeof body?.source === 'string') patch.source = body.source.trim().slice(0, 120);
    return patch;
  }
  app.get('/api/katika/notes', async (_req, res) => {
    try {
      const snap = await notesRef().orderBy('createdAt', 'desc').limit(100).get();
      recordServerReads(snap.size);
      res.json({ success: true, notes: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Lecture du carnet impossible.' });
    }
  });
  app.post('/api/katika/notes', express.json(), async (req, res) => {
    const patch = cleanNotePatch(req.body);
    if (!patch.title) return res.status(400).json({ success: false, error: 'Titre requis.' });
    const now = Date.now();
    const id = `n_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const note = { type: 'TACHE', priority: 'P2', status: 'OUVERT', ...patch, createdAt: now, updatedAt: now, createdBy: (req as any).katikaUser.email };
    try {
      await notesRef().doc(id).set(note);
      res.json({ success: true, note: { id, ...note } });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Création impossible.' });
    }
  });
  app.patch('/api/katika/notes/:id', express.json(), async (req, res) => {
    try {
      await notesRef().doc(String(req.params.id)).update({ ...cleanNotePatch(req.body), updatedAt: Date.now() });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Modification impossible.' });
    }
  });
  app.delete('/api/katika/notes/:id', async (req, res) => {
    try {
      await notesRef().doc(String(req.params.id)).delete();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Suppression impossible.' });
    }
  });

  // Réglages du copilote (liens, ton, hashtags) : document lisible par tous, écrit par le serveur seulement. Jamais de clé.
  app.post('/api/katika/copilot-settings', express.json(), async (req, res) => {
    const settings = req.body?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return res.status(400).json({ success: false, error: 'Réglages invalides.' });
    }
    const { geminiApiKey, apiKey, ...clean } = settings as Record<string, unknown>;
    const json = JSON.stringify(clean);
    if (json.length > 20000) return res.status(400).json({ success: false, error: 'Réglages trop volumineux.' });
    try {
      await getFirebaseAdminAppDb().collection('katika_settings').doc('copilot_config').set(JSON.parse(json), { merge: true });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Enregistrement impossible.' });
    }
  });

  app.get('/api/katika/live-metrics', (_req, res) => {
    const telemetry = RoomManager.getLiveTelemetry();
    res.json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      memoryUsageMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      telemetry,
      timestamp: Date.now(),
    });
  });

  app.get('/api/katika/game-history', (_req, res) => {
    res.json({
      status: 'ok',
      records: RoomManager.getMatchHistory(),
      timestamp: Date.now(),
    });
  });

  app.post('/api/katika/matches', express.json(), (req, res) => {
    const { record } = req.body || {};
    if (record && record.id) {
      RoomManager.recordFinishedMatch(record);
    }
    res.json({ success: true });
  });

  // Plantages des navigateurs (lecture et suivi par les administrateurs ; droit « journal »).
  // Démarrages : compteurs par type d'appareil sur les n derniers jours, avec les types suspects (démarrent sans afficher l'accueil).
  app.get('/api/katika/boot-stats', async (req, res) => {
    try {
      const cfg = getEngineConfig();
      const days = Math.max(1, Math.min(90, Math.floor(Number(req.query.days)) || 7));
      const thresholds = {
        minStarts: Number(cfg.bootStatsMinStarts ?? 30),
        gapPoints: Number(cfg.bootStatsGapPoints ?? 25),
      };
      const rows = analyzeBootFamilies(sumBootDays(await readBootDays(days)), thresholds);
      res.json({
        success: true,
        days,
        thresholds,
        totalStarted: rows.reduce((n, r) => n + r.started, 0),
        totalHome: rows.reduce((n, r) => n + r.home, 0),
        suspects: rows.filter((r) => r.suspect).length,
        families: rows,
      });
    } catch {
      res.status(500).json({ success: false, error: 'Lecture impossible.' });
    }
  });
  // Parcours d'invitation : compteurs par type d'appareil et canal sur les n derniers jours, avec les groupes suspects (échecs techniques).
  app.get('/api/katika/invite-stats', async (req, res) => {
    try {
      const cfg = getEngineConfig();
      const days = Math.max(1, Math.min(90, Math.floor(Number(req.query.days)) || 7));
      const thresholds = {
        minClicks: Number(cfg.inviteStatsMinClicks ?? 20),
        gapPoints: Number(cfg.inviteStatsGapPoints ?? 25),
      };
      const rows = analyzeInviteRows(sumInviteDays(await readInviteDays(days)), thresholds);
      const total = (pick: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + pick(r), 0);
      res.json({
        success: true,
        days,
        thresholds,
        totals: {
          opened: total((r) => r.opened),
          cardShown: total((r) => r.cardShown),
          clicks: total((r) => r.clicks),
          later: total((r) => r.later),
          joined: total((r) => r.joined),
          normalRefusals: total((r) => r.normalRefusals),
          technicalFailures: total((r) => r.technicalFailures),
          noAnswer: total((r) => r.noAnswer),
        },
        suspects: rows.filter((r) => r.suspect).length,
        groups: rows,
      });
    } catch {
      res.status(500).json({ success: false, error: 'Lecture impossible.' });
    }
  });
  // Connexion Google : compteurs par type d'appareil et domaine de connexion sur les n derniers jours, avec les groupes suspects.
  app.get('/api/katika/auth-stats', async (req, res) => {
    try {
      const cfg = getEngineConfig();
      const days = Math.max(1, Math.min(90, Math.floor(Number(req.query.days)) || 7));
      const thresholds = {
        minAttempts: Number(cfg.authStatsMinAttempts ?? 20),
        gapPoints: Number(cfg.authStatsGapPoints ?? 25),
      };
      const rows = analyzeAuthRows(sumAuthDays(await readAuthDays(days)), thresholds);
      const total = (pick: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + pick(r), 0);
      res.json({
        success: true,
        days,
        thresholds,
        redirectEnabled: cfg.authRedirectEnabled === true,
        totals: {
          popupStarts: total((r) => r.popupStarts),
          popupOk: total((r) => r.popupOk),
          popupTechnicalFailures: total((r) => r.popupTechnicalFailures),
          popupAbandons: total((r) => r.popupAbandons),
          redirectStarts: total((r) => r.redirectStarts),
          redirectOk: total((r) => r.redirectOk),
          redirectFailures: total((r) => r.redirectFailures),
          redirectLost: total((r) => r.redirectLost),
        },
        suspects: rows.filter((r) => r.suspect).length,
        groups: rows,
      });
    } catch {
      res.status(500).json({ success: false, error: 'Lecture impossible.' });
    }
  });
  app.get('/api/katika/crashes', async (_req, res) => {
    try {
      res.json({ success: true, crashes: await firestoreCrashStore.list() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Lecture des plantages impossible.' });
    }
  });
  app.post('/api/katika/crashes/:signature/resolve', express.json(), async (req, res) => {
    try {
      await firestoreCrashStore.setResolved(String(req.params.signature), req.body?.resolved !== false);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Modification impossible.' });
    }
  });
  app.delete('/api/katika/crashes/:signature', async (req, res) => {
    try {
      await firestoreCrashStore.remove(String(req.params.signature));
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Suppression impossible.' });
    }
  });
  app.delete('/api/katika/crashes', async (_req, res) => {
    try {
      res.json({ success: true, removed: await firestoreCrashStore.removeResolved() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Nettoyage impossible.' });
    }
  });

  // Audit Logs API
  app.get('/api/katika/audit-logs', async (_req, res) => {
    const history = await katikaAuditStore.getHistory();
    res.json({
      status: 'ok',
      logs: mergeAuditLogs(RoomManager.getAuditLogs(), history.logs),
      durable: { loaded: history.loaded, message: history.message },
      timestamp: Date.now(),
    });
  });

  // L'auteur est le compte connecté, jamais une valeur envoyée par le navigateur.
  app.post('/api/katika/audit-logs', express.json(), (req, res) => {
    const actor = String((req as any).katikaUser?.email || 'katika');
    const entry = buildClientAudit(req.body?.log, actor, Date.now());
    if (entry) {
      RoomManager.addAuditLog(entry);
    }
    res.json({ success: true });
  });

  // Player Sanctions & Overrides API
  app.get('/api/katika/player-overrides', (_req, res) => {
    res.json({
      status: 'ok',
      sanctions: RoomManager.getPlayerSanctions(),
      chipOverrides: RoomManager.getPlayerChipOverrides(),
      timestamp: Date.now(),
    });
  });

  app.post('/api/katika/ban-player', express.json(), (req, res) => {
    const { playerId, reason, banType, expiresAt } = req.body || {};
    if (!playerId) {
      return res.status(400).json({ success: false, error: 'playerId manquant' });
    }
    RoomManager.banPlayer(playerId, reason || 'Sanction administrative', banType || 'PERMANENT', expiresAt, (req as any).katikaUser.email);
    res.json({ success: true, playerId });
  });

  app.post('/api/katika/player-chips', express.json(), (req, res) => {
    const { playerId, newBalance, reason } = req.body || {};
    if (!playerId || newBalance === undefined) {
      return res.status(400).json({ success: false, error: 'Champs requis manquants' });
    }
    RoomManager.updatePlayerChips(playerId, newBalance, reason || 'Ajustement Katika Master', (req as any).katikaUser.email);
    res.json({ success: true, playerId, newBalance });
  });

  // Master Admin Action: Kick player
  app.post('/api/katika/rooms/:roomCode/kick', express.json(), (req, res) => {
    const { roomCode } = req.params;
    const { playerId } = req.body || {};
    if (!playerId) {
      return res.status(400).json({ success: false, error: 'playerId manquant' });
    }
    const success = RoomManager.adminKickPlayer(roomCode, playerId);
    res.json({ success, roomCode, playerId });
  });

  // Master Admin Action: Close room
  app.post('/api/katika/rooms/:roomCode/close', (req, res) => {
    const { roomCode } = req.params;
    const success = RoomManager.adminCloseRoom(roomCode);
    res.json({ success, roomCode });
  });

  // Master Admin Action: Reset round
  app.post('/api/katika/rooms/:roomCode/reset-round', (req, res) => {
    const { roomCode } = req.params;
    const success = RoomManager.adminResetRound(roomCode);
    res.json({ success, roomCode });
  });

  // Master Admin Action: Send admin message to room or a specific player
  app.post('/api/katika/rooms/:roomCode/message', express.json(), (req, res) => {
    const { roomCode } = req.params;
    const { playerId, message } = req.body || {};
    if (!message) {
      return res.status(400).json({ success: false, error: 'Message manquant' });
    }
    const success = RoomManager.adminSendMessage(roomCode, playerId, message, (req as any).katikaUser.email);
    res.json({ success, roomCode, playerId });
  });

  // Katika Engine Hot Config
  app.get('/api/katika/engine-config', (_req, res) => {
    res.json({ ...RoomManager.getEngineConfig(), configVersion: getEngineConfigVersion() });
  });

  app.post('/api/katika/engine-config', express.json(), async (req, res) => {
    const updated = RoomManager.updateEngineConfig(req.body || {});
    const persisted = await persistEngineConfigToStore();
    res.json({ ...updated, configVersion: getEngineConfigVersion(), persisted });
  });

  // Activité réelle du jeu pour le tableau de bord : lecture faite par le serveur et gardée en mémoire (durée réglable dans katika)
  app.get('/api/katika/activity-data', async (req, res) => {
    const bucket = toActivityBucket(req.query.range);
    if (!bucket) {
      return res.status(400).json({ success: false, error: 'Période inconnue.' });
    }
    const result = await katikaActivityData.get(bucket);
    res.set('Cache-Control', 'no-store');
    if (isActivityFailure(result)) {
      return res.status(503).json({ success: false, code: result.code, error: result.message });
    }
    return res.json({
      success: true,
      journal: result.data.journal,
      fiches: result.data.fiches,
      presenceDays: result.data.presenceDays,
      fetchedAt: result.fetchedAt,
      fromCache: result.fromCache,
      stale: result.stale,
      staleMessage: result.staleMessage,
    });
  });

  // Indicateurs de base du tableau de bord (dossier des joueurs, dernières fiches de manche) : lus par le serveur et gardés en mémoire
  app.get('/api/katika/dashboard-data', async (req, res) => {
    const part = toDashboardPart(req.query.part);
    if (!part) {
      return res.status(400).json({ success: false, error: 'Ensemble de données inconnu.' });
    }
    // Les fiches des joueurs ne partent que vers un admin qui a le droit de voir les joueurs.
    if (part === 'users' && !isAllowed((req as any).katikaUser, { anyOf: ['players.view'] })) {
      return res.status(403).json({ success: false, error: 'Tu n\'as pas le droit de voir les joueurs.' });
    }
    const result = await katikaDashboardData.get(part);
    res.set('Cache-Control', 'no-store');
    if (isDashboardFailure(result)) {
      return res.status(503).json({ success: false, code: result.code, error: result.message });
    }
    return res.json({
      success: true,
      docs: result.docs,
      maxDocs: part === 'records' ? DASHBOARD_MAX_RECORDS : null,
      fetchedAt: result.fetchedAt,
      fromCache: result.fromCache,
      stale: result.stale,
      staleMessage: result.staleMessage,
    });
  });

  // Totaux du dossier des joueurs pour le tableau de bord, calculés par le serveur : jamais la liste des joueurs.
  app.post('/api/katika/users-summary', express.json(), async (req, res) => {
    const result = await katikaDashboardData.get('users');
    res.set('Cache-Control', 'no-store');
    if (isDashboardFailure(result)) {
      return res.status(503).json({ success: false, code: result.code, error: result.message });
    }
    return res.json({
      success: true,
      summary: summarizeUsers(result.docs, sanitizeRankTitles(req.body?.rankTitles)),
      fetchedAt: result.fetchedAt,
      stale: result.stale,
      staleMessage: result.staleMessage,
    });
  });

  // Jauge des lectures Firestore faites par le serveur aujourd'hui
  app.get('/api/katika/read-budget', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, budget: getReadBudget(readWarnThreshold(), readStopThreshold()) });
  });

  // Lectures Firestore déclarées par les téléphones aujourd'hui, par type de document
  app.get('/api/katika/client-reads', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, clientReads: getClientReads() });
  });

  function buildServerMetricsSnapshot(): any {
    const telemetry = RoomManager.getLiveTelemetry();
    const matchHistory = RoomManager.getMatchHistory();
    const auditLogs = RoomManager.getAuditLogs();
    const config = RoomManager.getEngineConfig();

    let koraCount = 0;
    let doubleKoraCount = 0;
    let simpleVictoryCount = 0;
    let totalPotWon = 0;
    let highestPot = 0;
    let twoPCount = 0;
    let threePCount = 0;
    let fourPCount = 0;

    for (const m of matchHistory) {
      if (m.winType === 'DOUBLE_KORA') doubleKoraCount++;
      else if (m.winType === 'KORA') koraCount++;
      else simpleVictoryCount++;

      if (m.potWon) {
        totalPotWon += m.potWon;
        if (m.potWon > highestPot) highestPot = m.potWon;
      }

      if (m.playerCount === 2) twoPCount++;
      else if (m.playerCount === 3) threePCount++;
      else if (m.playerCount === 4) fourPCount++;
    }

    const totalMatches = matchHistory.length;
    const koraRate = totalMatches > 0 ? Math.round(((koraCount + doubleKoraCount) / totalMatches) * 100) : 0;
    const avgPot = totalMatches > 0 ? Math.round(totalPotWon / totalMatches) : 0;

    const sanctions = RoomManager.getPlayerSanctions();
    const chipOverrides = RoomManager.getPlayerChipOverrides();

    // Reconstruct tracked players from sanctions, chip overrides, and match history
    const playerMap: Record<string, any> = {};
    matchHistory.forEach((m) => {
      const pId = m.winnerId || m.winnerName || 'Joueur';
      if (!playerMap[pId]) {
        playerMap[pId] = {
          id: pId,
          name: m.winnerName || pId,
          isHuman: true,
          chips: 5000,
          totalGames: 0,
          victories: 0,
          koraCount: 0,
          doubleKoraCount: 0,
          status: 'ACTIVE',
          warningsCount: 0,
          abandonRate: 0,
        };
      }
      playerMap[pId].totalGames++;
      playerMap[pId].victories++;
      if (m.winType === 'KORA') playerMap[pId].koraCount++;
      if (m.winType === 'DOUBLE_KORA') {
        playerMap[pId].koraCount++;
        playerMap[pId].doubleKoraCount++;
      }
    });

    Object.keys(sanctions).forEach((pId) => {
      if (!playerMap[pId]) {
        playerMap[pId] = {
          id: pId,
          name: pId,
          isHuman: true,
          chips: 5000,
          totalGames: 0,
          victories: 0,
          koraCount: 0,
          doubleKoraCount: 0,
          status: 'ACTIVE',
          warningsCount: 0,
          abandonRate: 0,
        };
      }
      Object.assign(playerMap[pId], sanctions[pId]);
    });

    Object.keys(chipOverrides).forEach((pId) => {
      if (playerMap[pId]) {
        playerMap[pId].chips = chipOverrides[pId];
      }
    });

    const playersList = Object.values(playerMap);

    const matchesHistoryEntries = matchHistory.slice(0, 50).map((m: any) => ({
      id: m.id || `m_${m.createdAt || Date.now()}`,
      date: new Date(m.createdAt || Date.now()).toLocaleString('fr-FR'),
      timestamp: m.createdAt || Date.now(),
      mode: m.mode || 'MULTIPLAYER',
      playerCount: m.playerCount || 4,
      winnerName: m.winnerName || 'Joueur',
      winnerId: m.winnerId,
      winType: m.winType || 'STANDARD',
      roundsCount: m.roundsCount || 1,
      partiesCount: m.roundsCount || 1,
      potWon: m.potWon || 0,
      durationSeconds: m.durationSeconds,
      status: 'completed',
      isAbandoned: false,
    }));

    return {
      timestamp: Date.now(),
      // Repli du serveur : il ne connaît que ce qui s'est passé depuis son dernier démarrage.
      dataQuality: {
        level: 'PARTIAL',
        notices: ['Chiffres d\'historique limités à la période depuis le dernier démarrage du serveur : ce n\'est pas un cumul.'],
      },
      summary: {
        connectedPlayers: telemetry.connectedSockets,
        activeRooms: telemetry.activeRooms,
        liveBetProposalsActive: telemetry.liveBetProposalsActive || 0,
        liveCapacityVotesActive: telemetry.liveCapacityVotesActive || 0,
        liveKoraHunterAlertsActive: telemetry.liveKoraHunterAlertsActive || 0,
        totalParties: totalMatches,
        totalManches: totalMatches,
        completionRatePct: 100,
        healthStatus: 'OPÉRATIONNEL',
      },
      kpis: {
        allTime: {
          totalGamesPlayed: totalMatches,
          totalPartiesDisputed: totalMatches,
          totalManchesPlayed: totalMatches,
          koraCount,
          doubleKoraCount,
          simpleVictoryCount,
          twoPlayersCount: twoPCount,
          threePlayersCount: threePCount,
          fourPlayersCount: fourPCount,
          totalChipsWon: totalPotWon,
          avgPotPerGame: avgPot,
          highestPotWon: highestPot,
          soloGamesCount: 0,
          multiplayerGamesCount: totalMatches,
          playerBehavior: {
            audacityBarometer: {
              koraRate,
              doubleKoraRate: totalMatches > 0 ? Math.round((doubleKoraCount / totalMatches) * 100) : 0,
            },
          },
        },
      },
      liveRooms: {
        count: telemetry.activeRooms,
        rooms: (telemetry.roomsList || []).map((r) => ({
          roomName: `Table ${r.id} (${r.hostName || 'Hôte'})`,
          code: r.id,
          status: r.status,
          currentPlayersCount: r.playerCount,
          maxPlayers: r.maxPlayers,
          turnRemainingSeconds: r.turnRemainingSeconds,
          pot: r.pot,
          currentRound: r.currentRound,
          currentTrickNumber: r.currentTrickNumber,
          activePlayerName: r.activePlayerName,
          leadSuit: r.leadSuit,
          isPublic: r.isPublic,
          betIncreaseProposal: r.betIncreaseProposal,
          capacityExtensionProposal: r.capacityExtensionProposal,
          integrationProposal: r.integrationProposal,
          showKoraHunterAlert: r.showKoraHunterAlert,
          hunterPlayerName: r.hunterPlayerName,
          players: r.players,
        })),
      },
      playersOverview: {
        totalTracked: playersList.length,
        activeCount: playersList.filter((p) => p.status === 'ACTIVE').length,
        warnedCount: playersList.filter((p) => p.status === 'WARNED').length,
        bannedCount: playersList.filter((p) => p.status === 'BANNED').length,
        flaggedAntiFraudCount: 0,
        playersList,
        topPlayers: playersList.slice(0, 10),
      },
      auditLogsRecent: {
        count: auditLogs.length,
        criticalOrWarningCount: auditLogs.filter((l) => l.severity === 'CRITICAL' || l.severity === 'WARNING').length,
        recentEntries: auditLogs.slice(0, 50).map((l) => ({
          id: l.id,
          timestamp: l.timestamp,
          date: new Date(l.timestamp).toLocaleString('fr-FR'),
          type: l.type,
          severity: l.severity,
          summary: l.summary,
          actor: l.actor,
          details: l.details,
        })),
      },
      matchesHistory: {
        count: matchesHistoryEntries.length,
        entries: matchesHistoryEntries,
      },
      activeEngineConfig: config,
      detectedAnomalies: [],
    };
  }

  // Limites du copilote : plafond commun, plafond par admin, une demande à la fois par admin (server/katika/aiLimiter.ts).
  // Plafond commun : réglage katika « copilotMaxRequestsPerHour » ; KATIKA_AI_MAX_PER_HOUR ne sert que tant que katika n'a rien enregistré.
  function getMaxAiPerHour(): number {
    const fromKatika = Number(RoomManager.getEngineConfig().copilotMaxRequestsPerHour);
    if (Number.isFinite(fromKatika) && fromKatika > 0) {
      return Math.floor(fromKatika);
    }
    const raw = process.env.KATIKA_AI_MAX_PER_HOUR;
    if (raw) {
      const parsed = parseInt(raw, 10);
      if (!isNaN(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return 20;
  }

  function engineNumber(key: string): number {
    const value = Number((RoomManager.getEngineConfig() as unknown as Record<string, unknown>)[key]);
    return Number.isFinite(value) && value > 0 ? value : Number(PARAM_BY_KEY[key].default);
  }

  const aiLimiter = createAiLimiter({
    now: () => Date.now(),
    maxPerHour: getMaxAiPerHour,
    maxPerAdminPerHour: () => engineNumber('copilotMaxRequestsPerAdminPerHour'),
    maxConcurrent: () => engineNumber('copilotMaxConcurrent'),
  });

  const aiUser = (req: any): { uid: string; isOwner: boolean } => ({ uid: req.katikaUser.uid, isOwner: req.katikaUser.isOwner === true });

  function checkAiRateLimit(req: any) {
    const { uid, isOwner } = aiUser(req);
    return aiLimiter.check(uid, isOwner);
  }

  app.get('/api/katika/ai-quota', (req, res) => {
    const { uid, isOwner } = aiUser(req);
    res.json({ success: true, ...aiLimiter.status(uid, isOwner) });
  });

  function acquireAiSlot(req: any): void {
    aiLimiter.acquire(aiUser(req).uid);
  }

  function releaseAiSlot(req: any): void {
    aiLimiter.release(aiUser(req).uid);
  }

  // Discussions du copilote : chaque admin ne lit et n'écrit que les siennes (server/katika/copilotThreads.ts).
  app.get('/api/katika/copilot/threads', async (req, res) => {
    try {
      const threads = await listThreads((req as any).katikaUser.uid, engineNumber('katikaCopilotMaxThreads'));
      res.json({ success: true, threads });
    } catch (err: any) {
      console.error('[Copilote] Lecture des discussions impossible :', err?.message || err);
      res.status(500).json({ success: false, error: 'Discussions indisponibles pour le moment.' });
    }
  });

  app.put('/api/katika/copilot/threads/:id', express.json({ limit: '2mb' }), async (req, res) => {
    const uid = (req as any).katikaUser.uid;
    const thread = sanitizeThread({ ...(req.body?.thread || {}), id: req.params.id }, engineNumber('katikaCopilotMaxMessages'));
    if (!thread) return res.status(400).json({ success: false, error: 'Discussion invalide.' });
    try {
      await saveThread(uid, thread);
      const all = await listThreads(uid, Number.MAX_SAFE_INTEGER);
      const pruned = threadsToPrune(all, engineNumber('katikaCopilotMaxThreads'));
      await Promise.all(pruned.map((id) => deleteThread(uid, id)));
      res.json({ success: true, pruned });
    } catch (err: any) {
      console.error('[Copilote] Enregistrement de la discussion impossible :', err?.message || err);
      res.status(500).json({ success: false, error: 'Discussion non enregistrée.' });
    }
  });

  app.delete('/api/katika/copilot/threads/:id', async (req, res) => {
    try {
      await deleteThread((req as any).katikaUser.uid, String(req.params.id));
      res.json({ success: true });
    } catch (_err: any) {
      res.status(500).json({ success: false, error: 'Suppression impossible.' });
    }
  });

  // AI Assistant Chat Route (Read-only advisor, text + multimodal screenshot support)
  app.post('/api/katika/ai-chat', async (req, res) => {
    const rateCheck = checkAiRateLimit(req);
    if (rateCheck.allowed === false) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterMinutes * 60));
      return res.status(429).json({ success: false, error: rateCheck.message });
    }

    try {
      const { message, image, history, recentTopics, config, metricsSnapshot } = req.body || {};
      if (!message && !image) {
        return res.status(400).json({ success: false, error: 'Message ou image requis.' });
      }
      const effectiveSnapshot = metricsSnapshot && metricsSnapshot.summary
        ? metricsSnapshot
        : buildServerMetricsSnapshot();

      acquireAiSlot(req);
      try {
        const reply = await handleAdminChatMessage({ message, image, history, recentTopics, config, metricsSnapshot: effectiveSnapshot });
        res.json({ success: true, reply });
      } finally {
        releaseAiSlot(req);
      }
    } catch (err: unknown) {
      console.error('[Katika AI Chat API] Handler error:', err);
      const errorMessage = err instanceof Error ? err.message : 'Erreur interne du service IA.';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  // AI Assistant Chat Route (Streaming via Server-Sent Events)
  app.post('/api/katika/ai-chat-stream', async (req, res) => {
    const rateCheck = checkAiRateLimit(req);
    if (rateCheck.allowed === false) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterMinutes * 60));
      res.status(429);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.write(`data: ${JSON.stringify({ error: rateCheck.message })}\n\n`);
      return res.end();
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) res.flushHeaders();

    try {
      const { message, image, history, recentTopics, config, metricsSnapshot } = req.body || {};
      if (!message && !image) {
        res.write(`data: ${JSON.stringify({ error: 'Message ou image requis.' })}\n\n`);
        return res.end();
      }

      const effectiveSnapshot = metricsSnapshot && metricsSnapshot.summary
        ? metricsSnapshot
        : buildServerMetricsSnapshot();

      acquireAiSlot(req);
      try {
        await streamAdminChatMessage(
          { message, image, history, recentTopics, config, metricsSnapshot: effectiveSnapshot },
          (chunkText) => {
            res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
          }
        );
      } finally {
        releaseAiSlot(req);
      }

      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err: unknown) {
      console.error('[Katika AI Chat Stream] Handler error:', err);
      const errorMessage = err instanceof Error ? err.message : 'Erreur interne du service IA.';
      res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
      res.end();
    }
  });

  // Dedicated AI Social Visual V2 Generation Route
  app.post('/api/katika/ai-visual', async (req, res) => {
    const rateCheck = checkAiRateLimit(req);
    if (rateCheck.allowed === false) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterMinutes * 60));
      return res.status(429).json({ success: false, error: rateCheck.message });
    }

    try {
      const { brief, presetId, format, palette, model, metricsSnapshot, moment } = req.body || {};
      if (!brief && !presetId) {
        return res.status(400).json({ success: false, error: 'Un brief texte ou un identifiant de recette est requis.' });
      }

      acquireAiSlot(req);
      try {
        const result = await generateVisualVariants({
          brief: brief || '',
          config: { presetId, format, palette, model },
          metricsSnapshot,
          moment: isKoraMoment(moment) ? moment : undefined,
        });

        // Compteur horaire : un appel Gemini = une requête comptée (acquireAiSlot a déjà compté la première).
        aiLimiter.count(aiUser(req).uid, Math.max(0, result.callsMade - 1));

        if (result.variants.length === 0) {
          const status = result.quotaExceeded ? 429 : 502;
          return res.status(status).json({
            success: false,
            quotaExceeded: result.quotaExceeded,
            error: result.quotaExceeded
              ? 'Quota Gemini atteint pour le moment. Réessaie plus tard.'
              : 'Aucun visuel valide n\'a pu être généré. Reformule ta demande ou réessaie dans un instant.',
          });
        }

        // Compatibilité : la première variante reste exposée à la racine (spec, warnings, needsReview).
        const first = result.variants[0];
        res.json({
          success: true,
          variants: result.variants,
          callsMade: result.callsMade,
          spec: first.spec,
          warnings: first.warnings,
          needsReview: first.needsReview,
        });
      } finally {
        releaseAiSlot(req);
      }
    } catch (err: unknown) {
      console.error('[Katika AI Visual API] Handler error:', err);
      const errorMessage = err instanceof Error ? err.message : 'Erreur interne de génération du visuel IA.';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  // Moments Kora enregistrés (fiches anonymes de plis) : réservé à l'admin Katika (garde /api/katika ci-dessus)
  // Anciennes fiches de manche écrites par les téléphones : rapport, migration, suppression vérifiée.
  // Route protégée par le contrôle administrateur de /api/katika. Lecture seule par défaut (dryRun).
  app.post('/api/katika/legacy-records', express.json(), async (req, res) => {
    try {
      const body = (req.body || {}) as { action?: string; dryRun?: boolean; confirm?: string };
      const action = body.action === 'migrate' || body.action === 'purge' ? body.action : 'report';
      const dryRun = body.dryRun !== false;
      const result = await runLegacyAction(createFirestoreLegacyStore(), { action, dryRun, confirm: body.confirm });
      if (action !== 'report' && !dryRun && result.success) {
        const user = (req as any).katikaUser;
        RoomManager.addAuditLog({
          id: 'legacy_' + action + '_' + Date.now().toString(36),
          timestamp: Date.now(),
          type: 'KATIKA_ACTION',
          severity: 'WARNING',
          actor: user?.email || 'Admin Katika',
          summary: action === 'migrate'
            ? `Migration des anciennes fiches de manche : ${result.migration.created} fiche(s) créée(s)`
            : `Suppression vérifiée des anciennes fiches de manche : ${result.purge.deleted} supprimée(s)`,
          details: { action, migration: result.migration, purge: result.purge },
        });
      }
      res.status(result.success ? 200 : 400).json(result);
    } catch (err: unknown) {
      console.error('[Katika Legacy Records] Erreur :', err instanceof Error ? err.message : err);
      res.status(500).json({ success: false, error: 'Erreur interne pendant le traitement des anciennes fiches.' });
    }
  });

  app.get('/api/katika/moments', async (_req, res) => {
    try {
      const moments = await listKoraMoments();
      res.json({ success: true, moments });
    } catch (err: unknown) {
      console.error('[Katika Moments] Erreur de lecture:', err);
      res.status(500).json({ success: false, error: 'Lecture des moments Kora impossible pour le moment.' });
    }
  });
}
