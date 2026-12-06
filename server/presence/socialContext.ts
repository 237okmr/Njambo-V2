import type { WebSocket } from 'ws';
import type { GameInvitation, MultiplayerRoom, UserPresence } from '../../src/types';
import type { KatikaEngineConfig } from '../engine/engineConfig';
import type { ClientMessage, ServerMessage } from '../types';
import type { Appointment } from './appointmentsRules';
import type { AppointmentsRuntime } from './appointmentsStore';
import type { PresenceSettings } from './onlinePlayersRules';
import type { SearchCall } from './searchCallsRules';

export interface SocialClient {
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

export interface SocialCashRuntime {
  getAccess: () => Promise<{ open: boolean }>;
  hasConsent: (uid: string) => Promise<boolean>;
  checkEntry: (uid: string) => Promise<string | null>;
}

export interface PlayerSanctionSummary {
  status: 'ACTIVE' | 'WARNED' | 'BANNED';
  sanctionType?: 'WARNING' | 'RESTRICT_CREATE_ROOM' | 'RESTRICT_JOIN_PRIVATE' | 'TEMP_BAN' | 'PERM_BAN';
  banExpiresAt?: number | null;
  bannedReason?: string;
}

export interface SocialContext {
  clients: Map<string, SocialClient>;
  rooms: Map<string, MultiplayerRoom>;
  userPresences: Map<string, UserPresence>;
  presenceSettingsCache: Map<string, PresenceSettings>;
  cashSearchAccessCache: Map<string, { allowed: boolean; fetchedAt: number }>;
  searchCalls: Map<string, SearchCall>;
  lastSearchNotifiedAt: Map<string, number>;
  appointments: Map<string, Appointment>;
  pendingInvitations: Map<string, GameInvitation>;
  lastDirectInviteTimestamps: Map<string, number>;
  directInviteSendLog: Map<string, number[]>;
  getEngineConfig: () => KatikaEngineConfig;
  getAppointmentsLoaded: () => boolean;
  setAppointmentsLoaded: (loaded: boolean) => void;
  getAppointmentsLoading: () => Promise<void> | null;
  setAppointmentsLoading: (loading: Promise<void> | null) => void;
  getAppointmentsRuntime: () => AppointmentsRuntime;
  sendMessage: (socket: WebSocket, message: ServerMessage) => void;
  isVerifiedGooglePlayer: (client: SocialClient) => boolean;
  getActivePlayerSanction: (playerId: string) => PlayerSanctionSummary | null;
  getConfirmedFriendIds: (uid: string) => Promise<Set<string>>;
  getBlockedIds: (uid: string) => Promise<Set<string>>;
  loadPresenceSettings: (uid: string) => Promise<PresenceSettings | undefined>;
  mayViewCashLevels: (uid: string) => Promise<boolean>;
  getCashRuntime: () => SocialCashRuntime;
  handleJoinRoom: (client: SocialClient, msg: ClientMessage) => void;
}
