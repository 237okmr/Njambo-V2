import type { WebSocket } from 'ws';
import type { MultiplayerRoom } from '../../src/types';
import type { KatikaEngineConfig } from '../engine/engineConfig';
import type { ClientMessage, ServerMessage } from '../types';
import type { CashTableSettings } from './cashTableRules';
import type { CashTableBook } from './cashTables';
import type { PartiePairOutcome } from './protectionRules';

export interface CashTableClient {
  socket: WebSocket;
  playerId: string;
  roomCode: string | null;
  reconnectToken: string;
  sessionId?: string;
  lastPing: number;
  isAuthenticated?: boolean;
  authUid?: string;
  authProvider?: string;
  isAuthenticating?: boolean;
  isProvisional?: boolean;
  messageQueue?: string[];
}

export interface CashTableRuntime {
  book: CashTableBook;
  getAccess: () => Promise<{ open: boolean; settings: CashTableSettings }>;
  hasConsent: (uid: string) => Promise<boolean>;
  /** Pause, exclusion ou limite de pertes atteinte : message de refus, sinon null. */
  checkEntry: (uid: string) => Promise<string | null>;
  recordPartieOutcomes: (outcomes: PartiePairOutcome[]) => Promise<void>;
}

export interface CashSanctionSummary {
  status: 'ACTIVE' | 'WARNED' | 'BANNED';
  sanctionType?: 'WARNING' | 'RESTRICT_CREATE_ROOM' | 'RESTRICT_JOIN_PRIVATE' | 'TEMP_BAN' | 'PERM_BAN';
  banExpiresAt?: number | null;
  bannedReason?: string;
}

export interface CashTableContext {
  rooms: Map<string, MultiplayerRoom>;
  failedJoinAttempts: Map<string, { count: number; resetAt: number }>;
  pendingCashEntries: Set<string>;
  protocolVersion: number;
  serverVersion: string;
  getEngineConfig: () => KatikaEngineConfig;
  getCashRuntime: () => CashTableRuntime;
  sendMessage: (socket: WebSocket, message: ServerMessage) => void;
  isVerifiedGooglePlayer: (client: CashTableClient) => boolean;
  getActivePlayerSanction: (playerId: string) => CashSanctionSummary | null;
  getActiveGameForPlayer: (playerId: string) => { roomCode: string; room: MultiplayerRoom } | null;
  removePlayerFromOtherRooms: (playerId: string, targetRoomCode?: string) => void;
  setRoomPlayerToken: (roomCode: string, playerId: string, token: string) => void;
  broadcastRoomState: (roomCode: string) => void;
  evaluateAutoStart: (roomCode: string) => void;
  maskOpponentCards: (room: MultiplayerRoom, viewerId: string) => MultiplayerRoom;
  forfeitCashPlayer: (room: MultiplayerRoom, uid: string, onChange: (updatedRoom: MultiplayerRoom) => void, state: unknown) => void;
  advanceCashPartie: (room: MultiplayerRoom, onChange: (updatedRoom: MultiplayerRoom) => void, state: unknown) => void;
}
