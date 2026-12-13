import { MultiplayerRoom, EmoteMessage, PublicRoomSummary, GameInvitation, UserPresence, PartieResult, OpenCashLevel, OpenTableEntry } from '../types';
import { ClientMessage, ServerMessage } from '../../server/types';
import { auth } from '../lib/firebase';
import { onAuthStateChanged } from 'firebase/auth';
import { APP_VERSION } from '../version';
import { playerProfileService } from './playerProfileService';
import { getPersistentItem, setPersistentItem } from '../utils/storageUtils';
import { getPlayerId, setLocalPlayerId, setInRoomStatus, onIdentityChange } from './identity';
import { reportAuthStep } from '../utils/authSignal';
import { noteServerConfigVersion, getPublicParamNumber } from './publicConfig';
import { computeReconnectDelayMs } from './reconnectBackoff';

export type ConnectionStateListener = (connected: boolean) => void;
export type RoomUpdateListener = (room: MultiplayerRoom | null) => void;
export type ErrorListener = (error: string, errorCode?: string, activeGameRoomCode?: string) => void;
export type EmoteListener = (emote: EmoteMessage) => void;
export type LobbyAlertListener = (message: string) => void;
export type AdminMessageListener = (data: { senderName: string; text: string; isPrivate: boolean }) => void;
export type PublicRoomsListener = (rooms: PublicRoomSummary[]) => void;
export type DirectInviteListener = (invitation: GameInvitation) => void;
export type InviteFeedbackListener = (data: { inviteId: string; agree: boolean; responderName: string; roomCode: string }) => void;
export type FriendsPresenceListener = (presences: UserPresence[]) => void;
export interface OnlinePlayer {
  userId: string;
  displayName: string;
  avatarId: string;
  status: 'AVAILABLE' | 'IN_SOLO' | 'IN_LOBBY' | 'IN_GAME';
}
export interface PresenceSettings {
  hidden: boolean;
  friendsOnlyInvites: boolean;
  /** Accepte d'être prévenu quand un joueur inconnu cherche une partie. */
  searchAlerts: boolean;
}
export type SearchMode = 'FREE' | 'CASH';
export interface SearchCallEntry {
  userId: string;
  displayName: string;
  avatarId: string;
  mode: SearchMode;
  expiresAt: number;
  isFriend: boolean;
  /** Il est assis à une table gratuite libre : « partant » mène directement à sa table. */
  canJoin: boolean;
}
export interface MySearchCall {
  mode: SearchMode;
  expiresAt: number;
  partants: Array<{ userId: string; displayName: string; avatarId: string }>;
}
export interface SearchCallsSnapshot {
  calls: SearchCallEntry[];
  mine: MySearchCall | null;
}
export interface AppointmentParticipantView {
  userId: string;
  displayName: string;
  avatarId: string;
}
export interface AppointmentEntry {
  id: string;
  organizerId: string;
  organizerName: string;
  organizerAvatar: string;
  mode: SearchMode;
  startsAt: number;
  isMine: boolean;
  myAnswer: 'YES' | 'NO' | null;
  yes: AppointmentParticipantView[];
  full: boolean;
}
export type AppointmentsListener = (appointments: AppointmentEntry[]) => void;
export type SearchCallsListener = (snapshot: SearchCallsSnapshot) => void;
export type OnlinePlayersListener = (players: OnlinePlayer[]) => void;
export type PresenceSettingsListener = (settings: PresenceSettings) => void;
export type OpenTablesUpdate = { mode: 'FREE'; tables: OpenTableEntry[] } | { mode: 'CASH'; levels: OpenCashLevel[] };
export type OpenTablesListener = (update: OpenTablesUpdate) => void;
export type OpenTableTargetListener = (roomCode: string) => void;
export type QuickMatchResultListener = (roomCode: string) => void;
export type PartieResultsListener = (results: PartieResult[]) => void;
export type VersionStatusListener = (data: {
  isProtocolCompatible: boolean;
  updateRecommended: boolean;
  serverVersion?: string;
  protocolVersion?: number;
  incompatibilityReason?: string;
}) => void;
export type OfflineQueueListener = (flushedCount: number) => void;

function getDeviceSessionId(): string {
  try {
    let sId = sessionStorage.getItem('njambo_device_session_id');
    if (!sId) {
      sId = 'sess_' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
      sessionStorage.setItem('njambo_device_session_id', sId);
    }
    return sId;
  } catch {
    return 'sess_' + Math.random().toString(36).substring(2, 10);
  }
}

class WebSocketService {
  private socket: WebSocket | null = null;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private resumeDebounceTimer: NodeJS.Timeout | null = null;
  private lastServerMessageAt = 0;
  private consecutiveReconnectFailures = 0;
  private unstableConnectionListeners: Set<() => void> = new Set();
  private pingInterval: NodeJS.Timeout | null = null;
  private connectionStateListeners: Set<ConnectionStateListener> = new Set();
  private roomUpdateListeners: Set<RoomUpdateListener> = new Set();
  private errorListeners: Set<ErrorListener> = new Set();
  private emoteListeners: Set<EmoteListener> = new Set();
  private lobbyAlertListeners: Set<LobbyAlertListener> = new Set();
  private adminMessageListeners: Set<AdminMessageListener> = new Set();
  private serverNotificationListeners: Set<(text: string) => void> = new Set();
  private publicRoomsListeners: Set<PublicRoomsListener> = new Set();
  private directInviteListeners: Set<DirectInviteListener> = new Set();
  private inviteFeedbackListeners: Set<InviteFeedbackListener> = new Set();
  private friendsPresenceListeners: Set<FriendsPresenceListener> = new Set();
  private onlinePlayersListeners: Set<OnlinePlayersListener> = new Set();
  private presenceSettingsListeners: Set<PresenceSettingsListener> = new Set();
  private searchCallsListeners: Set<SearchCallsListener> = new Set();
  private lastSearchCalls: SearchCallsSnapshot = { calls: [], mine: null };
  private appointmentsListeners: Set<AppointmentsListener> = new Set();
  private lastAppointments: AppointmentEntry[] = [];
  private openTablesListeners: Set<OpenTablesListener> = new Set();
  private openTableTargetListeners: Set<OpenTableTargetListener> = new Set();
  private quickMatchResultListeners: Set<QuickMatchResultListener> = new Set();
  private versionStatusListeners: Set<VersionStatusListener> = new Set();
  private cashWalletListeners: Set<() => void> = new Set();
  private offlineQueueListeners: Set<OfflineQueueListener> = new Set();
  private partieResultsListeners: Set<PartieResultsListener> = new Set();
  private currentRoom: MultiplayerRoom | null = null;
  private lastAcceptedState: { roomId: string; epoch: number; rev: number } | null = null;
  private isConnecting: boolean = false;
  private activeRoomCode: string | null = null;
  private sessionRoomPlayerId: string | null = null;
  private userExplicitlyLeft: boolean = false;
  private currentPresenceStatus: 'ONLINE_IDLE' | 'IN_SOLO' | 'IN_LOBBY' | 'IN_GAME' | 'OFFLINE' = 'ONLINE_IDLE';
  private connectPromise: Promise<void> | null = null;
  private pendingMessages: string[] = [];
  private pendingInRoomMessages: string[] = [];
  private serverTimeOffset: number = 0;
  private lastPingSentAt: number = 0;
  private lastPingLatencyMs: number | null = null;
  private lastServerError: { code: string; message: string; timestamp: number } | null = null;
  private lastConnectAttemptAt: number = 0;
  private authSentOnThisSocket: boolean = false;
  private authConfirmedOnThisSocket: boolean = false;
  private pendingAuthMessages: string[] = [];
  // Nombre de tentatives de vérification Google déjà effectuées sur cette connexion (authRetryMaxAttempts
  // dans le registre, 3 par défaut). Remis à zéro à chaque connexion réussie.
  private authRetryCount: number = 0;
  // Instant où l'application est passée en arrière-plan (null = au premier plan ou durée déjà consommée).
  private hiddenSinceAt: number | null = null;
  // Si vrai, la prochaine table reçue du serveur est oubliée quand sa manche est déjà terminée (retour d'absence).
  private forgetRoomIfFinishedOnJoin: boolean = false;
  // Table oubliée après une manche terminée : ses mises à jour tardives sont ignorées jusqu'à ce que le joueur en rejoigne une.
  private forgottenRoomCode: string | null = null;
  private authRetryTimer: ReturnType<typeof setTimeout> | null = null;
  // Prévient l'écran quand toutes les tentatives de vérification Google ont échoué, pour afficher un
  // message clair ("compte Google non confirmé, vous continuez en invité") plutôt que de laisser deviner.
  private googleAuthExhaustedListeners: Set<() => void> = new Set();
  // Une nouvelle tentative après un jeton Google refusé (expiré, invalide) doit forcer un jeton tout
  // neuf : redemander sans forcer risquerait de récupérer exactement le même jeton périmé en cache, et
  // d'échouer indéfiniment de la même façon, sans jamais se réparer.
  private forceTokenRefreshOnNextConnect: boolean = false;
  private lastConnectedPlayerId: string | null = null;
  private isSessionTakenOver: boolean = false;
  private pendingJoinCancelled: boolean = false;
  private sessionRestoredListeners: Set<() => void> = new Set();
  private wasDisconnected: boolean = false;
  // Table reprise par un autre onglet (fermeture 4001) : conservée pour proposer « Reprendre ici ».
  private supersededRoomCode: string | null = null;
  private supersededListeners: Set<(roomCode: string) => void> = new Set();
  private sessionChannel: BroadcastChannel | null = null;
  private roomSyncedOnThisSocket: boolean = false;

  public onSessionRestored(listener: () => void): () => void {
    this.sessionRestoredListeners.add(listener);
    return () => {
      this.sessionRestoredListeners.delete(listener);
    };
  }

  /**
   * Prévient quand cet onglet a été supplanté par un autre (ouvert sur la même table, par exemple via un
   * lien WhatsApp) : l'écran peut alors proposer « Reprendre ici » (voir forceReconnect) plutôt que de
   * simplement afficher une erreur, puisque la table elle-même n'a pas été quittée.
   */
  public onSuperseded(listener: (roomCode: string) => void): () => void {
    this.supersededListeners.add(listener);
    return () => this.supersededListeners.delete(listener);
  }

  public getSupersededRoomCode(): string | null {
    return this.supersededRoomCode;
  }

  /** Annonce aux autres onglets de ce navigateur que celui-ci est désormais actif sur cette table. */
  private announceActiveRoom(roomCode: string): void {
    try {
      if (!this.sessionChannel && typeof BroadcastChannel !== 'undefined') {
        this.sessionChannel = new BroadcastChannel('njambo_session');
        this.sessionChannel.onmessage = (event) => {
          const data = event.data as { type?: string; roomCode?: string } | undefined;
          if (data?.type === 'ACTIVE_HERE' && data.roomCode && data.roomCode === this.activeRoomCode) {
            // Un autre onglet vient de prendre la main sur la même table : pas besoin d'attendre la
            // fermeture 4001 de ce socket pour le signaler à l'écran.
            this.supersededRoomCode = data.roomCode;
            this.supersededListeners.forEach((l) => {
              try {
                l(data.roomCode!);
              } catch (e) {
                console.warn('[WS] Superseded listener error:', e);
              }
            });
          }
        };
      }
      this.sessionChannel?.postMessage({ type: 'ACTIVE_HERE', roomCode });
    } catch (e) {
      // BroadcastChannel indisponible (vieux navigateur) : silencieusement ignoré, sans conséquence grave.
    }
  }

  private checkSessionRestored(): void {
    if (!this.wasDisconnected) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;

    const currentUser = auth.currentUser;
    const isGoogleUser = Boolean(currentUser && !currentUser.isAnonymous);

    if (isGoogleUser && !this.authConfirmedOnThisSocket) {
      return;
    }

    const inTable = Boolean(this.activeRoomCode || this.currentRoom);
    if (inTable && !this.roomSyncedOnThisSocket) {
      return;
    }

    this.wasDisconnected = false;
    this.sessionRestoredListeners.forEach((l) => {
      try {
        l();
      } catch (e) {
        console.warn('[WS] Session restored listener error:', e);
      }
    });
  }

  public getLocalPlayerId(): string {
    if (this.activeRoomCode && this.sessionRoomPlayerId) {
      return this.sessionRoomPlayerId;
    }
    return getPlayerId();
  }

  public updateServerTime(serverTimestamp: number, roundTripMs: number = 0): void {
    if (!serverTimestamp || typeof serverTimestamp !== 'number') return;
    const clientNow = Date.now();
    const estimatedServerNow = serverTimestamp + Math.round(roundTripMs / 2);
    const measuredOffset = estimatedServerNow - clientNow;

    if (this.serverTimeOffset === 0) {
      this.serverTimeOffset = measuredOffset;
    } else {
      this.serverTimeOffset = Math.round(this.serverTimeOffset * 0.8 + measuredOffset * 0.2);
    }
  }

  public getServerTime(): number {
    return Date.now() + this.serverTimeOffset;
  }

  public getServerTimeOffset(): number {
    return this.serverTimeOffset;
  }

  public getCurrentRoom(): MultiplayerRoom | null {
    return this.currentRoom;
  }

  constructor() {
    // Restore persisted active room code if present
    if (typeof window !== 'undefined') {
      try {
        const savedRoom = localStorage.getItem('njambo_active_room_code');
        if (savedRoom) {
          this.activeRoomCode = savedRoom;
          setInRoomStatus(true);
          // Page rechargée avec une table en mémoire : si sa manche est déjà terminée, elle sera oubliée à la réponse du serveur.
          this.forgetRoomIfFinishedOnJoin = true;
        }
      } catch (e) {
        // ignore
      }

      // High-priority mobile resume & Page Visibility listeners (RFC & Zero-friction auto-sync)
      const handleAppResumeImmediate = () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (this.isSessionTakenOver) return;

        // Durée d'absence, consommée une seule fois : les signaux de reprise suivants (focus, pageshow) ne la revoient pas.
        const awayMs = this.hiddenSinceAt ? Date.now() - this.hiddenSinceAt : 0;
        this.hiddenSinceAt = null;

        // Un retour au premier plan est une nouvelle chance de réparer l'identité Google, même sans table active
        // et même après un départ volontaire : seul le retour vers une TABLE dépend de userExplicitlyLeft (voir plus bas).
        this.authRetryCount = 0;
        const resumeUser = auth.currentUser;
        const resumeExpectsGoogle = Boolean(
          (resumeUser && !resumeUser.isAnonymous) || !this.getLocalPlayerId().startsWith('usr_')
        );
        if (resumeExpectsGoogle) {
          const resumeSocketOpen = Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
          if (resumeSocketOpen && !this.authSentOnThisSocket && !this.authConfirmedOnThisSocket) {
            this.scheduleTokenRetryOnSocket(this.socket as WebSocket, 0);
          } else if (resumeSocketOpen && this.authSentOnThisSocket && !this.authConfirmedOnThisSocket) {
            // AUTH envoyé mais jamais confirmé, et aucun message serveur depuis resumeIdleSeconds : connexion probablement morte.
            const resumeIdleMs = getPublicParamNumber('resumeIdleSeconds') * 1000;
            if (Date.now() - this.lastServerMessageAt >= resumeIdleMs) {
              try {
                this.socket?.close(1000, 'Resume: AUTH unconfirmed');
              } catch (e) {
                // ignore
              }
              this.connect();
            }
          } else if (!this.socket || this.socket.readyState === WebSocket.CLOSED || this.socket.readyState === WebSocket.CLOSING) {
            this.connect();
          }
        }

        if (this.userExplicitlyLeft) return;

        const currentActiveRoom = this.activeRoomCode || localStorage.getItem('njambo_active_room_code');
        if (!currentActiveRoom) return;

        // Manche terminée pendant l'absence : retour au menu, la table est oubliée (clientForgetFinishedTableAfterSeconds).
        const forgetAfterMs = getPublicParamNumber('clientForgetFinishedTableAfterSeconds') * 1000;
        if (awayMs >= forgetAfterMs) {
          if (this.currentRoom?.status === 'MANCHE_OVER') {
            this.forgetFinishedRoom();
            return;
          }
          if (!this.currentRoom) {
            // État de la table inconnu (page rechargée par le système) : on le saura à la réponse du serveur.
            this.forgetRoomIfFinishedOnJoin = true;
          }
        }

        // Check if socket is dead, closing, or hanging in CONNECTING state
        const stuckMs = getPublicParamNumber('clientConnectStuckSeconds') * 1000;
        const isStuckConnecting = this.socket?.readyState === WebSocket.CONNECTING && (Date.now() - this.lastConnectAttemptAt > stuckMs);
        if (!this.socket || this.socket.readyState === WebSocket.CLOSED || this.socket.readyState === WebSocket.CLOSING || isStuckConnecting) {
          console.log('[WS] App resumed from background - reconnecting immediately');
          if (isStuckConnecting && this.socket) {
            try { this.socket.close(); } catch (e) { /* ignore */ }
          }
          this.connect().then(async () => {
            // Compte Google : pas de JOIN_ROOM avant la restauration de la session Google (sinon rejet « identifiant joueur invalide »).
            if (!(await this.ensureGoogleIdentityReady())) return;
            if (!this.userExplicitlyLeft && currentActiveRoom && this.socket && this.socket.readyState === WebSocket.OPEN) {
              const playerId = this.getLocalPlayerId();
              const playerName = localStorage.getItem('njambo_player_name') || '';
              this.send({
                type: 'JOIN_ROOM',
                roomCode: currentActiveRoom,
                playerId,
                playerName,
              });
            }
          });
        } else if (this.socket.readyState === WebSocket.OPEN && currentActiveRoom && !this.userExplicitlyLeft) {
          // Un message du serveur est arrivé très récemment : la connexion est déjà à jour, rien à renvoyer.
          const idleMs = getPublicParamNumber('resumeIdleSeconds') * 1000;
          if (Date.now() - this.lastServerMessageAt < idleMs) return;

          // Socket is open: send instant join/sync and ping (après restauration de la session Google).
          void this.ensureGoogleIdentityReady().then((identityReady) => {
            if (!identityReady || this.userExplicitlyLeft) return;
            const playerId = this.getLocalPlayerId();
            const playerName = localStorage.getItem('njambo_player_name') || '';
            this.send({
              type: 'JOIN_ROOM',
              roomCode: currentActiveRoom,
              playerId,
              playerName,
            });
            this.send({
              type: 'PING',
              playerId,
              timestamp: Date.now(),
            } as any);
          });
        }
      };

      // Plusieurs signaux de reprise très rapprochés (visibilitychange + focus, par exemple) ne doivent
      // déclencher qu'une seule reprise : anti-rebond commun (resumeDebounceMs).
      const handleAppResume = () => {
        if (this.resumeDebounceTimer) clearTimeout(this.resumeDebounceTimer);
        const debounceMs = getPublicParamNumber('resumeDebounceMs');
        this.resumeDebounceTimer = setTimeout(() => {
          this.resumeDebounceTimer = null;
          handleAppResumeImmediate();
        }, debounceMs);
      };

      window.addEventListener('visibilitychange', handleAppResume);
      document.addEventListener('visibilitychange', () => {
        if (typeof document !== 'undefined' && document.hidden && !this.hiddenSinceAt) {
          this.hiddenSinceAt = Date.now();
        }
        this.sendPresence();
      });
      window.addEventListener('pageshow', handleAppResume);
      window.addEventListener('focus', handleAppResume);
      window.addEventListener('online', () => {
        console.log('[WS] Network back online - reconnecting');
        handleAppResume();
      });

      // Listen for Firebase Auth state changes
      onAuthStateChanged(auth, () => {
        this.onAuthChanged();
      });

      // Listen for identity queue releases (when exiting a room)
      onIdentityChange(() => {
        this.onAuthChanged();
      });
    }
  }

  public onAuthChanged(): void {
    const currentId = getPlayerId();
    const inRoom = Boolean(this.activeRoomCode || this.currentRoom);
    const currentUser = auth.currentUser;
    const isGoogleUser = Boolean(currentUser && !currentUser.isAnonymous);

    if (inRoom) {
      if (isGoogleUser && !this.authSentOnThisSocket && currentUser?.uid === currentId) {
        console.log('[WS] Auth state restored for current in-room Google user: reconnecting socket to send AUTH.');
        if (this.socket) {
          try {
            this.socket.close(1000, 'Auth restored in room');
          } catch (e) {
            // ignore
          }
        }
        this.connect();
      } else {
        console.log('[WS] Auth state changed while in active room: preserving table session until room exit.');
      }
      return;
    }

    // Outside room: only close and reconnect if the player identity actually changed or socket does not exist
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED || this.socket.readyState === WebSocket.CLOSING) {
      this.connect();
    } else if (isGoogleUser && this.socket.readyState === WebSocket.OPEN && !this.authSentOnThisSocket && !this.authConfirmedOnThisSocket) {
      console.log('[WS] Google session restored outside room: sending AUTH on the open socket.');
      this.scheduleTokenRetryOnSocket(this.socket, 0);
    } else if (this.lastConnectedPlayerId && this.lastConnectedPlayerId !== currentId) {
      console.log('[WS] Auth identity changed outside room (from', this.lastConnectedPlayerId, 'to', currentId, '): reconnecting.');
      try {
        this.socket.close(1000, 'Auth identity changed');
      } catch (e) {
        // ignore
      }
      this.connect();
    } else {
      console.log('[WS] Auth state changed but player identity unchanged:', currentId, '- keeping existing socket.');
    }
  }

  public getReconnectToken(): string | null {
    return getPersistentItem('njambo_reconnect_token');
  }

  public setReconnectToken(token: string): void {
    setPersistentItem('njambo_reconnect_token', token);
  }

  public connect(forceReconnect: boolean = false): Promise<void> {
    if (this.isSessionTakenOver && !forceReconnect) {
      console.log('[WS] Connection skipped: session taken over in another tab.');
      return Promise.resolve();
    }
    if (forceReconnect) {
      this.isSessionTakenOver = false;
    }

    const currentId = this.getLocalPlayerId();
    const isSameIdentity = !this.lastConnectedPlayerId || this.lastConnectedPlayerId === currentId;

    // Protection contre les connexions doublées : si une connexion est déjà ouverte ou en cours pour la même identité
    if (isSameIdentity && !forceReconnect) {
      if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
        return this.connectPromise || Promise.resolve();
      }
      if (this.isConnecting && this.connectPromise) {
        return this.connectPromise;
      }
    }

    // Si l'identité a changé et qu'une socket existe, la fermer proprement avant de reconnecter
    if (!isSameIdentity && this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      console.log(`[WS] Player identity changed (from ${this.lastConnectedPlayerId} to ${currentId}): closing old socket before reconnect.`);
      try {
        this.socket.close(1000, 'Identity changed');
      } catch (e) {
        // ignore
      }
      this.socket = null;
    }

    this.isConnecting = true;
    this.lastConnectAttemptAt = Date.now();
    this.authSentOnThisSocket = false;
    this.authConfirmedOnThisSocket = false;

    this.connectPromise = (async () => {
      // Wait for authStateReady with a 3s max timeout to ensure restored Firebase session
      try {
        if (typeof (auth as any).authStateReady === 'function') {
          await Promise.race([
            auth.authStateReady(),
            new Promise((resolve) => setTimeout(resolve, getPublicParamNumber('clientAuthReadyWaitSeconds') * 1000)),
          ]);
        }
      } catch (e) {
        console.warn('[WS] authStateReady wait error:', e);
      }

      // If socket opened in the meantime, finish early
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.isConnecting = false;
        return;
      }

      // Retrieve Firebase Auth ID Token for authenticated Google user
      let idToken: string | null = null;
      const currentUser = auth.currentUser;
      if (currentUser && !currentUser.isAnonymous) {
        try {
          const forceRefresh = this.forceTokenRefreshOnNextConnect;
          this.forceTokenRefreshOnNextConnect = false;
          idToken = await currentUser.getIdToken(forceRefresh);
        } catch (e) {
          console.warn('[WS] Failed to get auth ID token for handshake:', e);
        }
      }

      return new Promise<void>((resolve) => {
        try {
          const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const token = this.getReconnectToken();
          const playerId = this.getLocalPlayerId();
          this.lastConnectedPlayerId = playerId;
          const sessionId = getDeviceSessionId();
          const params = new URLSearchParams();
          if (token) params.set('token', token);
          if (playerId) params.set('playerId', playerId);
          if (sessionId) params.set('sessionId', sessionId);
          const wsUrl = `${protocol}//${window.location.host}/ws${params.toString() ? `?${params.toString()}` : ''}`;

          this.socket = new WebSocket(wsUrl);

          this.socket.onopen = () => {
            this.isConnecting = false;
            this.connectPromise = null;
            this.lastAcceptedState = null;
            this.roomSyncedOnThisSocket = false;
            this.reconnectAttempts = 0;
            this.consecutiveReconnectFailures = 0;
            // authRetryCount n'est PAS remis à zéro ici : il l'est seulement quand le serveur confirme l'AUTH (AUTH_CONFIRMED).
            this.startHeartbeat();
            this.notifyConnectionState(true);

            // Step 1: Send AUTH as the very first message if user is authenticated
            if (idToken && this.socket && this.socket.readyState === WebSocket.OPEN) {
              const authMsg: ClientMessage = {
                type: 'AUTH',
                playerId: currentUser?.uid || playerId,
                idToken,
                timestamp: Date.now(),
              };
              this.socket.send(JSON.stringify(authMsg));
              this.authSentOnThisSocket = true;
            } else if (
              !idToken &&
              this.socket &&
              ((currentUser && !currentUser.isAnonymous) || (playerId && !playerId.startsWith('usr_')))
            ) {
              // Compte Google attendu mais jeton indisponible à l'ouverture : on retente sur la même socket.
              this.scheduleTokenRetryOnSocket(this.socket, 0);
            }

            // Intelligent Offline Queue Purge (Lot 2 Resilience)
            const now = Date.now();
            const filteredPending: string[] = [];

            for (const raw of this.pendingMessages) {
              try {
                const msg: ClientMessage = JSON.parse(raw);
                const ageMs = msg.timestamp ? now - msg.timestamp : 0;

                // Always preserve presence, connection, heartbeat and join requests
                if (
                  msg.type === 'HEARTBEAT_PRESENCE' ||
                  msg.type === 'PING' ||
                  msg.type === 'JOIN_ROOM'
                ) {
                  filteredPending.push(raw);
                  continue;
                }

                // Preserve critical social invites if fresh (clientQueueInviteMaxAgeSeconds)
                if (msg.type === 'SEND_DIRECT_INVITE' || msg.type === 'RESPOND_DIRECT_INVITE') {
                  if (ageMs <= getPublicParamNumber('clientQueueInviteMaxAgeSeconds') * 1000) {
                    filteredPending.push(raw);
                  }
                  continue;
                }

                // Purge stale card plays: game state has already progressed or AI Relay took over
                if (msg.type === 'PLAY_CARD') {
                  console.log(`[WS Offline Queue] Purged obsolete PLAY_CARD (${msg.cardId}, age: ${ageMs}ms)`);
                  continue;
                }

                // Ready actions: keep if recent (clientQueueReadyMaxAgeSeconds)
                if (msg.type === 'SET_READY' || msg.type === 'READY_NEXT_PARTIE') {
                  if (ageMs <= getPublicParamNumber('clientQueueReadyMaxAgeSeconds') * 1000) {
                    filteredPending.push(raw);
                  }
                  continue;
                }

                // General messages: keep if recent (clientQueueGeneralMaxAgeSeconds)
                if (ageMs <= getPublicParamNumber('clientQueueGeneralMaxAgeSeconds') * 1000) {
                  filteredPending.push(raw);
                }
              } catch {
                // Ignore corrupted messages
              }
            }

            this.pendingMessages = filteredPending;
            const initialQueueLength = this.pendingMessages.length;

            const isRoomBoundType = (t: string) =>
              t === 'READY_NEXT_PARTIE' ||
              t === 'FORCE_NEXT_PARTIE' ||
              t === 'PLAY_CARD' ||
              t === 'SEND_EMOTE' ||
              t === 'SET_READY' ||
              t === 'START_GAME' ||
              t === 'FOLD_ROUND' ||
              t === 'PROPOSE_BET_INCREASE' ||
              t === 'RESPOND_BET_INCREASE' ||
              t === 'CANCEL_BET_INCREASE';

            const requiresAuthGating = Boolean(auth.currentUser && !auth.currentUser.isAnonymous);

            if (this.activeRoomCode) {
              // Segregate room-bound messages: hold them until ROOM_JOINED confirms room attachment
              const immediateMessages: string[] = [];
              this.pendingInRoomMessages = [];
              for (const raw of this.pendingMessages) {
                try {
                  const parsed = JSON.parse(raw);
                  if (isRoomBoundType(parsed.type)) {
                    this.pendingInRoomMessages.push(raw);
                  } else {
                    immediateMessages.push(raw);
                  }
                } catch {
                  immediateMessages.push(raw);
                }
              }

              // Flush global non-room messages
              while (immediateMessages.length > 0) {
                const raw = immediateMessages.shift();
                if (raw) {
                  if (requiresAuthGating && !this.authConfirmedOnThisSocket) {
                    this.pendingAuthMessages.push(raw);
                  } else if (this.socket && this.socket.readyState === WebSocket.OPEN) {
                    this.socket.send(raw);
                  } else {
                    this.pendingMessages.push(raw);
                  }
                }
              }
              this.pendingMessages = [];

              // If we had an active room, rejoin immediately with reconnect token
              const pid = this.getLocalPlayerId();
              const pname = getPersistentItem('njambo_player_name') || localStorage.getItem('njambo_player_name') || '';
              const reconnectToken = this.getReconnectToken();
              this.send({
                type: 'JOIN_ROOM',
                roomCode: this.activeRoomCode,
                playerId: pid,
                playerName: pname,
                reconnectToken: reconnectToken ?? undefined,
              });
            } else {
              // Flush all surviving messages immediately (or route to pendingAuthMessages if waiting for AUTH_CONFIRMED)
              while (this.pendingMessages.length > 0) {
                const raw = this.pendingMessages.shift();
                if (raw) {
                  if (requiresAuthGating && !this.authConfirmedOnThisSocket) {
                    this.pendingAuthMessages.push(raw);
                  } else if (this.socket && this.socket.readyState === WebSocket.OPEN) {
                    this.socket.send(raw);
                  } else {
                    this.pendingMessages.push(raw);
                  }
                }
              }
            }

            if (initialQueueLength > 0) {
              this.offlineQueueListeners.forEach((l) => l(initialQueueLength));
            }

            if (!this.activeRoomCode && !this.currentRoom) {
              this.checkSessionRestored();
            }

            resolve();
          };

          this.socket.onmessage = (event) => {
            try {
              this.lastServerMessageAt = Date.now();
              const msg: ServerMessage = JSON.parse(event.data);
              this.handleServerMessage(msg);
            } catch (e) {
              console.error('[WS] Failed to parse message:', e);
            }
          };

          this.socket.onclose = (event) => {
            this.wasDisconnected = true;
            this.roomSyncedOnThisSocket = false;
            this.isConnecting = false;
            this.connectPromise = null;
            this.authConfirmedOnThisSocket = false;
            this.stopHeartbeat();
            if (this.pendingAuthMessages.length > 0) {
              this.pendingMessages.unshift(...this.pendingAuthMessages);
              this.pendingAuthMessages = [];
            }
            if (this.pendingInRoomMessages.length > 0) {
              this.pendingMessages.unshift(...this.pendingInRoomMessages);
              this.pendingInRoomMessages = [];
            }
            this.notifyConnectionState(false);
            
            if (event.code === 4001) {
              console.log('[WS] Session takeover detected (4001). Halting auto-reconnect.');
              this.isSessionTakenOver = true;
              // La table reste dans le stockage local : cet onglet a été supplanté (probablement un autre
              // onglet ouvert sur la même table, ex. via un lien WhatsApp), pas quitté volontairement. On
              // garde seulement le code pour proposer « Reprendre ici », sans effacer njambo_active_room_code.
              const takenOverRoomCode = this.activeRoomCode || localStorage.getItem('njambo_active_room_code');
              this.activeRoomCode = null;
              this.sessionRoomPlayerId = null;
              this.lastAcceptedState = null;
              setInRoomStatus(false);
              this.currentRoom = null;
              if (takenOverRoomCode) {
                this.supersededRoomCode = takenOverRoomCode;
                this.supersededListeners.forEach((l) => {
                  try {
                    l(takenOverRoomCode);
                  } catch (e) {
                    console.warn('[WS] Superseded listener error:', e);
                  }
                });
              }
              this.notifyError('SESSION_TAKEOVER');
              return resolve();
            }

            // Auto reconnect if we have an active room or connected presence
            if (!this.isSessionTakenOver && (this.activeRoomCode || this.currentPresenceStatus !== 'OFFLINE')) {
              this.scheduleReconnect();
            }
            resolve();
          };

          this.socket.onerror = (event) => {
            const readyState = this.socket ? this.socket.readyState : -1;
            const msg = (event as ErrorEvent)?.message;
            if (msg) {
              console.warn(`[WS] Socket connection error: ${msg} (readyState: ${readyState})`);
            } else {
              console.warn(`[WS] Socket connection event (readyState: ${readyState})`);
            }
            this.isConnecting = false;
            this.connectPromise = null;
            this.notifyConnectionState(false);
            if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
              this.socket.close();
            }
            resolve();
          };
        } catch (err) {
          this.isConnecting = false;
          this.connectPromise = null;
          console.error('[WS] Connection failed:', err);
          resolve();
        }
      });
    })().catch((err) => {
      this.isConnecting = false;
      this.connectPromise = null;
      console.error('[WS] connectPromise error:', err);
    });

    return this.connectPromise;
  }

  /**
   * La socket est ouverte sans AUTH (jeton Google indisponible : réseau pas revenu après un retour
   * d'arrière-plan, session Firebase pas encore restaurée). On redemande le jeton sur la MÊME socket :
   * tentative immédiate, puis délai croissant (authRetryBaseDelayMs), au plus authRetryMaxAttempts fois.
   * En dernier recours : une reconnexion complète, bornée par authRetryCount (remis à zéro seulement
   * quand le serveur confirme l'AUTH), puis information du joueur via googleAuthExhaustedListeners.
   */
  private scheduleTokenRetryOnSocket(socketRef: WebSocket, attempt: number = 0): void {
    const maxAttempts = getPublicParamNumber('authRetryMaxAttempts');
    if (attempt >= maxAttempts) {
      if (this.socket !== socketRef || this.authSentOnThisSocket || this.authConfirmedOnThisSocket) return;
      if (this.authRetryCount < maxAttempts) {
        this.authRetryCount += 1;
        this.forceTokenRefreshOnNextConnect = true;
        try {
          socketRef.close(1000, 'AUTH token unavailable');
        } catch (e) {
          // ignore
        }
        this.connect();
      } else {
        this.googleAuthExhaustedListeners.forEach((l) => {
          try {
            l();
          } catch (e) {
            console.warn('[WS] Google auth exhausted listener error:', e);
          }
        });
      }
      return;
    }

    const baseMs = getPublicParamNumber('authRetryBaseDelayMs');
    const delay = attempt === 0 ? 0 : computeReconnectDelayMs(attempt - 1, baseMs, baseMs * 8);
    setTimeout(async () => {
      if (this.socket !== socketRef || socketRef.readyState !== WebSocket.OPEN) return;
      if (this.authSentOnThisSocket || this.authConfirmedOnThisSocket) return;
      try {
        const user = auth.currentUser;
        if (user && !user.isAnonymous) {
          const freshToken = await user.getIdToken(attempt > 0);
          if (this.socket === socketRef && socketRef.readyState === WebSocket.OPEN && !this.authSentOnThisSocket) {
            const authMsg: ClientMessage = {
              type: 'AUTH',
              playerId: user.uid,
              idToken: freshToken,
              timestamp: Date.now(),
            };
            socketRef.send(JSON.stringify(authMsg));
            this.authSentOnThisSocket = true;
            return;
          }
        }
      } catch (e) {
        console.warn('[WS] Token retry on open socket failed:', e);
      }
      this.scheduleTokenRetryOnSocket(socketRef, attempt + 1);
    }, delay);
  }

  public forceReconnect(): Promise<void> {
    this.isSessionTakenOver = false;
    this.userExplicitlyLeft = false;
    if (this.socket) {
      try {
        this.socket.close(1000, 'Force reconnect requested');
      } catch (e) {
        // ignore
      }
      this.socket = null;
    }
    return this.connect(true);
  }

  /**
   * Reconnexion progressive (1, 2, 4, 8 s..., plafonnée), avec une variation aléatoire pour éviter que
   * plusieurs onglets ne retentent au même instant. Aucune tentative si l'onglet est masqué (reprise à la
   * visibilité) ni si la connexion réseau est explicitement coupée (reprise à l'événement online).
   */
  private scheduleReconnect(): void {
    if (this.isSessionTakenOver) return;
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);
    if (typeof document !== 'undefined' && document.hidden) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const baseMs = getPublicParamNumber('clientReconnectBaseDelayMs');
    const maxMs = getPublicParamNumber('clientReconnectMaxDelaySeconds') * 1000;
    const delay = computeReconnectDelayMs(this.reconnectAttempts, baseMs, maxMs);
    this.reconnectAttempts += 1;

    if (this.reconnectAttempts >= 20 && this.consecutiveReconnectFailures < this.reconnectAttempts) {
      this.consecutiveReconnectFailures = this.reconnectAttempts;
      this.unstableConnectionListeners.forEach((l) => {
        try {
          l();
        } catch (e) {
          console.warn('[WS] Unstable connection listener error:', e);
        }
      });
    }

    this.reconnectTimeout = setTimeout(() => {
      if (this.userExplicitlyLeft || this.isSessionTakenOver) return;
      this.connect().then(() => {
        const currentActiveRoom = this.activeRoomCode || localStorage.getItem('njambo_active_room_code');
        if (!this.userExplicitlyLeft && currentActiveRoom && this.socket && this.socket.readyState === WebSocket.OPEN) {
          const playerId = this.getLocalPlayerId();
          const playerName = localStorage.getItem('njambo_player_name') || '';
          this.send({
            type: 'JOIN_ROOM',
            roomCode: currentActiveRoom,
            playerId,
            playerName,
          });
        }
      });
    }, delay);
  }

  /** Signale un problème de connexion persistant (20 tentatives infructueuses) pour afficher une bannière. */
  public onUnstableConnection(listener: () => void): () => void {
    this.unstableConnectionListeners.add(listener);
    return () => this.unstableConnectionListeners.delete(listener);
  }

  /** Prévient quand la vérification du compte Google a échoué après toutes les tentatives prévues. */
  public onGoogleAuthExhausted(listener: () => void): () => void {
    this.googleAuthExhaustedListeners.add(listener);
    return () => this.googleAuthExhaustedListeners.delete(listener);
  }

  public setPresenceStatus(status: 'ONLINE_IDLE' | 'IN_SOLO' | 'IN_LOBBY' | 'IN_GAME' | 'OFFLINE'): void {
    this.currentPresenceStatus = status;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      const playerId = this.getLocalPlayerId();
      const playerName = localStorage.getItem('njambo_player_name') || '';
      const avatarSeed = localStorage.getItem('njambo_avatar_seed') || '';
      const statusPresence = this.activeRoomCode
        ? (this.currentRoom?.status === 'PLAYING' ? 'IN_GAME' : 'IN_LOBBY')
        : this.currentPresenceStatus;

      this.send({
        type: 'HEARTBEAT_PRESENCE',
        playerId,
        playerName,
        avatarSeed,
        roomCode: this.activeRoomCode || undefined,
        statusPresence,
      });
    }
  }

  /**
   * Envoie l'état de présence (au premier plan / en arrière-plan). Appelé toutes les 25 s ET
   * immédiatement à chaque changement de visibilité : le serveur sait ainsi tout de suite s'il
   * doit envoyer une notification push ou si le joueur regarde déjà la table.
   */
  public sendPresence(withPing: boolean = false): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const playerId = this.getLocalPlayerId();
    const playerName = localStorage.getItem('njambo_player_name') || '';
    const avatarSeed = localStorage.getItem('njambo_avatar_seed') || '';
    const statusPresence = this.activeRoomCode
      ? (this.currentRoom?.status === 'PLAYING' ? 'IN_GAME' : 'IN_LOBBY')
      : this.currentPresenceStatus;

    const isAway = typeof document !== 'undefined' ? document.hidden : false;

    this.send({
      type: 'HEARTBEAT_PRESENCE',
      playerId,
      playerName,
      avatarSeed,
      roomCode: this.activeRoomCode || undefined,
      statusPresence,
      isAway,
    } as any);

    if (withPing) {
      // Ping périodique pour la synchronisation d'horloge et la latence
      this.lastPingSentAt = Date.now();
      this.send({
        type: 'PING',
        playerId,
        timestamp: this.lastPingSentAt,
      } as any);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    // Rythme réglable dans katika (clientPresenceIntervalSeconds, 25 s par défaut), en complément du ping/pong transport serveur.
    this.pingInterval = setInterval(() => {
      this.sendPresence(true);
    }, getPublicParamNumber('clientPresenceIntervalSeconds') * 1000);
  }

  private stopHeartbeat(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  public handleServerMessage(msg: ServerMessage): void {
    if (msg.timestamp) {
      const rtt = msg.type === 'PONG' && this.lastPingSentAt > 0 ? Math.max(0, Date.now() - this.lastPingSentAt) : 0;
      if (msg.type === 'PONG' && this.lastPingSentAt > 0) {
        this.lastPingLatencyMs = rtt;
      }
      this.updateServerTime(msg.timestamp, rtt);
    }
    if (msg.room?.serverTimestamp) {
      this.updateServerTime(msg.room.serverTimestamp, 0);
    }

    if (msg.isProtocolCompatible !== undefined || msg.updateRecommended !== undefined) {
      this.versionStatusListeners.forEach((l) =>
        l({
          isProtocolCompatible: msg.isProtocolCompatible !== false,
          updateRecommended: !!msg.updateRecommended,
          serverVersion: msg.serverVersion,
          protocolVersion: msg.protocolVersion,
          incompatibilityReason: msg.incompatibilityReason,
        })
      );
    }

    switch (msg.type) {
      case 'CASH_WALLET_CHANGED': {
        this.cashWalletListeners.forEach((l) => l());
        break;
      }
      case 'SESSION_READY': {
        noteServerConfigVersion(msg.configVersion);
        const inTable = Boolean(this.activeRoomCode || this.currentRoom);
        const currentLocalId = getPlayerId();
        const serverAssignedId = msg.playerId;
        const currentUser = auth.currentUser;
        const isGoogleUser = Boolean(currentUser && !currentUser.isAnonymous);

        const isGoogleOrNonGuest = isGoogleUser || !currentLocalId.startsWith('usr_');
        if ((msg.provisional && isGoogleOrNonGuest) || (isGoogleUser && serverAssignedId && serverAssignedId.startsWith('usr_'))) {
          console.log(`[WS] Ignoring provisional SESSION_READY identity '${serverAssignedId}'. Keeping local identity '${currentLocalId}'.`);
          this.checkSessionRestored();
          break;
        }

        if (serverAssignedId && serverAssignedId !== currentLocalId) {
          if (!inTable) {
            console.warn(`[WS] Server assigned new identity '${serverAssignedId}' (previous: '${currentLocalId}'). Adopting new identity.`);
            this.lastConnectedPlayerId = serverAssignedId;
            setLocalPlayerId(serverAssignedId);
            if (msg.reconnectToken) {
              this.setReconnectToken(msg.reconnectToken);
            }
          } else {
            console.warn(`[WS] Server forced identity change while in table (new: '${serverAssignedId}', previous: '${currentLocalId}'). Closing table cleanly.`);
            this.activeRoomCode = null;
            this.sessionRoomPlayerId = null;
            this.lastAcceptedState = null;
            setInRoomStatus(false);
            this.currentRoom = null;
            try {
              localStorage.removeItem('njambo_active_room_code');
            } catch (e) {
              // ignore
            }
            this.notifyRoomUpdate(null);
            this.notifyError(
              'Ta session a été réinitialisée. Rejoins la table à nouveau.',
              'SESSION_RESET'
            );
            this.lastConnectedPlayerId = serverAssignedId;
            setLocalPlayerId(serverAssignedId);
            if (msg.reconnectToken) {
              this.setReconnectToken(msg.reconnectToken);
            }
          }
        } else {
          if (serverAssignedId) {
            this.lastConnectedPlayerId = serverAssignedId;
          }
          if (msg.reconnectToken) {
            this.setReconnectToken(msg.reconnectToken);
          }
        }
        this.checkSessionRestored();
        break;
      }

      case 'AUTH_CONFIRMED': {
        this.authConfirmedOnThisSocket = true;
        this.authRetryCount = 0;
        if (msg.playerId) {
          this.lastConnectedPlayerId = msg.playerId;
        }
        if (msg.reconnectToken) {
          this.setReconnectToken(msg.reconnectToken);
        }
        // Drain any messages queued while waiting for auth confirmation on this socket
        if (this.pendingAuthMessages.length > 0) {
          const toSend = [...this.pendingAuthMessages];
          this.pendingAuthMessages = [];
          for (const raw of toSend) {
            if (this.socket && this.socket.readyState === WebSocket.OPEN) {
              this.socket.send(raw);
            } else {
              this.pendingMessages.push(raw);
            }
          }
        }
        this.checkSessionRestored();
        break;
      }

      case 'ROOM_JOINED':
      case 'SYNC_STATE':
        if (msg.type === 'ROOM_JOINED' && this.pendingJoinCancelled) {
          console.log('[WS] ROOM_JOINED arrived after cancellation: sending LEAVE_ROOM');
          this.pendingJoinCancelled = false;
          const roomCodeToLeave = msg.room?.id || this.activeRoomCode;
          if (roomCodeToLeave) {
            this.send({
              type: 'LEAVE_ROOM',
              roomCode: roomCodeToLeave,
              playerId: msg.playerId || this.getLocalPlayerId(),
            });
          }
          this.activeRoomCode = null;
          this.sessionRoomPlayerId = null;
          this.lastAcceptedState = null;
          this.currentRoom = null;
          setInRoomStatus(false);
          try {
            localStorage.removeItem('njambo_active_room_code');
            localStorage.removeItem('njambo_reconnect_token');
            sessionStorage.removeItem('njambo_reconnect_token');
          } catch (e) {
            // ignore
          }
          return;
        }

        this.authRetryCount = 0;
        if (msg.playerId) {
          const canonicalId = getPlayerId();
          if (msg.playerId !== canonicalId) {
            this.sessionRoomPlayerId = msg.playerId;
          } else {
            this.sessionRoomPlayerId = null;
          }
        }
        if (msg.reconnectToken) {
          this.setReconnectToken(msg.reconnectToken);
        }
        if (msg.room) {
          const incomingRoom = msg.room;
          const incomingEpoch = incomingRoom.epoch || 0;
          const incomingRev = incomingRoom.rev || 0;

          // Table oubliée après une manche terminée : on ignore ses messages tardifs (course avec LEAVE_ROOM).
          if (this.forgottenRoomCode && incomingRoom.id === this.forgottenRoomCode) {
            this.checkSessionRestored();
            break;
          }

          // Retour d'absence : si la manche est déjà terminée, retour au menu et table oubliée.
          if (this.forgetRoomIfFinishedOnJoin) {
            this.forgetRoomIfFinishedOnJoin = false;
            if (incomingRoom.status === 'MANCHE_OVER') {
              this.forgetFinishedRoom(incomingRoom.id);
              this.checkSessionRestored();
              break;
            }
          }

          // Stale state rejection for SYNC_STATE:
          // Ignore if same room, same server epoch, and incoming revision is <= last accepted revision
          if (msg.type === 'SYNC_STATE' && this.lastAcceptedState) {
            if (
              this.lastAcceptedState.roomId === incomingRoom.id &&
              this.lastAcceptedState.epoch === incomingEpoch &&
              incomingRev <= this.lastAcceptedState.rev
            ) {
              console.debug(
                `[WS] Stale SYNC_STATE ignored for room ${incomingRoom.id} (rev: ${incomingRev} <= lastAccepted: ${this.lastAcceptedState.rev}, epoch: ${incomingEpoch})`
              );
              return;
            }
          }

          // Always accept ROOM_JOINED, newer SYNC_STATE, or state from a new room / new epoch
          this.lastAcceptedState = {
            roomId: incomingRoom.id,
            epoch: incomingEpoch,
            rev: incomingRev,
          };

          this.currentRoom = incomingRoom;
          this.activeRoomCode = incomingRoom.id;
          setInRoomStatus(true);
          try {
            localStorage.setItem('njambo_active_room_code', incomingRoom.id);
          } catch (e) {
            // ignore
          }
          if (this.supersededRoomCode === incomingRoom.id) this.supersededRoomCode = null;
          this.announceActiveRoom(incomingRoom.id);
          this.notifyRoomUpdate(incomingRoom);
        }

        // Flush any queued room-bound messages now that room connection is fully confirmed
        if (this.pendingInRoomMessages.length > 0 && this.socket && this.socket.readyState === WebSocket.OPEN) {
          while (this.pendingInRoomMessages.length > 0) {
            const raw = this.pendingInRoomMessages.shift();
            if (raw) {
              this.socket.send(raw);
            }
          }
        }
        this.roomSyncedOnThisSocket = true;
        this.checkSessionRestored();
        break;

      case 'ERROR': {
        const errorCode = msg.errorCode || 'GENERIC';
        let isFirstRepair = false;

        if (errorCode === 'AUTH_REQUIRED') {
          const currentUser = auth.currentUser;
          const isGoogleAuthUser = Boolean(currentUser && !currentUser.isAnonymous);
          const shouldAutoRepair =
            Boolean(msg.expectedPlayerId) &&
            isGoogleAuthUser &&
            msg.expectedPlayerId === currentUser!.uid &&
            getPlayerId() !== msg.expectedPlayerId;

          // Mesure anonyme (aucun identifiant n'est envoyé) : combien de refus, combien de réparations, et sinon pourquoi pas.
          if (msg.expectedPlayerId) {
            reportAuthStep('id_refused');
            if (shouldAutoRepair) {
              reportAuthStep('id_repair');
            } else {
              const reason = !currentUser
                ? 'no_user'
                : currentUser.isAnonymous
                  ? 'anonymous'
                  : msg.expectedPlayerId !== currentUser.uid
                    ? 'uid_mismatch'
                    : getPlayerId() === msg.expectedPlayerId
                      ? 'already_aligned'
                      : 'other';
              reportAuthStep('id_norepair', reason);
            }
          } else {
            reportAuthStep('id_norepair', 'no_expected');
          }

          if (shouldAutoRepair && msg.expectedPlayerId) {
            console.warn(`[WS Auto-repair] Server expectedPlayerId '${msg.expectedPlayerId}' matches Google UID. Realigning identity.`);
            setLocalPlayerId(msg.expectedPlayerId);
            this.sessionRoomPlayerId = null;
            if (this.authRetryCount === 0) {
              isFirstRepair = true;
            }
          }
        }

        // AUTH_REQUIRED (identifiant rejeté par le serveur), AUTH_TIMEOUT (vérification Google trop
        // lente côté serveur) et AUTH_TOKEN_INVALID (jeton Google refusé, expiré) se réparent de la même
        // façon : plusieurs reconnexions complètes (authRetryMaxAttempts, 3 par défaut), avec un délai
        // croissant entre chaque (authRetryBaseDelayMs). Pour AUTH_TOKEN_INVALID en particulier, on force
        // en plus la récupération d'un jeton tout neuf (forceTokenRefreshOnNextConnect) : sans cela,
        // redemander le jeton normalement peut renvoyer exactement le même jeton périmé depuis le cache
        // du navigateur, et échouer indéfiniment de la même façon, sans jamais se réparer.
        if (errorCode === 'AUTH_REQUIRED' || errorCode === 'AUTH_TIMEOUT' || errorCode === 'AUTH_TOKEN_INVALID') {
          const maxAttempts = getPublicParamNumber('authRetryMaxAttempts');
          if (this.authRetryCount < maxAttempts) {
            const baseMs = getPublicParamNumber('authRetryBaseDelayMs');
            const delay = computeReconnectDelayMs(this.authRetryCount, baseMs, baseMs * 8);
            this.authRetryCount += 1;
            if (errorCode === 'AUTH_TOKEN_INVALID') {
              this.forceTokenRefreshOnNextConnect = true;
            }
            console.warn(`[WS] Server returned ${errorCode}: tentative ${this.authRetryCount}/${maxAttempts} dans ${delay}ms.`);
            if (this.authRetryTimer) clearTimeout(this.authRetryTimer);
            this.authRetryTimer = setTimeout(() => {
              this.authRetryTimer = null;
              if (this.socket) {
                try {
                  this.socket.close(1000, `${errorCode} retry`);
                } catch (e) {
                  // ignore
                }
              }
              this.connect();
            }, delay);
          } else {
            // Toutes les tentatives ont échoué à l'identique : ce n'est plus un simple incident passager.
            // Le plus souvent, cela signifie qu'une identité différente (ex. après une déconnexion
            // volontaire ou un effacement des données) essaie de reprendre une table qui ne lui appartient
            // plus, ou que la vérification Google est durablement indisponible. On oublie cette ancienne
            // table au lieu de retenter indéfiniment, et on informe clairement le joueur plutôt que de le
            // laisser deviner pourquoi ça ne marche pas.
            console.warn(`[WS] ${errorCode} persists after ${maxAttempts} attempts: forgetting the stale active room.`);
            this.wasDisconnected = false;
            this.activeRoomCode = null;
            this.sessionRoomPlayerId = null;
            this.lastAcceptedState = null;
            setInRoomStatus(false);
            this.currentRoom = null;
            try {
              localStorage.removeItem('njambo_active_room_code');
            } catch (e) {
              // ignore
            }
            this.notifyRoomUpdate(null);
            this.googleAuthExhaustedListeners.forEach((l) => {
              try {
                l();
              } catch (e) {
                console.warn('[WS] Google auth exhausted listener error:', e);
              }
            });
          }
        } else if (errorCode === 'ROOM_NOT_FOUND') {
          this.forgetRoomIfFinishedOnJoin = false;
          this.wasDisconnected = false;
          this.activeRoomCode = null;
          this.sessionRoomPlayerId = null;
          this.lastAcceptedState = null;
          setInRoomStatus(false);
          this.currentRoom = null;
          try {
            localStorage.removeItem('njambo_active_room_code');
          } catch (e) {
            // ignore
          }
          this.notifyRoomUpdate(null);
        }

        if (msg.error) {
          this.lastServerError = {
            code: errorCode,
            message: msg.error,
            timestamp: Date.now(),
          };
          if (!isFirstRepair) {
            this.notifyError(msg.error, errorCode, msg.activeGameRoomCode);
          }
        }
        break;
      }

      case 'EMOTE':
        if (msg.emote) {
          this.notifyEmote(msg.emote);
        }
        break;

      case 'PARTIE_RESULTS':
        if (msg.partieResults) {
          this.partieResultsListeners.forEach((l) => l(msg.partieResults!));
        }
        break;

      case 'LOBBY_ALERT':
        if (msg.alertMessage) {
          this.notifyLobbyAlert(msg.alertMessage);
        }
        break;

      case 'NOTIFICATION':
        // Messages d'information du serveur (avertissement de forfait, invitation transmise…)
        // jusqu'ici ignorés par le client.
        if (msg.notification) {
          this.serverNotificationListeners.forEach((l) => l(msg.notification!));
        }
        break;

      case 'ADMIN_MESSAGE':
        if (msg.adminMessage) {
          this.adminMessageListeners.forEach((l) => l(msg.adminMessage!));
        }
        break;

      case 'PUBLIC_ROOMS_UPDATE':
        if (msg.publicRooms) {
          this.publicRoomsListeners.forEach((l) => l(msg.publicRooms!));
        }
        break;

      case 'DIRECT_INVITE_RECEIVED':
        if (msg.invitation) {
          this.directInviteListeners.forEach((l) => l(msg.invitation!));
        }
        break;

      case 'INVITE_FEEDBACK':
        if (msg.inviteFeedback) {
          this.inviteFeedbackListeners.forEach((l) => l(msg.inviteFeedback!));
        }
        break;

      case 'FRIENDS_PRESENCE_UPDATE':
        if (msg.presences) {
          this.friendsPresenceListeners.forEach((l) => l(msg.presences!));
        }
        break;

      case 'ONLINE_PLAYERS_UPDATE':
        if (msg.onlinePlayers) {
          this.onlinePlayersListeners.forEach((l) => l(msg.onlinePlayers!));
        }
        break;

      case 'PRESENCE_SETTINGS':
        if (msg.presenceSettings) {
          this.presenceSettingsListeners.forEach((l) => l(msg.presenceSettings!));
        }
        break;

      case 'SEARCH_CALLS_UPDATE':
        this.lastSearchCalls = { calls: msg.searchCalls || [], mine: msg.mySearch ?? null };
        this.searchCallsListeners.forEach((l) => l(this.lastSearchCalls));
        break;

      case 'APPOINTMENTS_UPDATE':
        this.lastAppointments = (msg.appointments || []) as AppointmentEntry[];
        this.appointmentsListeners.forEach((l) => l(this.lastAppointments));
        break;

      case 'OPEN_TABLES_UPDATE':
        if (msg.openTables) {
          this.openTablesListeners.forEach((l) => l(msg.openTables!));
        }
        break;

      case 'OPEN_TABLE_TARGET':
        if (msg.matchedRoomCode) {
          this.openTableTargetListeners.forEach((l) => l(msg.matchedRoomCode!));
        }
        break;

      case 'QUICK_MATCH_RESULT':
        if (msg.matchedRoomCode) {
          this.quickMatchResultListeners.forEach((l) => l(msg.matchedRoomCode!));
        }
        break;

      default:
        break;
    }
  }

  /**
   * Avant une action sensible (création de table), attend que la session Google soit restaurée (au plus
   * clientAuthReadyWaitSeconds). Renvoie false si l'identité locale est celle d'un compte Google mais que
   * la session Firebase n'est pas revenue : on n'envoie alors rien au serveur plutôt que d'envoyer un
   * identifiant Google en mode invité (rejet « identifiant joueur invalide »).
   */
  private async ensureGoogleIdentityReady(): Promise<boolean> {
    const maxMs = getPublicParamNumber('clientAuthReadyWaitSeconds') * 1000;
    try {
      if (typeof (auth as any).authStateReady === 'function') {
        await Promise.race([
          auth.authStateReady(),
          new Promise<void>((resolve) => setTimeout(resolve, maxMs)),
        ]);
      }
    } catch (e) {
      console.warn('[WS] ensureGoogleIdentityReady wait error:', e);
    }
    const user = auth.currentUser;
    const isGoogleUser = Boolean(user && !user.isAnonymous);
    const expectsGoogle = isGoogleUser || !this.getLocalPlayerId().startsWith('usr_');
    if (!expectsGoogle) return true;
    if (!isGoogleUser) return false;
    if (this.socket && this.socket.readyState === WebSocket.OPEN && !this.authSentOnThisSocket && !this.authConfirmedOnThisSocket) {
      this.scheduleTokenRetryOnSocket(this.socket, 0);
    }
    return true;
  }

  public async createRoom(
    hostName: string,
    settings: {
      fillWithBots: boolean;
      maxPlayers: number;
      baseBet: number;
      initialCapital: number;
      enableDoubleKora: boolean;
      enableUnder21: boolean;
      turnTimerSeconds?: number;
      isPublic?: boolean;
    },
    confirmLeaveCurrent?: boolean
  ): Promise<void> {
    await this.connect();
    const identityReady = await this.ensureGoogleIdentityReady();
    if (!identityReady) {
      this.notifyError('Ton compte Google n\'est pas encore reconnecté. Patiente quelques secondes puis réessaie.', 'GENERIC');
      return;
    }
    const playerId = this.getLocalPlayerId();

    const activeSanction = playerProfileService.getActiveSanction();

    this.pendingJoinCancelled = false;
    this.userExplicitlyLeft = false;
    this.forgottenRoomCode = null;
    this.forgetRoomIfFinishedOnJoin = false;
    this.lastAcceptedState = null;
    this.send({
      type: 'CREATE_ROOM',
      playerId,
      playerName: hostName,
      confirmLeaveCurrent,
      fairPlaySanction: activeSanction ? {
        type: activeSanction.type,
        reason: activeSanction.reason,
        expiresAt: activeSanction.expiresAt,
        active: activeSanction.active,
      } : undefined,
      settings,
    });
  }

  public async joinRoom(roomCode: string, playerName: string, confirmLeaveCurrent?: boolean): Promise<void> {
    await this.connect();
    this.pendingJoinCancelled = false;
    this.userExplicitlyLeft = false;
    this.forgottenRoomCode = null;
    this.forgetRoomIfFinishedOnJoin = false;
    const upperCode = roomCode.toUpperCase();
    if (this.lastAcceptedState && this.lastAcceptedState.roomId !== upperCode) {
      this.lastAcceptedState = null;
    }
    this.activeRoomCode = upperCode;
    setInRoomStatus(true);
    const playerId = this.getLocalPlayerId();
    try {
      localStorage.setItem('njambo_active_room_code', this.activeRoomCode);
    } catch (e) {
      // ignore
    }

    const activeSanction = playerProfileService.getActiveSanction();

    this.send({
      type: 'JOIN_ROOM',
      roomCode: this.activeRoomCode,
      playerId,
      playerName,
      confirmLeaveCurrent,
      fairPlaySanction: activeSanction ? {
        type: activeSanction.type,
        reason: activeSanction.reason,
        expiresAt: activeSanction.expiresAt,
        active: activeSanction.active,
      } : undefined,
    });
  }

  public setReady(isReady: boolean): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'SET_READY',
      roomCode: this.activeRoomCode,
      playerId,
      isReady,
    });
  }

  public startGame(): void {
    const roomCode = this.activeRoomCode || this.currentRoom?.id || localStorage.getItem('njambo_active_room_code') || '';
    if (!roomCode) {
      console.warn('[WS] Cannot start game: no active room code found');
      return;
    }
    this.activeRoomCode = roomCode;
    setInRoomStatus(true);
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'START_GAME',
      roomCode,
      playerId,
    });
  }

  public playCard(cardId: string): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'PLAY_CARD',
      roomCode: this.activeRoomCode,
      playerId,
      cardId,
    });
  }

  public readyForNextPartie(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'READY_NEXT_PARTIE',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public forceNextPartie(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'FORCE_NEXT_PARTIE',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public updateRoomSettings(settings: Partial<MultiplayerRoom>): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'UPDATE_SETTINGS',
      roomCode: this.activeRoomCode,
      playerId,
      settings: {
        fillWithBots: settings.fillWithBots ?? true,
        maxPlayers: settings.maxPlayers ?? 4,
        baseBet: settings.baseBet ?? 10,
        initialCapital: settings.initialCapital ?? 100,
        enableDoubleKora: settings.enableDoubleKora ?? true,
        enableUnder21: settings.enableUnder21 ?? true,
        turnTimerSeconds: settings.turnTimerSeconds,
      },
    });
  }

  public kickPlayer(targetPlayerId: string): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    if (!playerId) return;
    this.send({ type: 'KICK_PLAYER', roomCode: this.activeRoomCode, playerId, targetPlayerId });
  }

  public alertUnreadyPlayers(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'ALERT_UNREADY_PLAYERS',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public claimHost(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'CLAIM_HOST',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public voteBots(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'VOTE_BOTS',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public sendEmote(text: string, emoji?: string): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'SEND_EMOTE',
      roomCode: this.activeRoomCode,
      playerId,
      text,
      emoji,
    });
  }

  public foldRound(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'FOLD_ROUND',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public claimForfeitVictory(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'CLAIM_FORFEIT_VICTORY',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public triggerKoraHunterAlert(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'KORA_HUNTER_ALERT',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public dismissKoraHunterAlert(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'DISMISS_KORA_ALERT',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public proposeBetIncrease(proposedBet: number): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'PROPOSE_BET_INCREASE',
      roomCode: this.activeRoomCode,
      playerId,
      proposedBet,
    });
  }

  public respondBetIncrease(agree: boolean): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'RESPOND_BET_INCREASE',
      roomCode: this.activeRoomCode,
      playerId,
      agree,
    });
  }

  public cancelBetIncrease(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'CANCEL_BET_INCREASE',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public requestIntegration(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    const playerName = localStorage.getItem('njambo_player_name') || 'Joueur';
    const avatarSeed = localStorage.getItem('njambo_avatar_seed') || 'avatar_1';
    this.send({
      type: 'REQUEST_INTEGRATION',
      roomCode: this.activeRoomCode,
      playerId,
      playerName,
      avatarSeed,
    });
  }

  public respondIntegrationVote(agree: boolean): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'RESPOND_INTEGRATION_VOTE',
      roomCode: this.activeRoomCode,
      playerId,
      agree,
    });
  }

  public proposeCapacityExtension(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'PROPOSE_CAPACITY_EXTENSION',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public respondCapacityExtension(agree: boolean): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'RESPOND_CAPACITY_EXTENSION',
      roomCode: this.activeRoomCode,
      playerId,
      agree,
    });
  }

  public proposeEarlyClose(): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'PROPOSE_EARLY_CLOSE',
      roomCode: this.activeRoomCode,
      playerId,
    });
  }

  public respondEarlyClose(agree: boolean): void {
    if (!this.activeRoomCode) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'RESPOND_EARLY_CLOSE',
      roomCode: this.activeRoomCode,
      playerId,
      agree,
    });
  }

  /**
   * La manche de la table est terminée et le joueur revient après une absence : retour au menu, la table est
   * oubliée. Contrairement à leaveRoom(), userExplicitlyLeft n'est PAS armé, pour que la reconnexion et la
   * réparation d'identité restent actives. Le serveur libère le siège (LEAVE_ROOM). Ensuite, les mises à jour
   * tardives de cette table sont ignorées (forgottenRoomCode) jusqu'à ce que le joueur en rejoigne une.
   */
  private forgetFinishedRoom(knownRoomCode?: string): void {
    const roomCode =
      knownRoomCode ||
      this.activeRoomCode ||
      this.currentRoom?.id ||
      localStorage.getItem('njambo_active_room_code');
    if (!roomCode) return;
    this.forgottenRoomCode = roomCode;
    this.forgetRoomIfFinishedOnJoin = false;
    this.send({
      type: 'LEAVE_ROOM',
      roomCode,
      playerId: this.getLocalPlayerId(),
    });
    this.activeRoomCode = null;
    this.sessionRoomPlayerId = null;
    this.lastAcceptedState = null;
    this.pendingInRoomMessages = [];
    setInRoomStatus(false);
    this.currentRoom = null;
    try {
      localStorage.removeItem('njambo_active_room_code');
    } catch (e) {
      // ignore
    }
    this.notifyRoomUpdate(null);
  }

  public leaveRoom(): void {
    this.userExplicitlyLeft = true;
    if (this.activeRoomCode) {
      const playerId = this.getLocalPlayerId();
      this.send({
        type: 'LEAVE_ROOM',
        roomCode: this.activeRoomCode,
        playerId,
      });
      this.activeRoomCode = null;
      this.sessionRoomPlayerId = null;
      this.lastAcceptedState = null;
      setInRoomStatus(false);
      this.currentRoom = null;
      try {
        localStorage.removeItem('njambo_active_room_code');
        localStorage.removeItem('njambo_reconnect_token');
        sessionStorage.removeItem('njambo_reconnect_token');
      } catch (e) {
        // ignore
      }
      this.notifyRoomUpdate(null);
    }
  }

  public cancelPendingJoin(): void {
    this.pendingJoinCancelled = true;

    // Retire de la file les messages JOIN_ROOM, CREATE_ROOM et QUICK_MATCH_REQUEST en attente
    const isJoinOrCreate = (raw: string) => {
      try {
        const parsed = JSON.parse(raw);
        return (
          parsed.type === 'JOIN_ROOM' ||
          parsed.type === 'CREATE_ROOM' ||
          parsed.type === 'QUICK_MATCH_REQUEST' ||
          parsed.type === 'CASH_TABLE_OPEN'
        );
      } catch {
        return false;
      }
    };

    this.pendingMessages = this.pendingMessages.filter((msg) => !isJoinOrCreate(msg));
    this.pendingInRoomMessages = this.pendingInRoomMessages.filter((msg) => !isJoinOrCreate(msg));

    // Remet activeRoomCode à null s'il n'y a pas de salle confirmée, supprime njambo_active_room_code du stockage et appelle setInRoomStatus(false)
    if (!this.currentRoom) {
      this.activeRoomCode = null;
      this.sessionRoomPlayerId = null;
      this.lastAcceptedState = null;
      try {
        localStorage.removeItem('njambo_active_room_code');
      } catch (e) {
        // ignore
      }
      setInRoomStatus(false);
    }
  }

  /** Entrée à une table Kora Cash : le serveur vérifie le compte Google, les bornes et le solde, puis renvoie ROOM_JOINED. */
  public async openCashTable(
    request: { betLevel?: number; capacity?: number; buyIn: number; isPublic?: boolean; roomCode?: string },
    playerName: string,
    confirmLeaveCurrent?: boolean
  ): Promise<void> {
    await this.connect();
    const identityReady = await this.ensureGoogleIdentityReady();
    if (!identityReady) {
      this.notifyError('Ton compte Google n\'est pas encore reconnecté. Patiente quelques secondes puis réessaie.');
      return;
    }
    this.pendingJoinCancelled = false;
    this.userExplicitlyLeft = false;
    this.forgottenRoomCode = null;
    this.forgetRoomIfFinishedOnJoin = false;
    this.lastAcceptedState = null;
    this.send({
      type: 'CASH_TABLE_OPEN',
      playerId: this.getLocalPlayerId(),
      playerName,
      avatarSeed: localStorage.getItem('njambo_avatar_seed') || 'avatar_1',
      confirmLeaveCurrent,
      cashTable: request,
    } as any);
  }

  public rebuyCashTable(amount: number): void {
    this.send({ type: 'CASH_TABLE_REBUY', playerId: this.getLocalPlayerId(), cashAmount: amount } as any);
  }

  public ackPartieResults(resultIds: string[]): void {
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'ACK_PARTIE_RESULTS',
      playerId,
      resultIds,
    } as any);
  }

  private send(msg: ClientMessage): void {
    if (msg.clientVersion === undefined) {
      msg.clientVersion = APP_VERSION;
    }
    if (msg.protocolVersion === undefined) {
      msg.protocolVersion = 3;
    }
    if (!msg.reconnectToken) {
      const token = this.getReconnectToken();
      if (token) {
        msg.reconnectToken = token;
      }
    }
    if (msg.isGuest === undefined) {
      msg.isGuest = !auth.currentUser || auth.currentUser.isAnonymous;
      if (!msg.isGuest) {
        msg.authProvider = 'google';
      }
    }

    // Attach timestamp for queue pruning and latency estimation
    if (!msg.timestamp) {
      msg.timestamp = Date.now();
    }

    const raw = JSON.stringify(msg);
    const requiresAuthGating = Boolean(auth.currentUser && !auth.currentUser.isAnonymous);

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      if (requiresAuthGating && !this.authConfirmedOnThisSocket && msg.type !== 'AUTH') {
        console.log(`[WS] Authenticated Google user: socket open but auth unconfirmed, queueing ${msg.type} in pendingAuthMessages`);
        if (this.pendingAuthMessages.length >= 50) {
          this.pendingAuthMessages.shift();
        }
        this.pendingAuthMessages.push(raw);
      } else {
        this.socket.send(raw);
      }
    } else {
      console.log(`[WS] Socket not open (readyState: ${this.socket ? this.socket.readyState : 'null'}), queueing message: ${msg.type}`);
      // Hard cap queue size to 50 to prevent unbounded memory growth
      if (this.pendingMessages.length >= 50) {
        this.pendingMessages.shift();
      }
      this.pendingMessages.push(raw);
      this.connect();
    }
  }

  public async requestPublicRooms(): Promise<void> {
    await this.connect();
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'GET_PUBLIC_ROOMS',
      playerId,
    });
  }

  public async quickMatch(settings?: { baseBet?: number; initialCapital?: number }, confirmLeaveCurrent?: boolean): Promise<void> {
    await this.connect();
    this.pendingJoinCancelled = false;
    const playerId = this.getLocalPlayerId();
    const playerName = localStorage.getItem('njambo_player_name') || 'Joueur';
    const avatarSeed = localStorage.getItem('njambo_avatar_seed') || 'avatar_1';

    const activeSanction = playerProfileService.getActiveSanction();

    this.send({
      type: 'QUICK_MATCH_REQUEST',
      playerId,
      playerName,
      avatarSeed,
      confirmLeaveCurrent,
      fairPlaySanction: activeSanction ? {
        type: activeSanction.type,
        reason: activeSanction.reason,
        expiresAt: activeSanction.expiresAt,
        active: activeSanction.active,
      } : undefined,
      settings: {
        fillWithBots: true,
        maxPlayers: 4,
        baseBet: settings?.baseBet || 10,
        initialCapital: settings?.initialCapital || 100,
        enableDoubleKora: true,
        enableUnder21: true,
        isPublic: true,
      },
    });
  }

  public async sendDirectInvite(targetPlayerId: string, roomCode: string): Promise<void> {
    await this.connect();
    const playerId = this.getLocalPlayerId();
    const playerName = localStorage.getItem('njambo_player_name') || 'Ami';
    const avatarSeed = localStorage.getItem('njambo_avatar_seed') || 'host';

    this.send({
      type: 'SEND_DIRECT_INVITE',
      playerId,
      playerName,
      avatarSeed,
      targetPlayerId,
      roomCode,
    });
  }

  public respondDirectInvite(inviteId: string, agree: boolean, confirmLeaveCurrent?: boolean): void {
    const playerId = this.getLocalPlayerId();
    const playerName = localStorage.getItem('njambo_player_name') || 'Joueur';
    const avatarSeed = localStorage.getItem('njambo_avatar_seed') || 'avatar_1';

    this.send({
      type: 'RESPOND_DIRECT_INVITE',
      playerId,
      playerName,
      avatarSeed,
      inviteId,
      agree,
      confirmLeaveCurrent,
    });
  }

  public isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  public getSocketReadyState(): number {
    return this.socket ? this.socket.readyState : WebSocket.CLOSED;
  }

  public getActiveRoomCode(): string | null {
    return this.activeRoomCode || this.currentRoom?.id || null;
  }

  public getLastPingLatencyMs(): number | null {
    return this.lastPingLatencyMs;
  }

  public getLastServerError(): { code: string; message: string; timestamp: number } | null {
    return this.lastServerError;
  }

  public triggerPing(): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendPresence(true);
    }
  }

  public onPublicRooms(listener: PublicRoomsListener): () => void {
    this.publicRoomsListeners.add(listener);
    return () => {
      this.publicRoomsListeners.delete(listener);
    };
  }

  public onDirectInvite(listener: DirectInviteListener): () => void {
    this.directInviteListeners.add(listener);
    return () => {
      this.directInviteListeners.delete(listener);
    };
  }

  public onInviteFeedback(listener: InviteFeedbackListener): () => void {
    this.inviteFeedbackListeners.add(listener);
    return () => {
      this.inviteFeedbackListeners.delete(listener);
    };
  }

  public getFriendsPresence(friendUserIds: string[]): void {
    if (!friendUserIds || friendUserIds.length === 0) return;
    const playerId = this.getLocalPlayerId();
    this.send({
      type: 'GET_FRIENDS_PRESENCE',
      playerId,
      friendUserIds,
    });
  }

  /** Demande la liste des joueurs Google en ligne et visibles (la réponse arrive par onOnlinePlayers). */
  public getOnlinePlayers(): void {
    this.send({ type: 'GET_ONLINE_PLAYERS', playerId: this.getLocalPlayerId() });
  }

  /** Demande les tables ouvertes : gratuites ou niveaux Kora Cash (la réponse arrive par onOpenTables). */
  public getOpenTables(mode: 'FREE' | 'CASH'): void {
    this.send({ type: 'GET_OPEN_TABLES', playerId: this.getLocalPlayerId(), openTablesMode: mode });
  }

  /** Clic sur une table d'ami : le serveur revérifie puis donne le code par onOpenTableTarget. */
  public resolveOpenTable(tableRef: string): void {
    this.send({ type: 'RESOLVE_OPEN_TABLE', playerId: this.getLocalPlayerId(), tableRef });
  }

  public onOpenTables(listener: OpenTablesListener): () => void {
    this.openTablesListeners.add(listener);
    return () => {
      this.openTablesListeners.delete(listener);
    };
  }

  public onOpenTableTarget(listener: OpenTableTargetListener): () => void {
    this.openTableTargetListeners.add(listener);
    return () => {
      this.openTableTargetListeners.delete(listener);
    };
  }

  /** Demande les appels « je cherche une partie » visibles (la réponse arrive par onSearchCalls). */
  public getSearchCalls(): void {
    this.send({ type: 'GET_SEARCH_CALLS', playerId: this.getLocalPlayerId() });
  }

  public startSearch(mode: SearchMode): void {
    this.send({
      type: 'START_SEARCH',
      playerId: this.getLocalPlayerId(),
      playerName: localStorage.getItem('njambo_player_name') || 'Joueur',
      avatarSeed: localStorage.getItem('njambo_avatar_seed') || 'avatar_1',
      searchMode: mode,
    });
  }

  public stopSearch(): void {
    this.send({ type: 'STOP_SEARCH', playerId: this.getLocalPlayerId() });
  }

  /** « Partant » : rejoint l'appelant (réponse par onOpenTableTarget) ou le prévient. */
  public replySearch(targetPlayerId: string): void {
    this.send({
      type: 'REPLY_SEARCH',
      playerId: this.getLocalPlayerId(),
      playerName: localStorage.getItem('njambo_player_name') || 'Joueur',
      avatarSeed: localStorage.getItem('njambo_avatar_seed') || 'avatar_1',
      targetPlayerId,
    });
  }

  public getLastSearchCalls(): SearchCallsSnapshot {
    return this.lastSearchCalls;
  }

  public onSearchCalls(listener: SearchCallsListener): () => void {
    this.searchCallsListeners.add(listener);
    return () => {
      this.searchCallsListeners.delete(listener);
    };
  }

  /** Demande les rendez-vous visibles (la réponse arrive par onAppointments). */
  public getAppointments(): void {
    this.send({ type: 'GET_APPOINTMENTS', playerId: this.getLocalPlayerId() });
  }

  public createAppointment(input: { mode: SearchMode; startsAt: number; inviteeIds: string[]; openToAlerts: boolean }): void {
    this.send({
      type: 'CREATE_APPOINTMENT',
      playerId: this.getLocalPlayerId(),
      playerName: localStorage.getItem('njambo_player_name') || 'Joueur',
      avatarSeed: localStorage.getItem('njambo_avatar_seed') || 'avatar_1',
      searchMode: input.mode,
      startsAt: input.startsAt,
      inviteeIds: input.inviteeIds,
      openToAlerts: input.openToAlerts,
    });
  }

  public respondAppointment(appointmentId: string, answer: 'YES' | 'NO'): void {
    this.send({
      type: 'RESPOND_APPOINTMENT',
      playerId: this.getLocalPlayerId(),
      playerName: localStorage.getItem('njambo_player_name') || 'Joueur',
      avatarSeed: localStorage.getItem('njambo_avatar_seed') || 'avatar_1',
      appointmentId,
      answer,
    });
  }

  public cancelAppointment(appointmentId: string): void {
    this.send({ type: 'CANCEL_APPOINTMENT', playerId: this.getLocalPlayerId(), appointmentId });
  }

  public getLastAppointments(): AppointmentEntry[] {
    return this.lastAppointments;
  }

  public onAppointments(listener: AppointmentsListener): () => void {
    this.appointmentsListeners.add(listener);
    return () => {
      this.appointmentsListeners.delete(listener);
    };
  }

  public getPresenceSettings(): void {
    this.send({ type: 'GET_PRESENCE_SETTINGS', playerId: this.getLocalPlayerId() });
  }

  public setPresenceSettings(patch: Partial<PresenceSettings>): void {
    this.send({ type: 'SET_PRESENCE_SETTINGS', playerId: this.getLocalPlayerId(), presenceSettings: patch });
  }

  public onOnlinePlayers(listener: OnlinePlayersListener): () => void {
    this.onlinePlayersListeners.add(listener);
    return () => {
      this.onlinePlayersListeners.delete(listener);
    };
  }

  public onPresenceSettings(listener: PresenceSettingsListener): () => void {
    this.presenceSettingsListeners.add(listener);
    return () => {
      this.presenceSettingsListeners.delete(listener);
    };
  }

  public onFriendsPresence(listener: FriendsPresenceListener): () => void {
    this.friendsPresenceListeners.add(listener);
    return () => {
      this.friendsPresenceListeners.delete(listener);
    };
  }

  public onQuickMatchResult(listener: QuickMatchResultListener): () => void {
    this.quickMatchResultListeners.add(listener);
    return () => {
      this.quickMatchResultListeners.delete(listener);
    };
  }

  public onRoomUpdate(listener: RoomUpdateListener): () => void {
    this.roomUpdateListeners.add(listener);
    if (this.currentRoom) {
      listener(this.currentRoom);
    }
    return () => {
      this.roomUpdateListeners.delete(listener);
    };
  }

  public onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  public onEmote(listener: EmoteListener): () => void {
    this.emoteListeners.add(listener);
    return () => {
      this.emoteListeners.delete(listener);
    };
  }

  public onPartieResults(listener: PartieResultsListener): () => void {
    this.partieResultsListeners.add(listener);
    return () => {
      this.partieResultsListeners.delete(listener);
    };
  }

  public onLobbyAlert(listener: LobbyAlertListener): () => void {
    this.lobbyAlertListeners.add(listener);
    return () => {
      this.lobbyAlertListeners.delete(listener);
    };
  }

  public onConnectionStateChange(listener: ConnectionStateListener): () => void {
    this.connectionStateListeners.add(listener);
    listener(this.isConnected());
    return () => {
      this.connectionStateListeners.delete(listener);
    };
  }

  public onServerNotification(listener: (text: string) => void): () => void {
    this.serverNotificationListeners.add(listener);
    return () => {
      this.serverNotificationListeners.delete(listener);
    };
  }

  public onAdminMessage(listener: AdminMessageListener): () => void {
    this.adminMessageListeners.add(listener);
    return () => {
      this.adminMessageListeners.delete(listener);
    };
  }

  /** Kora Cash : le serveur signale (sans montant) que le solde du joueur a changé ; le listener relit le solde par l'API sécurisée. */
  public onCashWalletChanged(listener: () => void): () => void {
    this.cashWalletListeners.add(listener);
    return () => {
      this.cashWalletListeners.delete(listener);
    };
  }

  public onVersionStatus(listener: VersionStatusListener): () => void {
    this.versionStatusListeners.add(listener);
    return () => {
      this.versionStatusListeners.delete(listener);
    };
  }

  public onOfflineQueueFlushed(listener: OfflineQueueListener): () => void {
    this.offlineQueueListeners.add(listener);
    return () => {
      this.offlineQueueListeners.delete(listener);
    };
  }

  private notifyConnectionState(connected: boolean): void {
    this.connectionStateListeners.forEach((l) => l(connected));
  }

  private notifyRoomUpdate(room: MultiplayerRoom | null): void {
    this.roomUpdateListeners.forEach((l) => l(room));
  }

  private notifyError(error: string, errorCode?: string, activeGameRoomCode?: string): void {
    this.errorListeners.forEach((l) => l(error, errorCode, activeGameRoomCode));
  }

  private notifyEmote(emote: EmoteMessage): void {
    this.emoteListeners.forEach((l) => l(emote));
  }

  private notifyLobbyAlert(message: string): void {
    this.lobbyAlertListeners.forEach((l) => l(message));
  }
}

export const wsService = new WebSocketService();
export const webSocketService = wsService;
export const getServerTime = () => wsService.getServerTime();
