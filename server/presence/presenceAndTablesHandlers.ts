import { randomBytes } from 'crypto';
import { WebSocket } from 'ws';
import type { MultiplayerRoom, UserPresence } from '../../src/types';
import type { KatikaEngineConfig } from '../engine/engineConfig';
import { FreeOpenTable, OpenTableRoomView, buildCashOpenLevels, buildFreeOpenTables } from '../rooms/openTablesRules';
import { recordPresenceSeen } from '../rooms/presenceDaily';
import type { ClientMessage, ServerMessage } from '../types';
import { DEFAULT_PRESENCE_SETTINGS, PresenceSettings, buildOnlinePlayers } from './onlinePlayersRules';
import type { PresenceSettingsRuntime } from './presenceSettingsStore';
import type { PlayerSanctionSummary, SocialCashRuntime, SocialClient } from './socialContext';

export interface PresenceAndTablesContext {
  rooms: Map<string, MultiplayerRoom>;
  clients: Map<string, SocialClient>;
  userPresences: Map<string, UserPresence>;
  presenceSettingsCache: Map<string, PresenceSettings>;
  openTableRefs: Map<string, { uid: string; roomId: string; expiresAt: number }>;
  cashViewAccessCache: Map<string, { allowed: boolean; fetchedAt: number }>;
  getEngineConfig: () => KatikaEngineConfig;
  getPresenceSettingsRuntime: () => PresenceSettingsRuntime;
  getCashRuntime: () => SocialCashRuntime;
  sendMessage: (socket: WebSocket, message: ServerMessage) => void;
  isVerifiedGooglePlayer: (client: SocialClient) => boolean;
  getActivePlayerSanction: (playerId: string) => PlayerSanctionSummary | null;
  getConfirmedFriendIds: (uid: string) => Promise<Set<string>>;
  getBlockedIds: (uid: string) => Promise<Set<string>>;
  loadPresenceSettings: (uid: string) => Promise<PresenceSettings | undefined>;
}

export function handleHeartbeatPresence(ctx: PresenceAndTablesContext, client: SocialClient, msg: ClientMessage): void {
  const now = Date.now();
  client.lastPing = now;

  // Présence quotidienne (joueurs « app ouverte » dans katika) : ignorée tant que l'identité est provisoire.
  if (!client.isProvisional) {
    recordPresenceSeen({
      playerId: client.playerId,
      playerName: msg.playerName,
      isAway: (msg as any).isAway === true,
      nowMs: now,
    });
  }

  // Update room lastSeenAt if in a room
  if (client.roomCode && ctx.rooms.has(client.roomCode)) {
    const room = ctx.rooms.get(client.roomCode)!;
    room.lastSeenAt = now;
    const player = (room.players || []).find((p) => p.id === client.playerId);
    if (player) {
      player.lastSeen = now;
      player.connected = true;
      if ((msg as any).isAway !== undefined) {
        player.isAway = (msg as any).isAway;
      }
    }
  }

  // Determine current room summary if active
  let currentRoomSummary = null;
  if (client.roomCode && ctx.rooms.has(client.roomCode)) {
    const room = ctx.rooms.get(client.roomCode)!;
    const humanPlayers = (room.players || []).filter((p) => p.isHuman && !p.isSpectator);
    const botPlayers = (room.players || []).filter((p) => !p.isHuman);
    const opponentNames = room.players
      .filter((p) => p.id !== client.playerId && !p.isSpectator)
      .map((p) => p.name);

    currentRoomSummary = {
      maxPlayers: room.maxPlayers,
      humanPlayersCount: humanPlayers.length,
      botPlayersCount: botPlayers.length,
      hasReplaceableBot: botPlayers.length > 0,
      baseBet: room.baseBet,
      status: room.status,
      opponentNames,
    };
  }

  // Update user presence
  const status = msg.statusPresence || (client.roomCode ? (ctx.rooms.get(client.roomCode)?.status === 'PLAYING' ? 'IN_GAME' : 'IN_LOBBY') : 'ONLINE_IDLE');
  const presence: UserPresence = {
    userId: client.playerId,
    displayName: msg.playerName || 'Joueur',
    avatarId: msg.avatarSeed || 'default',
    status,
    currentRoomCode: client.roomCode,
    currentRoomSummary,
    lastSeenAt: now,
  };
  ctx.userPresences.set(client.playerId, presence);
  if (ctx.isVerifiedGooglePlayer(client)) {
    void ctx.loadPresenceSettings(client.playerId);
  }

  ctx.sendMessage(client.socket, {
    type: 'PONG',
    timestamp: now,
  });
}

export async function handleGetFriendsPresence(ctx: PresenceAndTablesContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const friendUserIds = msg.friendUserIds || [];
  const now = Date.now();
  const presences: UserPresence[] = [];

  if (!client.playerId || friendUserIds.length === 0) {
    ctx.sendMessage(client.socket, {
      type: 'FRIENDS_PRESENCE_UPDATE',
      presences: [],
      timestamp: now,
    });
    return;
  }

  const confirmedFriendIds = await ctx.getConfirmedFriendIds(client.playerId);
  const freshSeconds = Number(ctx.getEngineConfig().friendPresenceFreshSeconds ?? 25);

  for (const friendId of friendUserIds) {
    if (!friendId) continue;
    // Filtrer silencieusement les UIDs qui ne sont pas de vrais amis confirmés
    if (!confirmedFriendIds.has(friendId)) continue;

    let presence = ctx.userPresences.get(friendId);
    const friendClient = ctx.clients.get(friendId);
    const isSocketOpen = friendClient && friendClient.socket.readyState === WebSocket.OPEN;

    if (presence && (now - presence.lastSeenAt < freshSeconds * 1000 || isSocketOpen)) {
      if (presence.currentRoomCode && ctx.rooms.has(presence.currentRoomCode)) {
        const room = ctx.rooms.get(presence.currentRoomCode)!;
        const humanPlayers = (room.players || []).filter((p) => p.isHuman && !p.isSpectator);
        const botPlayers = (room.players || []).filter((p) => !p.isHuman);
        const opponentNames = room.players
          .filter((p) => p.id !== friendId && !p.isSpectator)
          .map((p) => p.name);
        presence = {
          ...presence,
          status: room.status === 'PLAYING' ? 'IN_GAME' : 'IN_LOBBY',
          currentRoomSummary: {
            maxPlayers: room.maxPlayers,
            humanPlayersCount: humanPlayers.length,
            botPlayersCount: botPlayers.length,
            hasReplaceableBot: botPlayers.length > 0,
            baseBet: room.baseBet,
            status: room.status,
            opponentNames,
          },
        };
      }
      presences.push(presence);
    } else {
      presences.push({
        userId: friendId,
        displayName: 'Ami',
        avatarId: 'default',
        status: 'OFFLINE',
        lastSeenAt: presence ? presence.lastSeenAt : 0,
      });
    }
  }

  ctx.sendMessage(client.socket, {
    type: 'FRIENDS_PRESENCE_UPDATE',
    presences,
    timestamp: now,
  });
}

/** Liste des joueurs Google en ligne et visibles. Répond depuis la mémoire du serveur : aucune lecture Firestore. */
export function handleGetOnlinePlayers(ctx: PresenceAndTablesContext, client: SocialClient): void {
  if (!ctx.isVerifiedGooglePlayer(client)) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'AUTH_REQUIRED',
      error: 'Connecte-toi avec Google pour voir les joueurs en ligne.',
    });
    return;
  }
  const now = Date.now();
  const engineConfig = ctx.getEngineConfig();
  const onlinePlayers = buildOnlinePlayers({
    presences: ctx.userPresences.values(),
    nowMs: now,
    freshMs: Number(engineConfig.friendPresenceFreshSeconds ?? 25) * 1000,
    selfId: client.playerId,
    settingsOf: (id) => ctx.presenceSettingsCache.get(id),
    isSocketOpen: (id) => {
      const other = ctx.clients.get(id);
      return !!other && other.socket.readyState === WebSocket.OPEN;
    },
    roomStatusOf: (code) => {
      const room = ctx.rooms.get(code);
      if (!room) return undefined;
      return room.status === 'PLAYING' ? 'PLAYING' : room.status === 'LOBBY' ? 'LOBBY' : 'OTHER';
    },
    limit: Number(engineConfig.onlinePlayersListMax ?? 50),
  });
  ctx.sendMessage(client.socket, { type: 'ONLINE_PLAYERS_UPDATE', onlinePlayers, timestamp: now });
}

function toOpenTableView(ctx: PresenceAndTablesContext, room: MultiplayerRoom): OpenTableRoomView {
  const hostPlayer = (room.players || []).find((p) => p.id === (room.originalHostId || room.hostId));
  return {
    id: room.id,
    cash: Boolean(room.cash),
    cashClosed: room.cash?.closed,
    cashOpenSeats: room.cash ? Object.values(room.cash.seats || {}).filter((seat) => seat.open).length : undefined,
    cashRakePercent: room.cash?.rakePercent,
    isPublic: room.isPublic !== false,
    status: room.status,
    maxPlayers: room.maxPlayers,
    baseBet: room.baseBet,
    hostName: room.hostName,
    hostAvatarSeed: hostPlayer?.avatarSeed,
    players: (room.players || []).map((p) => {
      const other = ctx.clients.get(p.id);
      return {
        id: p.id,
        name: p.name,
        isHuman: Boolean(p.isHuman),
        isSpectator: Boolean(p.isSpectator),
        connected: Boolean(p.connected && other && other.socket.readyState === WebSocket.OPEN),
      };
    }),
  };
}

/** Tables gratuites ouvertes pour ce joueur. Les blocages sont relus (en mémoire tampon) pour les seuls joueurs des tables retenues. */
async function computeFreeOpenTables(ctx: PresenceAndTablesContext, uid: string, limit: number): Promise<FreeOpenTable[]> {
  const views = [...ctx.rooms.values()].filter((r) => r && r.id && r.players && r.players.length > 0).map((r) => toOpenTableView(ctx, r));
  const friendIds = await ctx.getConfirmedFriendIds(uid);
  const firstPass = buildFreeOpenTables({ rooms: views, selfId: uid, friendIds, isHidden: () => false, isBlockedWith: () => false, limit: limit * 3 });

  const seatedIds = new Set<string>();
  firstPass.forEach((t) => {
    const room = ctx.rooms.get(t.roomId);
    (room?.players || []).forEach((p) => {
      if (p.isHuman && !p.isSpectator && p.id !== uid) seatedIds.add(p.id);
    });
  });
  const mine = await ctx.getBlockedIds(uid);
  const theirs = new Map<string, Set<string>>();
  const hidden = new Set<string>();
  await Promise.all(
    [...seatedIds].map(async (id) => {
      theirs.set(id, await ctx.getBlockedIds(id));
      if (friendIds.has(id)) {
        const settings = await ctx.loadPresenceSettings(id);
        if (settings?.hidden) hidden.add(id);
      }
    })
  );
  return buildFreeOpenTables({
    rooms: views,
    selfId: uid,
    friendIds,
    isHidden: (id) => hidden.has(id),
    isBlockedWith: (id) => mine.has(id) || Boolean(theirs.get(id)?.has(uid)),
    limit,
  });
}

/** Le joueur peut-il voir les niveaux Kora Cash ? Mêmes conditions d'accès que l'entrée, sans le consentement (la page Cash le demande). */
export async function mayViewCashLevels(ctx: PresenceAndTablesContext, uid: string): Promise<boolean> {
  const now = Date.now();
  const engineConfig = ctx.getEngineConfig();
  const cacheMs = Number(engineConfig.openTablesAccessCacheSeconds ?? 60) * 1000;
  const cached = ctx.cashViewAccessCache.get(uid);
  if (cached && now - cached.fetchedAt < cacheMs) return cached.allowed;
  let allowed = false;
  try {
    const runtime = ctx.getCashRuntime();
    const { open } = await runtime.getAccess();
    if (open && !engineConfig.isMaintenanceMode) {
      const sanction = ctx.getActivePlayerSanction(uid);
      const banned = Boolean(sanction && (sanction.status === 'BANNED' || sanction.sanctionType === 'TEMP_BAN' || sanction.sanctionType === 'PERM_BAN'));
      allowed = !banned && (await runtime.checkEntry(uid)) === null;
    }
  } catch (err) {
    console.error('[KoraCash] Droit de voir les niveaux impossible à lire:', err instanceof Error ? err.message : String(err));
  }
  ctx.cashViewAccessCache.set(uid, { allowed, fetchedAt: now });
  return allowed;
}

/** Liste des tables ouvertes : gratuites (salons publics et tables d'amis) ou niveaux Kora Cash. Une seule des deux par demande. */
export async function handleGetOpenTables(ctx: PresenceAndTablesContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  if (!ctx.isVerifiedGooglePlayer(client)) {
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'AUTH_REQUIRED', error: 'Connecte-toi avec Google pour voir les tables ouvertes.' });
    return;
  }
  const uid = client.playerId;
  const now = Date.now();

  if (msg.openTablesMode === 'CASH') {
    const levels = (await mayViewCashLevels(ctx, uid))
      ? buildCashOpenLevels([...ctx.rooms.values()].filter((r) => r && r.cash).map((r) => toOpenTableView(ctx, r)))
      : [];
    ctx.sendMessage(client.socket, { type: 'OPEN_TABLES_UPDATE', openTables: { mode: 'CASH', levels }, timestamp: now });
    return;
  }

  const engineConfig = ctx.getEngineConfig();
  const lifetimeMs = Number(engineConfig.openTableRefLifetimeSeconds ?? 120) * 1000;
  for (const [ref, entry] of ctx.openTableRefs) {
    if (entry.expiresAt <= now) ctx.openTableRefs.delete(ref);
  }
  const found = await computeFreeOpenTables(ctx, uid, Number(engineConfig.openTablesListMax ?? 30));
  const tables = found.map(({ roomId, ...entry }) => {
    if (entry.kind === 'PUBLIC') return entry;
    const ref = randomBytes(9).toString('hex');
    ctx.openTableRefs.set(ref, { uid, roomId, expiresAt: now + lifetimeMs });
    return { ...entry, id: ref };
  });
  ctx.sendMessage(client.socket, { type: 'OPEN_TABLES_UPDATE', openTables: { mode: 'FREE', tables }, timestamp: now });
}

/** Clic sur une table d'ami : le code n'est donné qu'après revérification (ami toujours assis, place libre, aucun blocage). */
export async function handleResolveOpenTable(ctx: PresenceAndTablesContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const refuse = () =>
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'ROOM_NOT_FOUND', error: 'Cette table n\'est plus disponible. Actualise la liste.' });
  if (!ctx.isVerifiedGooglePlayer(client)) return refuse();
  const entry = typeof msg.tableRef === 'string' ? ctx.openTableRefs.get(msg.tableRef) : undefined;
  if (!entry || entry.uid !== client.playerId || entry.expiresAt <= Date.now()) return refuse();
  const stillOpen = (await computeFreeOpenTables(ctx, client.playerId, Number(ctx.getEngineConfig().openTablesListMax ?? 30) * 2)).some((t) => t.roomId === entry.roomId);
  if (!stillOpen) return refuse();
  ctx.sendMessage(client.socket, { type: 'OPEN_TABLE_TARGET', matchedRoomCode: entry.roomId, timestamp: Date.now() });
}

export async function handleGetPresenceSettings(ctx: PresenceAndTablesContext, client: SocialClient): Promise<void> {
  if (!ctx.isVerifiedGooglePlayer(client)) return;
  const settings = (await ctx.loadPresenceSettings(client.playerId)) ?? { ...DEFAULT_PRESENCE_SETTINGS };
  ctx.sendMessage(client.socket, { type: 'PRESENCE_SETTINGS', presenceSettings: settings, timestamp: Date.now() });
}

export async function handleSetPresenceSettings(ctx: PresenceAndTablesContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  if (!ctx.isVerifiedGooglePlayer(client)) return;
  const current = (await ctx.loadPresenceSettings(client.playerId)) ?? { ...DEFAULT_PRESENCE_SETTINGS };
  const patch = msg.presenceSettings || {};
  const next: PresenceSettings = {
    hidden: typeof patch.hidden === 'boolean' ? patch.hidden : current.hidden,
    friendsOnlyInvites: typeof patch.friendsOnlyInvites === 'boolean' ? patch.friendsOnlyInvites : current.friendsOnlyInvites,
    searchAlerts: typeof patch.searchAlerts === 'boolean' ? patch.searchAlerts : current.searchAlerts,
  };
  try {
    await ctx.getPresenceSettingsRuntime().save(client.playerId, next);
  } catch (err) {
    console.error('[RoomManager] Enregistrement des réglages de visibilité impossible:', err instanceof Error ? err.message : String(err));
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'GENERIC',
      error: 'Ton réglage n\'a pas pu être enregistré. Réessaie.',
    });
    ctx.sendMessage(client.socket, { type: 'PRESENCE_SETTINGS', presenceSettings: current, timestamp: Date.now() });
    return;
  }
  ctx.presenceSettingsCache.set(client.playerId, next);
  ctx.sendMessage(client.socket, { type: 'PRESENCE_SETTINGS', presenceSettings: next, timestamp: Date.now() });
}
