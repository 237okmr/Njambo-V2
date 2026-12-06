import { WebSocket } from 'ws';
import type { MultiplayerRoom } from '../../src/types';
import type { ClientMessage, ServerMessage } from '../types';
import { pushService } from '../pushService';
import { isGoogleUserId } from './onlinePlayersRules';
import {
  SearchCall,
  SearchCallView,
  addPartant,
  buildCallViews,
  checkSearchCooldown,
  isCallLive,
  normalizeSearchMode,
  selectRecipients,
} from './searchCallsRules';
import type { SocialClient, SocialContext } from './socialContext';

/** Droit de lancer un appel Cash ou d'y répondre : accès Kora Cash ouvert, 18 ans confirmés, ni pause ni exclusion. */
export async function mayUseCashSearch(ctx: SocialContext, uid: string): Promise<boolean> {
  const now = Date.now();
  const cacheMs = Number(ctx.getEngineConfig().openTablesAccessCacheSeconds ?? 60) * 1000;
  const cached = ctx.cashSearchAccessCache.get(uid);
  if (cached && now - cached.fetchedAt < cacheMs) return cached.allowed;
  let allowed = false;
  try {
    allowed = (await ctx.mayViewCashLevels(uid)) && (await ctx.getCashRuntime().hasConsent(uid));
  } catch (err) {
    console.warn('[RoomManager] Droit d\'appel Kora Cash impossible à lire:', err instanceof Error ? err.message : String(err));
  }
  ctx.cashSearchAccessCache.set(uid, { allowed, fetchedAt: now });
  return allowed;
}

/** Joueur connecté et pas en pleine partie : il peut encore être rejoint. */
function isSearchCallerAvailable(ctx: SocialContext, uid: string): boolean {
  const other = ctx.clients.get(uid);
  if (!other || other.socket.readyState !== WebSocket.OPEN) return false;
  const presence = ctx.userPresences.get(uid);
  if (presence?.status === 'IN_GAME') return false;
  const room = other.roomCode ? ctx.rooms.get(other.roomCode) : undefined;
  return !(room && room.status === 'PLAYING');
}

/** Table gratuite en attente où l'appelant est assis, avec une place libre. Sinon null. */
function findJoinableCallerRoom(ctx: SocialContext, uid: string): MultiplayerRoom | null {
  const other = ctx.clients.get(uid);
  const room = other?.roomCode ? ctx.rooms.get(other.roomCode) : undefined;
  if (!room || room.cash || room.status !== 'LOBBY') return null;
  if (!(room.players || []).some((p) => p.id === uid)) return null;
  return (room.players || []).length < room.maxPlayers ? room : null;
}

/** Appels visibles par ce joueur, et son propre appel. Rien n'est lu dans Firestore hors listes déjà mises en cache. */
export async function buildSearchViewFor(
  ctx: SocialContext,
  uid: string
): Promise<{ views: SearchCallView[]; mine: ServerMessage['mySearch'] }> {
  const now = Date.now();
  const live = [...ctx.searchCalls.values()].filter((c) => isCallLive(c, now));
  const mineCall = ctx.searchCalls.get(uid);
  const mine = mineCall && isCallLive(mineCall, now) ? { mode: mineCall.mode, expiresAt: mineCall.expiresAt, partants: mineCall.partants } : null;
  const others = live.filter((c) => c.userId !== uid);
  if (others.length === 0) return { views: [], mine };

  const [friendIds, settings, myBlocked] = await Promise.all([
    ctx.getConfirmedFriendIds(uid),
    ctx.loadPresenceSettings(uid),
    ctx.getBlockedIds(uid),
  ]);
  const blockedByCaller = new Set<string>();
  await Promise.all(
    others.map(async (c) => {
      if (myBlocked.has(c.userId) || (await ctx.getBlockedIds(c.userId)).has(uid)) blockedByCaller.add(c.userId);
    })
  );
  const cashOk = others.some((c) => c.mode === 'CASH') ? await mayUseCashSearch(ctx, uid) : false;
  const views = buildCallViews({
    viewerId: uid,
    calls: others,
    nowMs: now,
    friendIds,
    canSeeMode: (mode) => (mode === 'CASH' ? cashOk : true),
    isBlocked: (id) => blockedByCaller.has(id),
    isCallerAvailable: (id) => isSearchCallerAvailable(ctx, id),
    canJoinCaller: (id) => findJoinableCallerRoom(ctx, id) !== null && !blockedByCaller.has(id),
    strangerAllowed: settings?.searchAlerts === true,
    limit: Number(ctx.getEngineConfig().onlinePlayersListMax ?? 50),
  });
  return { views, mine };
}

/** Envoie à ce joueur (s'il est connecté) les appels qu'il voit. */
export async function sendSearchCallsTo(ctx: SocialContext, uid: string): Promise<void> {
  const target = ctx.clients.get(uid);
  if (!target || target.socket.readyState !== WebSocket.OPEN || !ctx.isVerifiedGooglePlayer(target)) return;
  try {
    const { views, mine } = await buildSearchViewFor(ctx, uid);
    ctx.sendMessage(target.socket, { type: 'SEARCH_CALLS_UPDATE', searchCalls: views, mySearch: mine, timestamp: Date.now() });
  } catch (err) {
    console.warn('[RoomManager] Liste des appels impossible à produire:', err instanceof Error ? err.message : String(err));
  }
}

export async function handleStartSearch(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const refuse = (error: string, errorCode: 'AUTH_REQUIRED' | 'RATE_LIMITED' | 'GENERIC' = 'GENERIC') =>
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode, error });
  if (msg.isGuest || !ctx.isVerifiedGooglePlayer(client)) return refuse('Connecte-toi avec Google pour dire que tu cherches une partie.', 'AUTH_REQUIRED');
  const uid = client.playerId;
  const mode = normalizeSearchMode(msg.searchMode);
  if (!mode) return refuse('Ton appel n\'a pas pu être lancé. Réessaie.');

  const sanction = ctx.getActivePlayerSanction(uid);
  if (sanction && (sanction.status === 'BANNED' || sanction.sanctionType === 'TEMP_BAN' || sanction.sanctionType === 'PERM_BAN')) {
    return refuse('Tu ne peux pas lancer d\'appel pour le moment.');
  }
  const engineConfig = ctx.getEngineConfig();
  if (engineConfig.isMaintenanceMode) return refuse('Le jeu est en maintenance. Réessaie plus tard.');
  if (!isSearchCallerAvailable(ctx, uid)) return refuse('Tu ne peux pas lancer d\'appel en pleine partie.');
  if (mode === 'CASH') {
    const access = await ctx.getCashRuntime().getAccess().catch(() => ({ open: false }));
    if (!access.open || !(await mayUseCashSearch(ctx, uid))) return refuse('Kora Cash n\'est pas accessible pour toi pour le moment.');
  }

  const now = Date.now();
  const existing = ctx.searchCalls.get(uid);
  if (existing && isCallLive(existing, now)) {
    void sendSearchCallsTo(ctx, uid);
    return;
  }
  const cooldownMs = Number(engineConfig.searchCallCooldownSeconds ?? 300) * 1000;
  const cooldown = checkSearchCooldown(ctx.lastSearchNotifiedAt.get(uid), now, cooldownMs);
  if (!cooldown.allowed) {
    const minutes = Math.max(1, Math.ceil(cooldown.retryAfterMs / 60000));
    return refuse(`Patiente ${minutes} minute${minutes > 1 ? 's' : ''} avant de relancer un appel.`, 'RATE_LIMITED');
  }

  const presence = ctx.userPresences.get(uid);
  const displayName = (msg.playerName || presence?.displayName || 'Un joueur').toString().replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || 'Un joueur';
  const avatarId = (msg.avatarSeed || presence?.avatarId || 'default').toString().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'default';
  const call: SearchCall = {
    userId: uid,
    displayName,
    avatarId,
    mode,
    startedAt: now,
    expiresAt: now + Number(engineConfig.searchCallLifetimeSeconds ?? 1200) * 1000,
    partants: [],
  };
  ctx.searchCalls.set(uid, call);
  ctx.lastSearchNotifiedAt.set(uid, now);

  await notifySearchRecipients(ctx, call);
  void sendSearchCallsTo(ctx, uid);
}

/** Joueurs Google connus de la présence, avec leur statut et leurs réglages d'alertes déjà en mémoire (rien n'est lu dans Firestore). */
export function presenceCandidates(
  ctx: SocialContext,
  now: number
): Array<{ userId: string; status: 'AVAILABLE' | 'IN_SOLO' | 'IN_LOBBY' | 'IN_GAME'; online: boolean; searchAlerts?: boolean; hidden?: boolean }> {
  const freshMs = Number(ctx.getEngineConfig().friendPresenceFreshSeconds ?? 25) * 1000;
  return [...ctx.userPresences.values()]
    .filter((p) => isGoogleUserId(p.userId))
    .map((p) => {
      const open = ctx.clients.get(p.userId);
      const socketOpen = !!open && open.socket.readyState === WebSocket.OPEN;
      const room = p.currentRoomCode ? ctx.rooms.get(p.currentRoomCode) : undefined;
      const status: 'AVAILABLE' | 'IN_SOLO' | 'IN_LOBBY' | 'IN_GAME' =
        (room && room.status === 'PLAYING') || p.status === 'IN_GAME' ? 'IN_GAME' : p.status === 'IN_SOLO' ? 'IN_SOLO' : p.status === 'IN_LOBBY' || room ? 'IN_LOBBY' : 'AVAILABLE';
      const settings = ctx.presenceSettingsCache.get(p.userId);
      return {
        userId: p.userId,
        status,
        online: p.status !== 'OFFLINE' && (socketOpen || now - p.lastSeenAt < freshMs),
        searchAlerts: settings?.searchAlerts,
        hidden: settings?.hidden,
      };
    });
}

/** Prévient les destinataires de l'appel : liste en direct s'ils sont connectés, notification dans tous les cas. */
async function notifySearchRecipients(ctx: SocialContext, call: SearchCall): Promise<void> {
  const uid = call.userId;
  const now = Date.now();
  try {
    const friendIds = await ctx.getConfirmedFriendIds(uid);
    const candidates = presenceCandidates(ctx, now);
    const picked = selectRecipients({
      callerId: uid,
      friendIds,
      candidates,
      offlineFriendIds: friendIds,
      max: Number(ctx.getEngineConfig().searchCallMaxRecipients ?? 20),
    });
    const myBlocked = await ctx.getBlockedIds(uid);

    await Promise.all(
      picked.map(async ({ userId: rid }) => {
        try {
          if (myBlocked.has(rid) || (await ctx.getBlockedIds(rid)).has(uid)) return;
          if (call.mode === 'CASH' && !(await mayUseCashSearch(ctx, rid))) return;
          void sendSearchCallsTo(ctx, rid);
          const body = call.mode === 'CASH' ? 'Kora Cash · argent réel, 18 ans et plus. Ouvre Social pour répondre.' : 'Ouvre Social pour lui répondre.';
          pushService
            .sendNotificationToUser(rid, {
              title: `🃏 ${call.displayName} cherche une partie`,
              body,
              icon: '/icon-192.png',
              badge: '/badge-96.png',
              tag: `search-${uid}`,
              data: {
                type: 'SEARCH_CALL',
                mode: call.mode,
                fromUserId: uid,
                fromUserName: call.displayName,
                expiresAt: call.expiresAt,
                url: `/game/?social=calls&mode=${call.mode === 'CASH' ? 'cash' : 'free'}`,
              },
            })
            .catch((err) => console.warn('[RoomManager] Notification d\'appel non envoyée:', err));
        } catch (err) {
          console.warn('[RoomManager] Destinataire d\'appel ignoré:', err instanceof Error ? err.message : String(err));
        }
      })
    );
  } catch (err) {
    console.error('[RoomManager] Notification des appels impossible:', err instanceof Error ? err.message : String(err));
  }
}

export async function handleStopSearch(ctx: SocialContext, client: SocialClient): Promise<void> {
  if (!ctx.isVerifiedGooglePlayer(client)) return;
  ctx.searchCalls.delete(client.playerId);
  await sendSearchCallsTo(ctx, client.playerId);
}

/** « Partant » : rejoint l'appelant s'il est assis à une table gratuite libre, sinon le prévient. Jamais de table rejointe côté Cash. */
export async function handleReplySearch(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const gone = () => ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Cet appel n\'est plus actif.' });
  if (msg.isGuest || !ctx.isVerifiedGooglePlayer(client)) {
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'AUTH_REQUIRED', error: 'Connecte-toi avec Google pour répondre.' });
    return;
  }
  const uid = client.playerId;
  const targetId = typeof msg.targetPlayerId === 'string' ? msg.targetPlayerId : '';
  const call = ctx.searchCalls.get(targetId);
  if (!call || targetId === uid || !isCallLive(call, Date.now())) return gone();

  const { views } = await buildSearchViewFor(ctx, uid);
  const view = views.find((v) => v.userId === targetId);
  if (!view) return gone();

  if (view.canJoin) {
    const room = findJoinableCallerRoom(ctx, targetId);
    if (room) {
      ctx.sendMessage(client.socket, { type: 'OPEN_TABLE_TARGET', matchedRoomCode: room.id, timestamp: Date.now() });
      return;
    }
  }

  const presence = ctx.userPresences.get(uid);
  const partant = {
    userId: uid,
    displayName: (msg.playerName || presence?.displayName || 'Un joueur').toString().replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || 'Un joueur',
    avatarId: (msg.avatarSeed || presence?.avatarId || 'default').toString().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'default',
  };
  const next = addPartant(call.partants, partant, Number(ctx.getEngineConfig().searchCallMaxPartants ?? 10));
  if (!next) {
    const already = call.partants.some((p) => p.userId === uid);
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'GENERIC',
      error: already ? 'Tu as déjà répondu à cet appel.' : 'Cet appel a déjà assez de réponses.',
    });
    return;
  }
  call.partants = next;
  ctx.sendMessage(client.socket, { type: 'NOTIFICATION', notification: `${call.displayName} est prévenu : tu es partant.` });
  void sendSearchCallsTo(ctx, targetId);
  pushService
    .sendNotificationToUser(targetId, {
      title: `🃏 ${partant.displayName} est partant !`,
      body: 'Ouvre Social pour l\'inviter.',
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      tag: `search-reply-${targetId}`,
      data: {
        type: 'SEARCH_CALL',
        mode: call.mode,
        reply: true,
        fromUserId: uid,
        fromUserName: partant.displayName,
        expiresAt: call.expiresAt,
        url: `/game/?social=calls&mode=${call.mode === 'CASH' ? 'cash' : 'free'}`,
      },
    })
    .catch((err) => console.warn('[RoomManager] Notification de réponse non envoyée:', err));
}
