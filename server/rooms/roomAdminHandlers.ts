import { WebSocket } from 'ws';
import type { MultiplayerRoom } from '../../src/types';
import type { KatikaEngineConfig } from '../engine/engineConfig';
import type { ServerMessage } from '../types';
import type { PlayerSanctionSummary } from '../presence/socialContext';

export interface AuditLogEntry {
  id: string;
  timestamp: number;
  type: 'SERVER_ERROR' | 'ANOMALY' | 'KATIKA_ACTION' | 'AUTH' | 'CONFIG_CHANGE';
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  actor: string;
  summary: string;
  details?: Record<string, any>;
}

export interface PlayerSanctionRecord {
  status: 'ACTIVE' | 'WARNED' | 'BANNED';
  bannedReason?: string;
  banType?: 'NONE' | 'TEMPORARY' | 'PERMANENT';
  banExpiresAt?: number | null;
  warningsCount?: number;
  warningsHistory?: Array<{ date: number; reason: string; actor: string }>;
  sanctionType?: 'WARNING' | 'RESTRICT_CREATE_ROOM' | 'RESTRICT_JOIN_PRIVATE' | 'TEMP_BAN' | 'PERM_BAN';
  consecutiveForfeits?: number;
  totalForfeits?: number;
  lastIncidentAt?: number;
}

export interface MatchHistoryRecord {
  id: string;
  mode: 'MULTIPLAYER';
  playerCount: number;
  winType: string;
  winnerName: string;
  winnerId?: string;
  roundsCount: number;
  potWon?: number;
  createdAt: number;
}

export interface RoomAdminClient {
  socket: WebSocket;
  playerId: string;
  roomCode: string | null;
}

export interface LiveTelemetrySnapshot {
  connectedSockets: number;
  activeRooms: number;
  lobbyRooms: number;
  inGameRooms: number;
  twoPlayersRooms: number;
  threePlayersRooms: number;
  fourPlayersRooms: number;
  roomsList: Array<{
    id: string;
    hostName: string;
    status: string;
    playerCount: number;
    maxPlayers: number;
    baseBet?: number;
    initialCapital?: number;
    pot?: number;
    turnTimerSeconds: number;
    turnRemainingSeconds?: number;
    dealerIndex?: number;
    leadIndex?: number;
    instantWinReveal?: any;
    currentRound?: number;
    currentTrickNumber?: number;
    activePlayerIndex?: number | null;
    activePlayerName?: string | null;
    leadSuit?: string | null;
    tableCards?: any[];
    tricksHistory?: any[];
    createdAt: number;
    isPublic: boolean;
    betIncreaseProposal?: any;
    capacityExtensionProposal?: any;
    integrationProposal?: any;
    showKoraHunterAlert?: boolean;
    hunterPlayerName?: string | null;
    players: Array<{
      id: string;
      name: string;
      isHost: boolean;
      isHuman: boolean;
      connected: boolean;
      score: number;
      capital?: number;
      cardsLeft?: number;
      hand?: any[];
      tricksWonInRound?: number;
      isEliminated?: boolean;
      isFoldedInRound?: boolean;
      aiStrategy?: string;
    }>;
  }>;
  liveBetProposalsActive: number;
  liveCapacityVotesActive: number;
  liveKoraHunterAlertsActive: number;
}

export interface RoomAdminContext {
  rooms: Map<string, MultiplayerRoom>;
  roomStates: Map<string, unknown>;
  clients: Map<string, RoomAdminClient>;
  matchHistory: MatchHistoryRecord[];
  auditLogs: AuditLogEntry[];
  playerSanctions: Map<string, PlayerSanctionRecord>;
  playerChipOverrides: Map<string, number>;
  getAuditSink: () => ((log: AuditLogEntry) => void) | null;
  getEngineConfig: () => KatikaEngineConfig;
  sendMessage: (socket: WebSocket, message: ServerMessage) => void;
  destroyRoom: (roomCode: string, reason?: string) => void;
  broadcastRoomState: (roomCode: string) => void;
  evaluateAutoStart: (roomCode: string) => void;
  getOrCreateActiveState: (roomCode: string, room: MultiplayerRoom) => unknown;
  leaveCashTable: (room: MultiplayerRoom, roomCode: string, uid: string, state: unknown) => void;
}

export function getActivePlayerSanction(ctx: RoomAdminContext, playerId: string): PlayerSanctionSummary | null {
  const sanction = ctx.playerSanctions.get(playerId);
  if (!sanction) return null;

  if (sanction.banExpiresAt && Date.now() >= sanction.banExpiresAt) {
    if (sanction.status === 'BANNED' || sanction.sanctionType === 'TEMP_BAN') {
      ctx.playerSanctions.delete(playerId);
      return null;
    }
    sanction.status = 'ACTIVE';
    sanction.sanctionType = undefined;
    sanction.banExpiresAt = null;
  }

  if (sanction.status === 'ACTIVE' && !sanction.sanctionType) return null;
  return sanction;
}

export function recordPlayerForfeit(
  ctx: RoomAdminContext,
  playerId: string,
  reason: string
): {
  sanctionType?: 'WARNING' | 'RESTRICT_CREATE_ROOM' | 'RESTRICT_JOIN_PRIVATE' | 'TEMP_BAN';
  expiresAt?: number | null;
  message: string;
} {
  const existing = ctx.playerSanctions.get(playerId) || {
    status: 'ACTIVE' as const,
    consecutiveForfeits: 0,
    totalForfeits: 0,
    lastIncidentAt: 0,
  };

  const consecutive = (existing.consecutiveForfeits || 0) + 1;
  const total = (existing.totalForfeits || 0) + 1;
  const now = Date.now();

  let status: 'ACTIVE' | 'WARNED' | 'BANNED' = 'ACTIVE';
  let sanctionType: 'WARNING' | 'RESTRICT_CREATE_ROOM' | 'RESTRICT_JOIN_PRIVATE' | 'TEMP_BAN' | undefined;
  let expiresAt: number | null = null;
  let message = '';

  const engineConfig = ctx.getEngineConfig();
  const tempBanMinutes = Number(engineConfig.fairPlayTempBanMinutes ?? 60);
  const restrictJoinMinutes = Number(engineConfig.fairPlayRestrictJoinMinutes ?? 30);
  const restrictCreateMinutes = Number(engineConfig.fairPlayRestrictCreateMinutes ?? 15);

  if (consecutive >= 5) {
    status = 'BANNED';
    sanctionType = 'TEMP_BAN';
    expiresAt = now + tempBanMinutes * 60 * 1000;
    message = `🚫 Sanction Fair-Play : Suspension temporaire du multijoueur pendant ${tempBanMinutes} minute${tempBanMinutes > 1 ? 's' : ''} pour abandons répétés.`;
  } else if (consecutive === 4) {
    status = 'WARNED';
    sanctionType = 'RESTRICT_JOIN_PRIVATE';
    expiresAt = now + restrictJoinMinutes * 60 * 1000;
    message = `⚠️ Sanction Fair-Play : Restriction de rejoindre des tables privées pendant ${restrictJoinMinutes} minutes.`;
  } else if (consecutive === 3) {
    status = 'WARNED';
    sanctionType = 'RESTRICT_CREATE_ROOM';
    expiresAt = now + restrictCreateMinutes * 60 * 1000;
    message = `⚠️ Sanction Fair-Play : Restriction de création de salon pendant ${restrictCreateMinutes} minutes.`;
  } else if (consecutive === 2) {
    status = 'WARNED';
    sanctionType = 'WARNING';
    message = `⚠️ Avertissement Fair-Play : 2 abandons consécutifs. Le prochain entraînera une suspension de création de salon (${restrictCreateMinutes} min).`;
  } else {
    status = 'WARNED';
    sanctionType = 'WARNING';
    message = 'ℹ️ Rappel Fair-Play : Quitter une partie en cours pénalise tes adversaires.';
  }

  ctx.playerSanctions.set(playerId, {
    ...existing,
    status,
    sanctionType,
    banExpiresAt: expiresAt,
    consecutiveForfeits: consecutive,
    totalForfeits: total,
    lastIncidentAt: now,
    bannedReason: message,
  });

  addAuditLog(ctx, {
    id: `log-${Date.now()}`,
    timestamp: now,
    type: 'KATIKA_ACTION',
    severity: consecutive >= 3 ? 'WARNING' : 'INFO',
    actor: 'Fair-Play Engine',
    summary: `Forfait joueur (${playerId}) : ${consecutive} consécutif(s) ➔ ${sanctionType || 'Rappel'}`,
    details: { playerId, reason, consecutive, total, sanctionType, expiresAt },
  });

  return { sanctionType, expiresAt, message };
}

export function recordPlayerGameCompleted(ctx: RoomAdminContext, playerId: string): void {
  const existing = ctx.playerSanctions.get(playerId);
  if (existing) {
    existing.consecutiveForfeits = 0;
    if (existing.status === 'WARNED' && (!existing.banExpiresAt || Date.now() >= existing.banExpiresAt)) {
      existing.status = 'ACTIVE';
      existing.sanctionType = undefined;
    }
  }
}

export function addAuditLog(ctx: RoomAdminContext, log: AuditLogEntry): void {
  ctx.auditLogs.unshift(log);
  if (ctx.auditLogs.length > 500) {
    ctx.auditLogs.pop();
  }
  ctx.getAuditSink()?.(log);
}

export function banPlayer(
  ctx: RoomAdminContext,
  playerId: string,
  reason: string,
  banType: 'TEMPORARY' | 'PERMANENT',
  expiresAt?: number | null,
  actor: string = 'Katika Master'
): void {
  ctx.playerSanctions.set(playerId, {
    status: 'BANNED',
    bannedReason: reason,
    banType,
    banExpiresAt: expiresAt || null,
  });

  // Disconnect active socket immediately
  const client = ctx.clients.get(playerId);
  if (client && client.socket.readyState === WebSocket.OPEN) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'BANNED',
      error: `Ton compte a été suspendu par le Katika. Motif : ${reason}`,
    });
    client.socket.close();
  }

  // Kick from active rooms
  ctx.rooms.forEach((room, roomCode) => {
    if ((room.players || []).some((p) => p.id === playerId)) {
      adminKickPlayer(ctx, roomCode, playerId);
    }
  });

  addAuditLog(ctx, {
    id: `log-${Date.now()}`,
    timestamp: Date.now(),
    type: 'KATIKA_ACTION',
    severity: 'CRITICAL',
    actor,
    summary: `Sanction joueur (${playerId}) : BANNED (${banType})`,
    details: { playerId, reason, banType, expiresAt },
  });
}

export function updatePlayerChips(
  ctx: RoomAdminContext,
  playerId: string,
  newBalance: number,
  reason: string,
  actor: string = 'Katika Master'
): void {
  ctx.playerChipOverrides.set(playerId, Math.max(0, newBalance));

  addAuditLog(ctx, {
    id: `log-${Date.now()}`,
    timestamp: Date.now(),
    type: 'KATIKA_ACTION',
    severity: 'WARNING',
    actor,
    summary: `Ajustement jetons pour (${playerId}) ➔ ${newBalance} FCFA`,
    details: { playerId, newBalance, reason },
  });
}

export function getPlayerSanctions(ctx: RoomAdminContext): Record<string, PlayerSanctionRecord> {
  const obj: Record<string, PlayerSanctionRecord> = {};
  ctx.playerSanctions.forEach((val, key) => {
    obj[key] = val;
  });
  return obj;
}

export function getPlayerChipOverrides(ctx: RoomAdminContext): Record<string, number> {
  const obj: Record<string, number> = {};
  ctx.playerChipOverrides.forEach((val, key) => {
    obj[key] = val;
  });
  return obj;
}

export function recordFinishedMatch(ctx: RoomAdminContext, record: MatchHistoryRecord): void {
  if (!ctx.matchHistory.some((m) => m.id === record.id)) {
    ctx.matchHistory.unshift(record);
    if (ctx.matchHistory.length > 200) {
      ctx.matchHistory.pop();
    }
  }
}

export function getLiveTelemetry(ctx: RoomAdminContext): LiveTelemetrySnapshot {
  let connectedSockets = 0;
  ctx.clients.forEach((c) => {
    if (c.socket.readyState === WebSocket.OPEN) {
      connectedSockets++;
    }
  });

  let lobbyRooms = 0;
  let inGameRooms = 0;
  let twoPlayersRooms = 0;
  let threePlayersRooms = 0;
  let fourPlayersRooms = 0;
  let liveBetProposalsActive = 0;
  let liveCapacityVotesActive = 0;
  let liveKoraHunterAlertsActive = 0;

  const roomsList = Array.from(ctx.rooms.values()).map((room) => {
    if (room.status === 'LOBBY') lobbyRooms++;
    if (room.status === 'PLAYING') inGameRooms++;
    if (room.maxPlayers === 2) twoPlayersRooms++;
    else if (room.maxPlayers === 3) threePlayersRooms++;
    else if (room.maxPlayers === 4) fourPlayersRooms++;

    const gs = room.gameState;
    const currentTrick = gs ? gs.currentTrick : null;

    if (room.betIncreaseProposal) {
      liveBetProposalsActive++;
    }
    if (room.capacityExtensionProposal && room.capacityExtensionProposal.status === 'VOTING') {
      liveCapacityVotesActive++;
    }
    if (gs?.showKoraHunterAlert) {
      liveKoraHunterAlertsActive++;
    }

    const hunterPlayer = gs?.showKoraHunterAlert
      ? (gs.players || []).find((p) => p.tricksWonInRound >= 3 && !p.isEliminated && !p.isFoldedInRound)
      : null;

    return {
      id: room.id,
      hostName: room.hostName,
      status: room.status,
      playerCount: (room.players || []).length,
      maxPlayers: room.maxPlayers,
      baseBet: room.baseBet,
      initialCapital: room.initialCapital,
      pot: gs?.pot || 0,
      turnTimerSeconds: room.turnTimerSeconds || 15,
      turnRemainingSeconds: gs?.turnStartedAt
        ? Math.max(0, (room.turnTimerSeconds || 15) - Math.floor((Date.now() - gs.turnStartedAt) / 1000))
        : (room.turnTimerSeconds || 15),
      dealerIndex: gs?.dealerIndex ?? 0,
      leadIndex: gs?.leadIndex ?? 0,
      instantWinReveal: gs?.instantWinReveal || null,
      currentRound: gs?.partieCount || 1,
      currentTrickNumber: currentTrick?.trickNumber || (gs?.tricksHistory?.length ? gs.tricksHistory.length + 1 : 1),
      activePlayerIndex: gs?.currentTurnIndex ?? null,
      activePlayerName: gs && gs.players[gs.currentTurnIndex] ? gs.players[gs.currentTurnIndex].name : null,
      leadSuit: currentTrick?.leadSuit || null,
      tableCards: currentTrick?.plays?.map((play) => ({
        card: play.card,
        playerName: play.playerName,
        playerIndex: play.playerIndex,
        isWinningSoFar: play.isWinningSoFar,
        isLeadCard: play.isLeadCard,
      })) || [],
      tricksHistory: gs?.tricksHistory?.map((th) => ({
        trickNumber: th.trickNumber,
        winnerName: th.winnerName || 'Joueur',
        winnerIndex: th.winnerIndex,
        winningCard: th.winningCard || undefined,
        plays: th.plays || [],
      })) || [],
      createdAt: room.createdAt,
      isPublic: room.isPublic !== false,
      betIncreaseProposal: room.betIncreaseProposal ? {
        proposedBy: room.betIncreaseProposal.proposerId,
        proposedByName: room.betIncreaseProposal.proposerName,
        multiplier: room.baseBet > 0 ? (room.betIncreaseProposal.proposedBet / room.baseBet) : 1,
        proposedBet: room.betIncreaseProposal.proposedBet,
        status: 'PENDING',
      } : null,
      capacityExtensionProposal: room.capacityExtensionProposal ? {
        proposedBy: room.capacityExtensionProposal.proposerId,
        targetMaxPlayers: room.capacityExtensionProposal.newMaxPlayers,
        status: room.capacityExtensionProposal.status,
      } : null,
      integrationProposal: room.integrationProposal || null,
      showKoraHunterAlert: !!gs?.showKoraHunterAlert,
      hunterPlayerName: hunterPlayer?.name || null,
      players: (room.players || []).map((p, pIdx) => {
        const gsPlayer = gs?.players?.find((gsp) => gsp.id === p.id) || gs?.players?.[pIdx];
        return {
          id: p.id,
          name: p.name,
          isHost: p.isHost,
          isHuman: p.isHuman,
          connected: p.connected !== false,
          score: p.score,
          capital: gsPlayer?.capital ?? room.initialCapital,
          cardsLeft: p.hand ? p.hand.length : 0,
          hand: p.hand || [],
          tricksWonInRound: gsPlayer?.tricksWonInRound ?? p.tricksWonInRound ?? 0,
          isEliminated: gsPlayer?.isEliminated ?? false,
          isFoldedInRound: gsPlayer?.isFoldedInRound ?? false,
          aiStrategy: (p as any).aiStrategy || (p as any).basePersonality,
        };
      }),
    };
  });

  return {
    connectedSockets,
    activeRooms: ctx.rooms.size,
    lobbyRooms,
    inGameRooms,
    twoPlayersRooms,
    threePlayersRooms,
    fourPlayersRooms,
    liveBetProposalsActive,
    liveCapacityVotesActive,
    liveKoraHunterAlertsActive,
    roomsList,
  };
}

/**
 * Katika Master Admin: Force kick a player from a room
 */
export function adminKickPlayer(ctx: RoomAdminContext, roomCode: string, playerId: string): boolean {
  const room = ctx.rooms.get(roomCode);
  if (!room) return false;

  const playerIndex = (room.players || []).findIndex((p) => p.id === playerId);
  if (playerIndex === -1) return false;

  // Table Kora Cash : expulser = rendre le capital, sans bot à la place.
  if (room.cash?.seats[playerId]?.open && (room.status === 'PLAYING' || room.status === 'PARTIE_OVER')) {
    const state = ctx.getOrCreateActiveState(roomCode, room);
    ctx.leaveCashTable(room, roomCode, playerId, state);
    const kicked = ctx.clients.get(playerId);
    if (kicked && kicked.socket.readyState === WebSocket.OPEN) {
      ctx.sendMessage(kicked.socket, {
        type: 'ERROR',
        errorCode: 'BANNED',
        error: 'Tu as été expulsé de la table par le Katika. Ton capital est revenu dans Kora Cash.',
      });
      kicked.socket.close();
    }
    return true;
  }

  // Disconnect their client if active
  const client = ctx.clients.get(playerId);
  if (client && client.socket.readyState === WebSocket.OPEN) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'BANNED',
      error: 'Tu as été expulsé de la table par le Katika.',
    });
    client.socket.close();
  }

  // Remove player or replace with bot if game is running
  room.players.splice(playerIndex, 1);

  // If no players remain, clean up room
  if ((room.players || []).length === 0) {
    ctx.destroyRoom(roomCode, 'adminKickPlayer empty room');
    return true;
  }

  // If host was kicked, assign next human or first player as host
  if (room.hostId === playerId) {
    const nextHost = (room.players || []).find((p) => p.isHuman) || room.players[0];
    if (nextHost) {
      room.hostId = nextHost.id;
      room.hostName = nextHost.name;
      nextHost.isHost = true;
    }
  }

  ctx.broadcastRoomState(roomCode);
  ctx.evaluateAutoStart(roomCode);
  return true;
}

/**
 * Katika Master Admin: Force close a room
 */
export function adminCloseRoom(ctx: RoomAdminContext, roomCode: string): boolean {
  const room = ctx.rooms.get(roomCode);
  if (!room) return false;

  // Notify all connected players
  (room.players || []).forEach((p) => {
    const client = ctx.clients.get(p.id);
    if (client && client.socket.readyState === WebSocket.OPEN) {
      ctx.sendMessage(client.socket, {
        type: 'ERROR',
        errorCode: 'ROOM_NOT_FOUND',
        error: 'Cette table a été fermée par le Katika.',
      });
    }
  });

  ctx.destroyRoom(roomCode, 'adminCloseRoom');
  return true;
}

/**
 * Katika Master Admin: Reset active round
 */
export function adminResetRound(ctx: RoomAdminContext, roomCode: string): boolean {
  const room = ctx.rooms.get(roomCode);
  if (!room) return false;
  if (room.cash) return false; // une table Cash se ferme (capital rendu), elle ne se relance pas

  ctx.roomStates.delete(roomCode);
  room.status = 'LOBBY';
  room.gameState = null;
  const maxCapacity = Math.min(4, Math.max(2, room.maxPlayers || 4));
  (room.players || []).forEach((p, idx) => {
    p.hand = [];
    p.tricksWonInRound = 0;
    p.isReady = true;
    p.isSpectator = idx >= maxCapacity;
    p.isEliminated = false;
    p.isForfeit = false;
    p.forfeitedForManche = false;
    p.leftRoom = false;
    p.score = room.initialCapital;
    p.capital = room.initialCapital;
    p.readyForNextPartie = false;
    if (idx < maxCapacity && p.name.endsWith(' (Obs)')) {
      p.name = p.name.replace(/\s*\(Obs\)$/, '');
    }
  });

  ctx.broadcastRoomState(roomCode);
  ctx.evaluateAutoStart(roomCode);
  return true;
}

/**
 * Katika Master Admin: Send admin message to a room or specific player
 */
export function adminSendMessage(
  ctx: RoomAdminContext,
  roomCode: string,
  playerId: string | undefined,
  message: string,
  actor: string = 'Katika Master'
): boolean {
  const room = ctx.rooms.get(roomCode);
  if (!room) return false;

  if (playerId) {
    // Send private message to target player
    const targetPlayer = (room.players || []).find((p) => p.id === playerId);
    if (!targetPlayer) return false;

    const client = ctx.clients.get(playerId);
    if (client && client.socket.readyState === WebSocket.OPEN) {
      ctx.sendMessage(client.socket, {
        type: 'ADMIN_MESSAGE',
        adminMessage: {
          senderName: 'Katika',
          text: message,
          isPrivate: true,
        },
      });
    }
  } else {
    // Broadcast message to all room players
    (room.players || []).forEach((p) => {
      const client = ctx.clients.get(p.id);
      if (client && client.socket.readyState === WebSocket.OPEN) {
        ctx.sendMessage(client.socket, {
          type: 'ADMIN_MESSAGE',
          adminMessage: {
            senderName: 'Katika',
            text: message,
            isPrivate: false,
          },
        });
      }
    });
  }

  addAuditLog(ctx, {
    id: `log-${Date.now()}`,
    timestamp: Date.now(),
    type: 'KATIKA_ACTION',
    severity: 'INFO',
    actor,
    summary: `Message administratif envoyé sur la table ${roomCode}${playerId ? ` au joueur (${playerId})` : ''} : "${message}"`,
    details: { roomCode, playerId, message },
  });

  return true;
}
