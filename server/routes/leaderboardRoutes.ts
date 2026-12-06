/**
 * RÈGLE PERMANENTE DU PALMARÈS :
 * Le Palmarès ne contient que des joueurs humains authentifiés par Google, avec des statistiques valides.
 * Toute évolution future doit la respecter, sauf demande explicite du propriétaire.
 */

import type { Express } from 'express';
import { getEngineConfig, getEngineConfigVersion } from '../engine/engineConfig';
import { getPublicParams, PARAM_BY_KEY } from '../engine/engineParams';
import { getFirebaseAdminAppDb } from '../firebaseAdmin';
import { recordServerReads } from '../katika/readBudget';
import { runRankPushes } from '../ranks/rankPush';
import { createLiveRankPushDeps } from '../ranks/rankPushLive';
import {
  computeEventMasteryScore,
  computeMasteryScoreFromStats,
  getDoualaDateKey,
  isEligibleLeaderboardUser,
  MASTERY_CONFIG,
} from '../../src/services/masteryConfig';
import { computeRanks, rankSettingsFromConfig, RankTitleId, withPublicRanks } from '../../src/services/rankTiers';
import { HONORIFIC_TITLES, legacyTitleIdFromStats } from '../../src/types/playerProfile';

/**
 * Enregistre les routes du Palmarès (cache serveur, rang du joueur) et la configuration publique.
 */
export function registerLeaderboardRoutes(app: Express): void {
  // Leaderboard Server Cache (60s cache to respect Firestore Quotas while keeping leaderboard fresh)
  let cachedLeaderboardUsers: any[] = [];
  let leaderboardCacheTimestamp = 0;
  let leaderboardRefreshInFlight: Promise<void> | null = null;
  let leaderboardLastFailureAt = 0;
  // Rangs dynamiques : limite de ce qu'on sait de l'activité, et nombre réel de joueurs au-delà de ceux lus.
  let leaderboardUnknownActivitySince = 0;
  let leaderboardTotalPlayers = 0;
  // TTL du cache serveur du Palmarès : leaderboardServerCacheSeconds (katika), relu à chaque lecture.

  function calculateMasteryScore(stats: any): number {
    return computeMasteryScoreFromStats(stats);
  }

  // Rangs calculés sur le classement général, à chaque réponse : un réglage Katika s'applique tout de suite.
  function computeLeaderboardRanks() {
    return computeRanks(
      cachedLeaderboardUsers.map((u) => ({
        uid: u.uid,
        masteryScore: u.stats?.masteryScore || 0,
        gamesPlayed: u.stats?.gamesPlayed || 0,
        gamesWon: u.stats?.gamesWon || 0,
        lastGameAt: u.lastGameAt,
      })),
      rankSettingsFromConfig(getEngineConfig() as unknown as Record<string, number>),
      Date.now(),
      { unknownActivitySince: leaderboardUnknownActivitySince, totalPlayers: leaderboardTotalPlayers }
    );
  }

  // Dernières annonces parties : le jeu n'affiche pas une deuxième fois le bandeau à l'ouverture.
  const lastPushedRankTitles = new Map<string, string>();

  // Rangs comparés à l'état enregistré, à chaque relecture du classement. Une panne n'empêche jamais de répondre.
  async function checkRankChanges(): Promise<void> {
    try {
      const cfg = getEngineConfig() as unknown as Record<string, number>;
      const { ranks } = computeLeaderboardRanks();
      const players = cachedLeaderboardUsers.flatMap((u) => {
        const rank = ranks[u.uid];
        return rank
          ? [{ uid: u.uid, titleId: rank.titleId, inactivitySteps: rank.inactivitySteps, legacyTitleId: legacyTitleIdFromStats(u.stats) as RankTitleId }]
          : [];
      });
      if (players.length === 0) return;
      const delivered = await runRankPushes(
        createLiveRankPushDeps(),
        players,
        {
          enabled: Boolean(cfg.rankPushEnabled),
          cooldownMs: Number(cfg.rankPushCooldownHours ?? 24) * 60 * 60 * 1000,
          maxPerCheck: Number(cfg.rankPushMaxPerCheck ?? 50),
          nightStartHour: Number(cfg.rankPushNightStartHour ?? 22),
          nightEndHour: Number(cfg.rankPushNightEndHour ?? 7),
          titleName: (id) => HONORIFIC_TITLES.find((t) => t.id === id)?.title ?? id,
        },
        Date.now()
      );
      delivered.forEach((push) => lastPushedRankTitles.set(push.uid, push.titleId));
    } catch (err: any) {
      console.warn('[RankPush] Vérification impossible.', err?.message || err);
    }
  }

  // Lit le classement si le cache a dépassé maxAgeMs. Lectures Firestore comptées : le Palmarès et le rang ont chacun leur durée.
  // Une seule lecture à la fois : les demandes arrivées pendant une lecture attendent son résultat au lieu d'en relancer une.
  // Après un échec (quota atteint par exemple), aucune nouvelle tentative avant leaderboardForceMinSeconds.
  async function refreshLeaderboardCacheIfNeeded(force: boolean, maxAgeMs: number): Promise<void> {
    const leaderboardCacheAgeMs = Date.now() - leaderboardCacheTimestamp;
    const leaderboardForceMinMs = Number(getEngineConfig().leaderboardForceMinSeconds ?? 60) * 1000;
    const stale = (force && leaderboardCacheAgeMs > leaderboardForceMinMs) || leaderboardCacheAgeMs > maxAgeMs || leaderboardCacheTimestamp === 0;
    if (!stale || Date.now() - leaderboardLastFailureAt < leaderboardForceMinMs) return;
    if (!leaderboardRefreshInFlight) {
      leaderboardRefreshInFlight = readLeaderboardIntoCache().finally(() => {
        leaderboardRefreshInFlight = null;
      });
    }
    await leaderboardRefreshInFlight;
  }

  async function readLeaderboardIntoCache(): Promise<void> {
    try {
      const adminDb = getFirebaseAdminAppDb();
      // 1. Requêtes Firestore paginées (avec secours sans orderBy pour capter tous les profils réels)
      const usersSnapDocs: any[] = [];
      let lastUserDoc: any = null;
      const userPageSize = 100;
      const maxUsers = 300;

      try {
        while (usersSnapDocs.length < maxUsers) {
          let uQuery = adminDb
            .collection('users')
            .orderBy('stats.masteryScore', 'desc')
            .limit(userPageSize);
          if (lastUserDoc) {
            uQuery = uQuery.startAfter(lastUserDoc);
          }
          const snap = await uQuery.get();
          recordServerReads(snap.size);
          if (snap.empty) break;
          usersSnapDocs.push(...snap.docs);
          lastUserDoc = snap.docs[snap.docs.length - 1];
          if (snap.docs.length < userPageSize) break;
        }
      } catch (queryErr) {
        console.warn('[Leaderboard Server] orderBy query fallback triggered:', queryErr);
      }

      // Si la requête orderBy renvoie peu ou pas de documents (ex: propriété stats.masteryScore absente sur les documents), requêter directement sans orderBy
      if (usersSnapDocs.length === 0) {
        try {
          const fallbackSnap = await adminDb.collection('users').limit(userPageSize).get();
          recordServerReads(fallbackSnap.size);
          usersSnapDocs.push(...fallbackSnap.docs);
        } catch (fallbackErr) {
          console.warn('[Leaderboard Server] Direct users fallback failed:', fallbackErr);
        }
      }

      const recordsSnapDocs: any[] = [];
      let lastRecordDoc: any = null;
      const recordPageSize = 100;
      const maxRecords = 500;

      while (recordsSnapDocs.length < maxRecords) {
        let rQuery = adminDb
          .collection('njambo_game_records')
          .orderBy('createdAt', 'desc')
          .limit(recordPageSize);
        if (lastRecordDoc) {
          rQuery = rQuery.startAfter(lastRecordDoc);
        }
        const snap = await rQuery.get();
        recordServerReads(snap.size);
        if (snap.empty) break;
        recordsSnapDocs.push(...snap.docs);
        lastRecordDoc = snap.docs[snap.docs.length - 1];
        if (snap.docs.length < recordPageSize) break;
      }

      const usersMap = new Map<string, any>();
      const guestToUserMap = new Map<string, string>();

      // Chargement des utilisateurs Google officiels validés par la règle permanente
      usersSnapDocs.forEach((doc) => {
        const data = doc.data();
        const uid = doc.id;
        if (!isEligibleLeaderboardUser(uid, data)) return;

        usersMap.set(uid, {
          uid,
          displayName: data.displayName || 'Joueur',
          photoURL: data.photoURL || null,
          avatarId: data.avatarId || 'lion',
          isGuest: false,
          authProvider: data.authProvider || 'google.com',
          scoreVersion: data.scoreVersion || data.stats?.scoreVersion || 1,
          chips: data.chips ?? 1000,
          stats: { ...(data.stats || {}) },
          fairPlay: data.fairPlay || { activeSanction: null },
        });

        if (data.migratedFromGuestUid && typeof data.migratedFromGuestUid === 'string') {
          guestToUserMap.set(data.migratedFromGuestUid.trim(), uid);
        }
        if (Array.isArray(data.previousUids)) {
          data.previousUids.forEach((pUid: string) => {
            if (typeof pUid === 'string' && pUid.trim()) {
              guestToUserMap.set(pUid.trim(), uid);
            }
          });
        }
      });

      // 2. Dédoublonnage des enregistrements par ID de document
      const seenRecordIds = new Set<string>();
      const uniqueRecords: Array<{ id: string; data: any }> = [];

      for (const d of recordsSnapDocs) {
        if (seenRecordIds.has(d.id)) continue;
        seenRecordIds.add(d.id);
        uniqueRecords.push({ id: d.id, data: d.data() });
      }

      // 3. Filtrage temporel : ignorer les dates futures ou hors fenêtre
      const now = Date.now();
      // delay-ok: borne de validation de sécurité du Palmarès (tolérance d'horloge), pas un délai de jeu
      const MAX_FUTURE_DRIFT_MS = 60 * 1000; // 1 minute max tolérance d'horloge
      // delay-ok: fenêtre de validité des parties comptées au Palmarès, règle de produit et non un délai
      const MAX_WINDOW_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 jours

      const validRecords = uniqueRecords.filter(({ data: g }) => {
        const gameTime = g.createdAt || g.timestamp || 0;
        if (typeof gameTime !== 'number' || gameTime <= 0) return false;
        if (gameTime > now + MAX_FUTURE_DRIFT_MS || gameTime < now - MAX_WINDOW_AGE_MS) {
          return false;
        }
        return true;
      });

      // 4. Corroboration multijoueur stricte :
      // Exige roomId valide (différent de 'multiplayer'), mancheNumber numérique > 0, creatorUid et winnerId.
      // Aucun repli sur winnerName, aucun repli mancheNumber 1 ou roomId 'multiplayer'.
      const mpGroups = new Map<string, Array<{ id: string; creatorUid: string; winnerId: string }>>();
      const corroboratedRecordIds = new Set<string>();

      for (const { id, data: g } of validRecords) {
        const isValidMp =
          g.mode === 'MULTIPLAYER' &&
          typeof g.roomId === 'string' &&
          g.roomId.trim() !== '' &&
          g.roomId !== 'multiplayer' &&
          typeof g.mancheNumber === 'number' &&
          g.mancheNumber > 0 &&
          typeof g.creatorUid === 'string' &&
          g.creatorUid.trim() !== '' &&
          typeof g.winnerId === 'string' &&
          g.winnerId.trim() !== '';

        if (isValidMp) {
          const groupKey = `${g.roomId}__m${g.mancheNumber}`;
          if (!mpGroups.has(groupKey)) {
            mpGroups.set(groupKey, []);
          }
          mpGroups.get(groupKey)!.push({
            id,
            creatorUid: g.creatorUid.trim(),
            winnerId: g.winnerId.trim(),
          });
        }
      }

      for (const [_key, list] of mpGroups.entries()) {
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            const a = list[i];
            const b = list[j];
            const distinctCreators = a.creatorUid !== b.creatorUid;
            const concordantWinner = a.winnerId === b.winnerId;
            if (distinctCreators && concordantWinner) {
              corroboratedRecordIds.add(a.id);
              corroboratedRecordIds.add(b.id);
            }
          }
        }
      }

      // 5. Agrégation des statistiques par creatorUid avec plafonds journaliers en fuseau Africa/Douala
      const gameStatsByPlayer = new Map<string, any>();
      const lastGameAtByPlayer = new Map<string, number>();
      // delay-ok: définition de la période « Semaine » du Palmarès, pas un délai
      const oneWeekAgo = now - 7 * 24 * 60 * 60 * 1000;
      // delay-ok: définition de la période « Mois » du Palmarès, pas un délai
      const oneMonthAgo = now - 30 * 24 * 60 * 60 * 1000;

      // Plafonds journaliers par joueur (fuseau horaire Africa/Douala)
      // - Maximum 80 manches comptabilisées par jour
      // - Maximum 30 points de maîtrise solo par jour
      const dailyManchesMap = new Map<string, number>();
      const dailySoloPointsMap = new Map<string, number>();

      // On trie les enregistrements valides par ordre chronologique croissant
      const chronologicalRecords = [...validRecords].sort(
        (a, b) => (a.data.createdAt || a.data.timestamp || 0) - (b.data.createdAt || b.data.timestamp || 0)
      );

      for (const { id, data: g } of chronologicalRecords) {
        let creatorUid = typeof g.creatorUid === 'string' ? g.creatorUid.trim() : '';
        if (creatorUid && guestToUserMap.has(creatorUid)) {
          creatorUid = guestToUserMap.get(creatorUid)!;
        }

        // Rattachement par creatorUid résolu ou direct
        if (!creatorUid || !usersMap.has(creatorUid)) {
          continue;
        }

        const gameTime = g.createdAt || g.timestamp || 0;
        // Toute fiche prouve que le joueur a joué, même si elle ne compte pas pour les statistiques.
        lastGameAtByPlayer.set(creatorUid, Math.max(lastGameAtByPlayer.get(creatorUid) || 0, gameTime));
        const isMultiplayer = g.mode === 'MULTIPLAYER';
        const isCorroborated = !isMultiplayer || corroboratedRecordIds.has(id);

        // Les enregistrements multijoueur non corroborés sont exclus
        if (isMultiplayer && !isCorroborated) {
          continue;
        }

        const doualaDateKey = getDoualaDateKey(gameTime);
        const playerDayKey = `${creatorUid}__${doualaDateKey}`;

        // Vérification du plafond journalier de 80 manches
        const currentDailyManches = dailyManchesMap.get(playerDayKey) || 0;
        if (currentDailyManches >= 80) {
          continue;
        }
        dailyManchesMap.set(playerDayKey, currentDailyManches + 1);

        const cur = gameStatsByPlayer.get(creatorUid) || {
          id: creatorUid,
          gamesPlayed: 0,
          gamesWon: 0,
          koraCount: 0,
          doubleKoraCount: 0,
          potWon: 0,
          multiplayerManchesWon: 0,
          soloManchesWonHard: 0,
          soloManchesWonNormal: 0,
          soloManchesWonEasy: 0,
          soloManchesWon: 0,
          manchesWon: 0,
          masteryScore: 0,
          week: {
            gamesPlayed: 0,
            gamesWon: 0,
            koraCount: 0,
            doubleKoraCount: 0,
            multiplayerManchesWon: 0,
            soloManchesWonHard: 0,
            soloManchesWonNormal: 0,
            soloManchesWonEasy: 0,
            masteryScore: 0,
          },
          month: {
            gamesPlayed: 0,
            gamesWon: 0,
            koraCount: 0,
            doubleKoraCount: 0,
            multiplayerManchesWon: 0,
            soloManchesWonHard: 0,
            soloManchesWonNormal: 0,
            soloManchesWonEasy: 0,
            masteryScore: 0,
          },
        };

        cur.gamesPlayed++;
        if (gameTime >= oneWeekAgo) cur.week.gamesPlayed++;
        if (gameTime >= oneMonthAgo) cur.month.gamesPlayed++;

        const isWinner = g.winnerId === creatorUid;
        if (isWinner) {
          cur.gamesWon++;
          if (gameTime >= oneWeekAgo) cur.week.gamesWon++;
          if (gameTime >= oneMonthAgo) cur.month.gamesWon++;

          if (g.winType === 'KORA') {
            cur.koraCount++;
            if (gameTime >= oneWeekAgo) cur.week.koraCount++;
            if (gameTime >= oneMonthAgo) cur.month.koraCount++;
          }
          if (g.winType === 'DOUBLE_KORA') {
            cur.doubleKoraCount++;
            if (gameTime >= oneWeekAgo) cur.week.doubleKoraCount++;
            if (gameTime >= oneMonthAgo) cur.month.doubleKoraCount++;
          }
          if (g.potWon) cur.potWon += g.potWon;

          if (g.isMancheFinalWin) {
            cur.manchesWon++;
            if (isMultiplayer) {
              cur.multiplayerManchesWon++;
              if (gameTime >= oneWeekAgo) cur.week.multiplayerManchesWon++;
              if (gameTime >= oneMonthAgo) cur.month.multiplayerManchesWon++;
            } else {
              cur.soloManchesWon++;
              const diff = (g.aiDifficulty || 'NORMAL').toUpperCase();
              if (diff === 'HARD' || diff === 'EXPERT' || diff === 'GRAND_MASTER') {
                cur.soloManchesWonHard++;
                if (gameTime >= oneWeekAgo) cur.week.soloManchesWonHard++;
                if (gameTime >= oneMonthAgo) cur.month.soloManchesWonHard++;
              } else if (diff === 'EASY') {
                cur.soloManchesWonEasy++;
                if (gameTime >= oneWeekAgo) cur.week.soloManchesWonEasy++;
                if (gameTime >= oneMonthAgo) cur.month.soloManchesWonEasy++;
              } else {
                cur.soloManchesWonNormal++;
                if (gameTime >= oneWeekAgo) cur.week.soloManchesWonNormal++;
                if (gameTime >= oneMonthAgo) cur.month.soloManchesWonNormal++;
              }
            }
          }

          // Calcul événementiel des points de maîtrise avec plafond solo 30 pts/jour
          let eventPotential = 0;
          if (g.isMancheFinalWin === true && g.status === 'completed') {
            eventPotential = computeEventMasteryScore({
              mode: g.mode,
              difficulty: g.aiDifficulty,
              isMancheWinner: true,
              isForfeitWin: g.winType === 'FORFEIT',
              koras: g.winType === 'KORA' ? 1 : 0,
              doubleKoras: g.winType === 'DOUBLE_KORA' ? 1 : 0,
            });
          }

          let awarded = 0;
          if (!isMultiplayer && eventPotential > 0) {
            const currentDailySoloPoints = dailySoloPointsMap.get(playerDayKey) || 0;
            const cap = MASTERY_CONFIG.rules.dailySoloPointsCap; // 30
            if (currentDailySoloPoints < cap) {
              awarded = Math.min(eventPotential, cap - currentDailySoloPoints);
              dailySoloPointsMap.set(playerDayKey, currentDailySoloPoints + awarded);
            }
          } else {
            awarded = eventPotential;
          }

          cur.masteryScore += awarded;
          if (gameTime >= oneWeekAgo) cur.week.masteryScore += awarded;
          if (gameTime >= oneMonthAgo) cur.month.masteryScore += awarded;
        }

        gameStatsByPlayer.set(creatorUid, cur);
      }

      // 6. Enrichissement et réconciliation des profils
      for (const [uid, u] of usersMap.entries()) {
        const stats = { ...u.stats };
        const isV2 = (u.scoreVersion || u.stats?.scoreVersion || 1) >= 2;
        const matchedRec = gameStatsByPlayer.get(uid);

        if (isV2) {
          // ScoreVersion >= 2 : NE PAS faire de Math.max avec les données globales !
          // Le profil v2 stocké fait autorité pour le total historique.
          // On met à jour les stats temporelles (week et month) calculées fidèlement.
          u.temporalStats = {
            week: {
              gamesPlayed: matchedRec?.week?.gamesPlayed || 0,
              gamesWon: matchedRec?.week?.gamesWon || 0,
              koraCount: matchedRec?.week?.koraCount || 0,
              doubleKoraCount: matchedRec?.week?.doubleKoraCount || 0,
              multiplayerManchesWon: matchedRec?.week?.multiplayerManchesWon || 0,
              soloManchesWonHard: matchedRec?.week?.soloManchesWonHard || 0,
              soloManchesWonNormal: matchedRec?.week?.soloManchesWonNormal || 0,
              soloManchesWonEasy: matchedRec?.week?.soloManchesWonEasy || 0,
              masteryScore: matchedRec?.week?.masteryScore || 0,
            },
            month: {
              gamesPlayed: matchedRec?.month?.gamesPlayed || 0,
              gamesWon: matchedRec?.month?.gamesWon || 0,
              koraCount: matchedRec?.month?.koraCount || 0,
              doubleKoraCount: matchedRec?.month?.doubleKoraCount || 0,
              multiplayerManchesWon: matchedRec?.month?.multiplayerManchesWon || 0,
              soloManchesWonHard: matchedRec?.month?.soloManchesWonHard || 0,
              soloManchesWonNormal: matchedRec?.month?.soloManchesWonNormal || 0,
              soloManchesWonEasy: matchedRec?.month?.soloManchesWonEasy || 0,
              masteryScore: matchedRec?.month?.masteryScore || 0,
            },
          };
        } else {
          // Profils legacy scoreVersion < 2 : compatibilité ascendante
          const gamesPlayed = Math.max(stats.partiesPlayed || stats.gamesPlayed || 0, matchedRec?.gamesPlayed || 0);
          const gamesWon = Math.max(stats.partiesWon || stats.gamesWon || 0, matchedRec?.gamesWon || 0);
          const koraCount = Math.max(stats.koraCount || 0, matchedRec?.koraCount || 0);
          const doubleKoraCount = Math.max(stats.doubleKoraCount || 0, matchedRec?.doubleKoraCount || 0);
          const biggestPotWon = Math.max(stats.biggestPotWon || 0, matchedRec?.potWon || 0);
          const winRate = gamesPlayed > 0 ? Math.round((gamesWon / gamesPlayed) * 100) : 0;

          const mpManchesWon = Math.max(stats.multiplayerManchesWon || 0, matchedRec?.multiplayerManchesWon || 0);
          const soloHardManchesWon = Math.max(stats.soloManchesWonHard || 0, matchedRec?.soloManchesWonHard || 0);
          const soloNormalManchesWon = Math.max(stats.soloManchesWonNormal || 0, matchedRec?.soloManchesWonNormal || 0);
          const soloEasyManchesWon = Math.max(stats.soloManchesWonEasy || 0, matchedRec?.soloManchesWonEasy || 0);
          const soloManchesWon = Math.max(stats.soloManchesWon || 0, matchedRec?.soloManchesWon || 0);
          const manchesWon = Math.max(stats.manchesWon || 0, matchedRec?.manchesWon || 0);

          stats.gamesPlayed = gamesPlayed;
          stats.partiesPlayed = gamesPlayed;
          stats.gamesWon = gamesWon;
          stats.partiesWon = gamesWon;
          stats.koraCount = koraCount;
          stats.doubleKoraCount = doubleKoraCount;
          stats.biggestPotWon = biggestPotWon;
          stats.winRate = winRate;
          stats.multiplayerManchesWon = mpManchesWon;
          stats.soloManchesWonHard = soloHardManchesWon;
          stats.soloManchesWonNormal = soloNormalManchesWon;
          stats.soloManchesWonEasy = soloEasyManchesWon;
          stats.soloManchesWon = soloManchesWon;
          stats.manchesWon = manchesWon;
          stats.masteryScore = calculateMasteryScore(stats);

          u.stats = stats;
          u.temporalStats = {
            week: {
              gamesPlayed: matchedRec?.week?.gamesPlayed || 0,
              gamesWon: matchedRec?.week?.gamesWon || 0,
              koraCount: matchedRec?.week?.koraCount || 0,
              doubleKoraCount: matchedRec?.week?.doubleKoraCount || 0,
              multiplayerManchesWon: matchedRec?.week?.multiplayerManchesWon || 0,
              soloManchesWonHard: matchedRec?.week?.soloManchesWonHard || 0,
              soloManchesWonNormal: matchedRec?.week?.soloManchesWonNormal || 0,
              soloManchesWonEasy: matchedRec?.week?.soloManchesWonEasy || 0,
              masteryScore: matchedRec?.week?.masteryScore || 0,
            },
            month: {
              gamesPlayed: matchedRec?.month?.gamesPlayed || 0,
              gamesWon: matchedRec?.month?.gamesWon || 0,
              koraCount: matchedRec?.month?.koraCount || 0,
              doubleKoraCount: matchedRec?.month?.doubleKoraCount || 0,
              multiplayerManchesWon: matchedRec?.month?.multiplayerManchesWon || 0,
              soloManchesWonHard: matchedRec?.month?.soloManchesWonHard || 0,
              soloManchesWonNormal: matchedRec?.month?.soloManchesWonNormal || 0,
              soloManchesWonEasy: matchedRec?.month?.soloManchesWonEasy || 0,
              masteryScore: matchedRec?.month?.masteryScore || 0,
            },
          };
        }
      }

      usersMap.forEach((u) => {
        u.lastGameAt = lastGameAtByPlayer.get(u.uid);
      });

      // Lecture plafonnée : si elle est pleine, l'absence de fiche ne prouve une inactivité que jusqu'à la plus ancienne lue.
      const oldestReadRecordAt = validRecords.reduce((oldest, { data: g }) => Math.min(oldest, g.createdAt || g.timestamp || now), now);
      leaderboardUnknownActivitySince = recordsSnapDocs.length >= maxRecords ? oldestReadRecordAt : now - MAX_WINDOW_AGE_MS;

      // Lecture plafonnée : au-delà, le nombre de joueurs vient d'un simple comptage.
      leaderboardTotalPlayers = usersMap.size;
      if (usersSnapDocs.length >= maxUsers) {
        try {
          const counted = await adminDb.collection('users').count().get();
          recordServerReads(1);
          leaderboardTotalPlayers = Math.max(usersMap.size, counted.data().count);
        } catch (countErr) {
          console.warn('[Leaderboard Server] Comptage des joueurs impossible.', countErr);
        }
      }

      cachedLeaderboardUsers = Array.from(usersMap.values()).sort(
        (a, b) => (b.stats?.masteryScore || 0) - (a.stats?.masteryScore || 0)
      );
      leaderboardCacheTimestamp = Date.now();
      console.log(`[Server] Leaderboard cache refreshed with ${cachedLeaderboardUsers.length} players.`);
      await checkRankChanges();
    } catch (dbErr: any) {
      leaderboardLastFailureAt = Date.now();
      console.warn('[Leaderboard Server] Firestore query soft warning (e.g. quota limit reached):', dbErr?.message || dbErr);
    }
  }

  // Rang du joueur, sans la liste : appelé à l'ouverture du jeu, il ne relit le classement que selon rankRefreshMinutes.
  app.get('/api/leaderboard/my-rank', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await refreshLeaderboardCacheIfNeeded(false, Number(getEngineConfig().rankRefreshMinutes ?? 60) * 60 * 1000);
      const result = computeLeaderboardRanks();
      const uid = typeof req.query.uid === 'string' ? req.query.uid : '';
      res.json({ success: true, rank: result.ranks[uid] ?? null, tiers: result.tiers, totalPlayers: result.totalPlayers, pushedTitleId: lastPushedRankTitles.get(uid) ?? null });
    } catch (err: any) {
      console.warn('[Leaderboard] Lecture du rang impossible.', err?.message || err);
      res.status(500).json({ success: false, error: 'Lecture du rang impossible.' });
    }
  });

  app.get('/api/leaderboard/cached', async (req, res) => {
    try {
      const force = req.query.force === 'true';
      const timeframe = (req.query.timeframe as string) || 'ALL'; // 'ALL' | 'WEEK' | 'MONTH'

      await refreshLeaderboardCacheIfNeeded(force, Number(getEngineConfig().leaderboardServerCacheSeconds ?? 300) * 1000);

      // Filter by timeframe if requested
      let resultUsers = [...cachedLeaderboardUsers];
      if (timeframe === 'WEEK' || timeframe === 'MONTH') {
        const key = timeframe === 'WEEK' ? 'week' : 'month';
        resultUsers = resultUsers
          .map((u) => {
            const tStats = u.temporalStats?.[key] || {};
            return {
              ...u,
              stats: {
                ...u.stats,
                ...tStats,
                partiesPlayed: tStats.gamesPlayed || 0,
                partiesWon: tStats.gamesWon || 0,
                winRate:
                  (tStats.gamesPlayed || 0) > 0
                    ? Math.round(((tStats.gamesWon || 0) / tStats.gamesPlayed) * 100)
                    : 0,
                masteryScore: tStats.masteryScore || 0,
              },
            };
          })
          .filter((u) => isEligibleLeaderboardUser(u.uid, u));
      } else {
        resultUsers = resultUsers.filter((u) => isEligibleLeaderboardUser(u.uid, u));
      }

      const rankResult = computeLeaderboardRanks();
      res.json({
        success: true,
        users: withPublicRanks(resultUsers, rankResult.ranks),
        rankTiers: { tiers: rankResult.tiers, totalPlayers: rankResult.totalPlayers },
        timestamp: leaderboardCacheTimestamp,
        timeframe,
      });
    } catch (err: any) {
      console.warn('[Leaderboard Cache API] Error:', err.message);
      res.json({ success: true, users: withPublicRanks(cachedLeaderboardUsers, {}), timestamp: leaderboardCacheTimestamp || Date.now() });
    }
  });

  // Config publique (lecture seule, sans authentification) : uniquement les paramètres de portée client ou both.
  app.get('/api/config/public', (_req, res) => {
    const cfg = getEngineConfig() as unknown as Record<string, unknown>;
    const cacheSeconds = Math.max(0, Number(cfg.publicConfigCacheSeconds ?? PARAM_BY_KEY.publicConfigCacheSeconds.default) || 0);
    res.setHeader('Cache-Control', `public, max-age=${cacheSeconds}`);
    res.json({ configVersion: getEngineConfigVersion(), params: getPublicParams(cfg) });
  });
}
