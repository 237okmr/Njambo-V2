import { randomBytes } from 'crypto';
import { WebSocket } from 'ws';
import type { EmoteMessage, MultiplayerRoom, PartieResult, RoomPlayer } from '../../src/types';
import { PARAM_BY_KEY, clampParamValue } from '../engine/engineParams';
import type { ClientMessage } from '../types';
import { CashTablePreview, buildCashTablePreview } from './cashInvitePreview';
import type { CashTableClient, CashTableContext } from './cashTableContext';
import { CashTableSettings, buyInRangeFor, isValidCapacity, validateBuyIn, validateRebuy } from './cashTableRules';
import { CashLedgerError } from './cashTypes';
import { pairOutcomesFromResult } from './protectionRules';

function findOpenCashSeatRoom(ctx: CashTableContext, uid: string): MultiplayerRoom | null {
  for (const room of ctx.rooms.values()) {
    if (room.cash?.seats[uid]?.open) return room;
  }
  return null;
}

/** Code de la table où ce joueur a encore un siège Cash ouvert. */
export function getCashSeatRoomCode(ctx: CashTableContext, uid: string): string | null {
  return findOpenCashSeatRoom(ctx, uid)?.id ?? null;
}

/**
 * Aperçu en lecture seule d'une table Kora Cash, pour la page d'invitation. Il ne change rien : l'entrée reste
 * décidée par handleCashTableOpen. Mêmes essais limités que l'entrée par code, contre le devinage des codes.
 */
export function previewCashTable(
  ctx: CashTableContext,
  uid: string,
  rawCode: unknown
): { limited: boolean; preview: CashTablePreview } {
  const key = `cash-preview:${uid}`;
  const now = Date.now();
  const attemptInfo = ctx.failedJoinAttempts.get(key);
  if (attemptInfo && attemptInfo.resetAt > now && attemptInfo.count >= 6) {
    return { limited: true, preview: { state: 'UNAVAILABLE' } };
  }

  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const room = /^[A-Z0-9]{4,6}$/.test(code) ? ctx.rooms.get(code) : undefined;
  const preview = buildCashTablePreview(room, uid);

  if (preview.state === 'UNAVAILABLE') {
    const prev = ctx.failedJoinAttempts.get(key);
    if (prev && prev.resetAt > now) {
      prev.count += 1;
    } else {
      ctx.failedJoinAttempts.set(key, { count: 1, resetAt: now + Number(ctx.getEngineConfig().joinCodeAttemptWindowSeconds ?? 20) * 1000 });
    }
  } else {
    ctx.failedJoinAttempts.delete(key);
  }
  return { limited: false, preview };
}

export function isCashTableLive(ctx: CashTableContext, tableId: string): boolean {
  for (const room of ctx.rooms.values()) {
    if (room.cash?.tableId === tableId) return true;
  }
  return false;
}

/** Tables Cash en cours, pour le suivi Katika. */
export function listCashTables(ctx: CashTableContext) {
  const tables: {
    roomCode: string;
    tableId: string;
    status: string;
    bet: number;
    isPublic: boolean;
    rakePercent: number;
    players: { name: string; capital: number; connected: boolean }[];
  }[] = [];
  for (const room of ctx.rooms.values()) {
    if (!room.cash || room.cash.closed) continue;
    const seats = room.cash.seats;
    tables.push({
      roomCode: room.id,
      tableId: room.cash.tableId,
      status: room.status,
      bet: room.baseBet,
      isPublic: room.isPublic !== false,
      rakePercent: room.cash.rakePercent,
      players: (room.players || [])
        .filter((p) => seats[p.id]?.open)
        .map((p) => ({ name: p.name, capital: p.capital, connected: p.connected !== false })),
    });
  }
  return tables;
}

function sendCashError(ctx: CashTableContext, client: CashTableClient, error: string, activeGameRoomCode?: string): void {
  ctx.sendMessage(client.socket, {
    type: 'ERROR',
    errorCode: activeGameRoomCode ? 'ACTIVE_GAME_IN_PROGRESS' : 'JOIN_REFUSED',
    error,
    ...(activeGameRoomCode ? { activeGameRoomCode } : {}),
  });
}

export async function handleCashTableOpen(ctx: CashTableContext, client: CashTableClient, msg: ClientMessage): Promise<void> {
  if (!ctx.isVerifiedGooglePlayer(client)) {
    sendCashError(ctx, client, 'Un compte Google est requis pour jouer à une table Kora Cash.');
    return;
  }
  const uid = client.playerId;
  if (ctx.pendingCashEntries.has(uid)) {
    sendCashError(ctx, client, 'Ta demande précédente est encore en cours.');
    return;
  }
  ctx.pendingCashEntries.add(uid);
  try {
    await openCashSeat(ctx, client, uid, msg);
  } catch (err) {
    console.error('[KoraCash] Entrée à une table impossible.', err instanceof Error ? err.message : String(err));
    sendCashError(ctx, client, err instanceof CashLedgerError ? err.message : 'Entrée à la table impossible pour le moment.');
  } finally {
    ctx.pendingCashEntries.delete(uid);
  }
}

async function openCashSeat(ctx: CashTableContext, client: CashTableClient, uid: string, msg: ClientMessage): Promise<void> {
  const request = msg.cashTable;
  if (!request) return;
  const runtime = ctx.getCashRuntime();
  const engineConfig = ctx.getEngineConfig();

  const { open, settings } = await runtime.getAccess();
  if (!open) {
    sendCashError(ctx, client, 'Les tables Kora Cash sont fermées pour le moment.');
    return;
  }
  if (engineConfig.isMaintenanceMode) {
    sendCashError(ctx, client, 'Accès restreint : ' + engineConfig.maintenanceNotice);
    return;
  }
  const sanction = ctx.getActivePlayerSanction(uid);
  if (sanction && (sanction.status === 'BANNED' || sanction.sanctionType === 'TEMP_BAN' || sanction.sanctionType === 'PERM_BAN')) {
    sendCashError(ctx, client, `Accès refusé par le Fair-Play : ${sanction.bannedReason || 'sanction active'}.`);
    return;
  }
  if (!(await runtime.hasConsent(uid))) {
    sendCashError(ctx, client, 'Confirme d’abord que tu as 18 ans et que tu joues de l’argent réel.');
    return;
  }
  const entryRefusal = await runtime.checkEntry(uid);
  if (entryRefusal) {
    sendCashError(ctx, client, entryRefusal);
    return;
  }

  const playerName = msg.playerName?.trim() || 'Joueur';
  if (playerName.toLowerCase() === 'katika') {
    sendCashError(ctx, client, "Le pseudonyme 'Katika' est réservé à l'administration.");
    return;
  }

  const seatedRoom = findOpenCashSeatRoom(ctx, uid);
  if (seatedRoom) {
    sendCashError(ctx, client, `Tu as déjà une table Kora Cash en cours (${seatedRoom.id}). Retournes-y ou quitte-la d'abord.`, seatedRoom.id);
    return;
  }
  if (!msg.confirmLeaveCurrent) {
    const activeGame = ctx.getActiveGameForPlayer(uid);
    if (activeGame) {
      sendCashError(ctx, client, `Tu as une partie en cours (salon ${activeGame.roomCode}). Retournes-y ou quitte-la explicitement.`, activeGame.roomCode);
      return;
    }
  }

  // Quelle table : un code précis, un salon public du niveau, ou une table à ouvrir.
  let target: MultiplayerRoom | null = null;
  let bet: number;
  let capacity = 2;
  const isPublic = request.isPublic !== false;
  if (request.roomCode) {
    target = ctx.rooms.get(String(request.roomCode).toUpperCase()) ?? null;
    if (!target || !target.cash || target.cash.closed || target.status !== 'LOBBY') {
      sendCashError(ctx, client, 'Cette table Kora Cash n’existe pas ou a déjà commencé.');
      return;
    }
    if (target.bannedPlayerIds?.includes(uid)) {
      sendCashError(ctx, client, 'Tu as été expulsé de cette table.');
      return;
    }
    if ((target.players || []).length >= target.maxPlayers) {
      sendCashError(ctx, client, 'Cette table est déjà complète.');
      return;
    }
    bet = target.baseBet;
  } else {
    if (!settings.betLevels.includes(request.betLevel as number)) {
      sendCashError(ctx, client, 'Ce niveau de mise n’est pas proposé.');
      return;
    }
    if (!isValidCapacity(request.capacity)) {
      sendCashError(ctx, client, 'Une table se joue à 2, 3 ou 4 joueurs.');
      return;
    }
    bet = request.betLevel as number;
    capacity = request.capacity as number;
    if (isPublic) {
      target = findPublicCashTable(ctx, bet, capacity);
    }
    if (!target && engineConfig.allowNewRooms === false) {
      sendCashError(ctx, client, "L'ouverture de nouvelles tables est temporairement suspendue par le Katika.");
      return;
    }
  }

  const range = target
    ? { min: target.cash!.minBuyIn, max: target.baseBet * target.cash!.maxBuyInMultiple }
    : buyInRangeFor(bet, settings);
  const buyInError = validateBuyIn(request.buyIn, range);
  if (buyInError) {
    sendCashError(ctx, client, buyInError);
    return;
  }
  const buyIn = Number(request.buyIn);
  const tableId = target ? target.cash!.tableId : randomBytes(8).toString('hex');
  const targetCode = target ? target.id : generateFreeRoomCode(ctx);

  await runtime.book.buyIn({ tableId, uid, amount: buyIn, betLevel: bet, roomCode: targetCode });

  // L'argent est en table. Si la connexion ou la place ont disparu pendant l'écriture, il repart aussitôt.
  const refund = async (message: string) => {
    await runtime.book.cashOut({ tableId, uid, target: buyIn });
    if (client.socket.readyState === WebSocket.OPEN) sendCashError(ctx, client, message);
  };
  if (client.socket.readyState !== WebSocket.OPEN) {
    await refund('Connexion perdue : ton entrée t’a été rendue.');
    return;
  }

  let room: MultiplayerRoom;
  if (target) {
    const current = ctx.rooms.get(targetCode);
    if (!current || current.cash?.tableId !== tableId || current.status !== 'LOBBY' || (current.players || []).length >= current.maxPlayers) {
      await refund('La table vient de se remplir : ton entrée t’a été rendue. Réessaie.');
      return;
    }
    ctx.removePlayerFromOtherRooms(uid, targetCode);
    room = current;
    room.players.push(buildCashPlayer(client, msg, playerName, buyIn, false));
  } else {
    ctx.removePlayerFromOtherRooms(uid);
    const code = ctx.rooms.has(targetCode) ? generateFreeRoomCode(ctx) : targetCode;
    room = buildCashRoom(ctx, client, msg, playerName, { code, tableId, bet, capacity, isPublic, buyIn, settings });
    ctx.rooms.set(code, room);
  }
  room.cash!.seats[uid] = { settled: buyIn, buyInTotal: buyIn, open: true };

  ctx.setRoomPlayerToken(room.id, uid, client.reconnectToken);
  client.roomCode = room.id;
  room.updatedAt = Date.now();

  ctx.sendMessage(client.socket, {
    type: 'ROOM_JOINED',
    room: ctx.maskOpponentCards(room, uid),
    reconnectToken: client.reconnectToken,
    protocolVersion: ctx.protocolVersion,
    serverVersion: ctx.serverVersion,
    isProtocolCompatible: true,
    updateRecommended: false,
  });
  ctx.broadcastRoomState(room.id);
  ctx.evaluateAutoStart(room.id);
}

function findPublicCashTable(ctx: CashTableContext, bet: number, capacity: number): MultiplayerRoom | null {
  for (const room of ctx.rooms.values()) {
    if (
      room.cash &&
      !room.cash.closed &&
      room.isPublic !== false &&
      room.status === 'LOBBY' &&
      room.baseBet === bet &&
      room.maxPlayers === capacity &&
      (room.players || []).length < room.maxPlayers
    ) {
      return room;
    }
  }
  return null;
}

function generateFreeRoomCode(ctx: CashTableContext): string {
  let code = '';
  do {
    code = Math.random().toString(36).substring(2, 6).toUpperCase();
  } while (code.length < 4 || ctx.rooms.has(code));
  return code;
}

function buildCashPlayer(client: CashTableClient, msg: ClientMessage, name: string, buyIn: number, isHost: boolean): RoomPlayer {
  return {
    id: client.playerId,
    name,
    isHost,
    isHuman: true,
    avatarSeed: msg.avatarSeed || 'avatar_cash',
    score: buyIn,
    capital: buyIn,
    isEliminated: false,
    isSpectator: false,
    isPendingIntegration: false,
    hand: [],
    tricksWonInRound: 0,
    isReady: true,
    connected: true,
    lastSeen: Date.now(),
  };
}

function buildCashRoom(
  ctx: CashTableContext,
  client: CashTableClient,
  msg: ClientMessage,
  playerName: string,
  p: { code: string; tableId: string; bet: number; capacity: number; isPublic: boolean; buyIn: number; settings: CashTableSettings }
): MultiplayerRoom {
  const engineConfig = ctx.getEngineConfig();
  const range = buyInRangeFor(p.bet, p.settings);
  const now = Date.now();
  return {
    id: p.code,
    hostId: client.playerId,
    originalHostId: client.playerId,
    hostName: playerName,
    isPublic: p.isPublic,
    requireGoogleAuth: true,
    status: 'LOBBY',
    fillWithBots: false,
    maxPlayers: p.capacity,
    baseBet: p.bet,
    initialBaseBet: p.bet,
    initialCapital: range.min,
    enableDoubleKora: true,
    enableUnder21: true,
    turnTimerSeconds: clampParamValue(PARAM_BY_KEY.turnTimerSeconds, engineConfig.turnTimerSeconds) as number,
    afkAction: 'auto_play',
    disconnectGraceSeconds: Number(engineConfig.playerGraceSeconds),
    players: [buildCashPlayer(client, msg, playerName, p.buyIn, true)],
    gameState: null,
    mancheNumber: 1,
    protocolVersion: ctx.protocolVersion,
    serverVersion: ctx.serverVersion,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    cash: {
      tableId: p.tableId,
      environment: 'DEMO',
      rakePercent: p.settings.rakePercent,
      minBuyIn: range.min,
      maxBuyInMultiple: p.settings.maxBuyInMultiple,
      betLevel: p.bet,
      seats: {},
    },
  };
}

/** Rend son capital à un joueur et ferme son siège. L'écriture part en file : un résultat déjà en attente passe avant. */
export function closeCashSeat(
  ctx: CashTableContext,
  room: MultiplayerRoom,
  uid: string,
  target: number,
  options?: { keepCapitalShown?: boolean; closedBy?: string }
): void {
  const seat = room.cash?.seats[uid];
  if (!room.cash || !seat?.open) return;
  seat.open = false;
  seat.settled = target;
  void ctx
    .getCashRuntime()
    .book.cashOut({ tableId: room.cash.tableId, uid, target: () => target + (seat.lateRebuy ?? 0), closedBy: options?.closedBy })
    .catch((err) => console.error('[KoraCash] Sortie de table impossible.', err instanceof Error ? err.message : String(err)));
  if (options?.keepCapitalShown) return;
  const rp = (room.players || []).find((p) => p.id === uid);
  const gp = room.gameState?.players?.find((p) => p.id === uid);
  [rp, gp].forEach((p) => {
    if (!p) return;
    p.capital = 0;
    p.score = 0;
    p.isEliminated = true;
  });
}

/** Inscrit au registre le capital de chacun après une partie. Rejouer le même résultat n'écrit rien de plus. */
export function settleCashPartie(ctx: CashTableContext, result: PartieResult, room: MultiplayerRoom): void {
  if (!room.cash) return;
  const { tableId, seats } = room.cash;
  const book = ctx.getCashRuntime().book;
  const tag = `m${result.mancheNumber}p${result.partieCount}`;
  Object.entries(seats).forEach(([uid, seat]) => {
    if (!seat.open) return;
    const gp = room.gameState?.players?.find((p) => p.id === uid);
    const rp = (room.players || []).find((p) => p.id === uid);
    const capital = gp?.capital ?? rp?.capital;
    if (typeof capital !== 'number') return;
    seat.settled = capital;
    void book.settle({ tableId, uid, target: capital, tag });
  });
  room.cash.lastRake = result.rake ?? 0;
  void book.recordPartie({ tableId, resultId: `${tableId}_${tag}`, rake: result.rake ?? 0, bet: result.baseBet });
  // Signalement de collusion seulement : ni le jeu ni l'argent n'attendent ce calcul.
  const forfeitedIds = (room.gameState?.players || []).filter((p) => p.isForfeit).map((p) => p.id);
  void ctx.getCashRuntime().recordPartieOutcomes(pairOutcomesFromResult(result, forfeitedIds));
}

/** Juste avant la partie suivante : qui ne peut plus miser récupère ce qu'il lui reste et quitte la table. */
export function releaseBrokeCashSeats(ctx: CashTableContext, room: MultiplayerRoom): void {
  if (!room.cash) return;
  Object.entries(room.cash.seats).forEach(([uid, seat]) => {
    if (!seat.open) return;
    const rp = (room.players || []).find((p) => p.id === uid);
    if (!rp || (!rp.isEliminated && rp.capital >= room.baseBet)) return;
    const amount = rp.capital;
    closeCashSeat(ctx, room, uid, amount);
    rp.leftRoom = true;
    pushTableEmote(room, `${rp.name} quitte la table avec ${amount} FCFA.`, '💰');
  });
}

export function pushTableEmote(room: MultiplayerRoom, text: string, emoji: string): void {
  const emote: EmoteMessage = {
    id: 'em_' + Math.random().toString(36).substring(2, 9),
    playerId: 'system',
    playerName: 'Table',
    text,
    emoji,
    timestamp: Date.now(),
    isBot: true,
  };
  room.activeEmotes = [...(room.activeEmotes || []), emote].slice(-5);
}

/**
 * Filet de sécurité, passé à chaque diffusion : un siège ouvert sans joueur à la table est remboursé, quel que soit le
 * chemin qui l'a retiré ; une table arrivée en fin de manche se termine et rend tout le capital.
 */
export function reconcileCashTable(ctx: CashTableContext, room: MultiplayerRoom): void {
  if (!room.cash) return;
  Object.entries(room.cash.seats).forEach(([uid, seat]) => {
    if (seat.open && !(room.players || []).some((p) => p.id === uid)) {
      closeCashSeat(ctx, room, uid, seat.settled);
    }
  });
  if (room.status !== 'MANCHE_OVER' || room.cash.closed) return;
  room.cash.closed = true;
  room.roundEndAutoAdvanceAt = null;
  // Un pot encore en jeu : la partie n'a pas de résultat, chacun repart avec ce que le registre connaît déjà.
  const partieVoided = (room.gameState?.pot ?? 0) > 0;
  Object.entries(room.cash.seats).forEach(([uid, seat]) => {
    if (!seat.open) return;
    const gp = room.gameState?.players?.find((p) => p.id === uid);
    const rp = (room.players || []).find((p) => p.id === uid);
    const target = partieVoided ? seat.settled : (gp?.capital ?? rp?.capital ?? seat.settled);
    closeCashSeat(ctx, room, uid, target, { keepCapitalShown: true });
  });
  pushTableEmote(room, 'Table terminée : le capital de chacun est revenu dans Kora Cash.', '💰');
}

/** Sortie volontaire pendant une partie (forfait avec la pénalité habituelle) ou entre deux parties (tout le capital). */
export function leaveCashTable(
  ctx: CashTableContext,
  room: MultiplayerRoom,
  roomCode: string,
  uid: string,
  state: unknown
): void {
  const onChange = (updatedRoom: MultiplayerRoom) => {
    ctx.broadcastRoomState(updatedRoom.id);
    ctx.evaluateAutoStart(updatedRoom.id);
  };
  if (!room.cash?.seats[uid]?.open) {
    ctx.broadcastRoomState(roomCode);
    return;
  }
  if (room.status === 'PLAYING') {
    const before = (room.players || []).find((p) => p.id === uid);
    if (before && !before.isForfeit && !before.isEliminated) {
      ctx.forfeitCashPlayer(room, uid, onChange, state);
    }
  }
  const rp = (room.players || []).find((p) => p.id === uid);
  const gp = room.gameState?.players?.find((p) => p.id === uid);
  const seat = room.cash.seats[uid];
  if (seat?.open) {
    const amount = gp?.capital ?? rp?.capital ?? seat.settled;
    closeCashSeat(ctx, room, uid, amount);
    if (rp) {
      pushTableEmote(room, `${rp.name} quitte la table avec ${amount} FCFA.`, '💰');
    }
  }
  if (rp) {
    rp.leftRoom = true;
    rp.connected = false;
    rp.hand = [];
  }
  if (gp) {
    gp.leftRoom = true;
    gp.connected = false;
  }
  if (room.hostId === uid) {
    const nextHost = (room.players || []).find((p) => p.isHuman && p.connected && !p.isEliminated && !p.isForfeit && p.id !== uid);
    if (nextHost) {
      room.hostId = nextHost.id;
      room.hostName = nextHost.name;
      nextHost.isHost = true;
    }
  }
  room.updatedAt = Date.now();

  // Entre deux parties, s'il ne reste qu'un joueur, inutile de faire attendre la fin du compte à rebours.
  const stillSeated = Object.entries(room.cash.seats).filter(([id, s]) => {
    const p = (room.players || []).find((x) => x.id === id);
    return s.open && p && !p.isEliminated && p.capital >= room.baseBet;
  });
  if (room.status === 'PARTIE_OVER' && stillSeated.length <= 1) {
    ctx.advanceCashPartie(room, onChange, state);
    return;
  }
  ctx.broadcastRoomState(roomCode);
}

export async function handleCashTableRebuy(ctx: CashTableContext, client: CashTableClient, msg: ClientMessage): Promise<void> {
  const uid = client.playerId;
  const room = client.roomCode ? ctx.rooms.get(client.roomCode) : undefined;
  if (!room?.cash || !ctx.isVerifiedGooglePlayer(client)) return;
  if (ctx.pendingCashEntries.has(uid)) {
    sendCashError(ctx, client, 'Ta demande précédente est encore en cours.');
    return;
  }
  ctx.pendingCashEntries.add(uid);
  try {
    const runtime = ctx.getCashRuntime();
    const { open } = await runtime.getAccess();
    if (!open) {
      sendCashError(ctx, client, 'Les tables Kora Cash sont fermées : la recave n’est plus possible.');
      return;
    }
    const entryRefusal = await runtime.checkEntry(uid);
    if (entryRefusal) {
      sendCashError(ctx, client, entryRefusal);
      return;
    }
    const seat = room.cash.seats[uid];
    const rp = (room.players || []).find((p) => p.id === uid);
    if (!seat?.open || !rp || room.status !== 'PARTIE_OVER' || room.cash.closed) {
      sendCashError(ctx, client, 'La recave se fait entre deux parties.');
      return;
    }
    const amount = msg.cashAmount as number;
    const error = validateRebuy({ amount, capital: rp.capital, bet: room.baseBet, maxBuyInMultiple: room.cash.maxBuyInMultiple });
    if (error) {
      sendCashError(ctx, client, error);
      return;
    }
    await runtime.book.buyIn({
      tableId: room.cash.tableId,
      uid,
      amount,
      betLevel: room.cash.betLevel,
      roomCode: room.id,
      onApplied: () => {
        seat.buyInTotal += amount;
        if (!seat.open) {
          seat.lateRebuy = (seat.lateRebuy ?? 0) + amount;
          return;
        }
        seat.settled += amount;
        const player = (room.players || []).find((p) => p.id === uid);
        const gp = room.gameState?.players?.find((p) => p.id === uid);
        [player, gp].forEach((p) => {
          if (!p) return;
          p.capital += amount;
          p.score = p.capital;
          if (p.capital >= room.baseBet) p.isEliminated = false;
        });
        if (player) pushTableEmote(room, `${player.name} recave de ${amount} FCFA.`, '💰');
      },
    });
    room.updatedAt = Date.now();
    if (ctx.rooms.has(room.id)) ctx.broadcastRoomState(room.id);
  } catch (err) {
    console.error('[KoraCash] Recave impossible.', err instanceof Error ? err.message : String(err));
    sendCashError(ctx, client, err instanceof CashLedgerError ? err.message : 'Recave impossible pour le moment.');
  } finally {
    ctx.pendingCashEntries.delete(uid);
  }
}
