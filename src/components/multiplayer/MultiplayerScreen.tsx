import React, { useState, useEffect, useMemo, useRef } from 'react';
import { getPublicParamNumber } from '../../services/publicConfig';
import { useVisibleInterval } from '../../hooks/useVisibleInterval';
import {
  Users,
  Globe,
  Copy,
  Check,
  AlertTriangle,
  X,
  Settings,
  QrCode,
  MessageCircle,
  Zap,
} from 'lucide-react';
import { motion } from 'motion/react';
import {
  MultiplayerRoom,
  PublicRoomSummary,
  GameInvitation,
} from '../../types';
import { triggerHaptic } from '../../utils/sound';
import { getLocalPlayerName } from '../../services/identity';
import { FriendService } from '../../services/friendService';
import { notificationNavigation } from '../../services/notificationNavigation';
import { webSocketService } from '../../services/websocketService';
import { isTestEnvironment } from '../../utils/envUtils';
import { PlayerAvatar } from '../profile/PlayerAvatar';
import { RoomFilterBottomSheet, AdvancedRoomFilters } from './RoomFilterBottomSheet';
import { TableQrSheet } from './TableQrSheet';
import { getPersistentItem, setPersistentItem } from '../../utils/storageUtils';
import {
  LAST_TABLE_STORAGE_KEY, parseLastTable, serializeLastTable, pickTeammates, mergeLastTable,
  LAST_CASH_TABLE_STORAGE_KEY, parseLastCashTable, serializeLastCashTable,
  type LastTable, type LastTableSettings,
} from '../../utils/lastTable';
import { setPendingTableInvite, takePendingTableInvite } from '../../utils/pendingTableInvite';
import { getPwaShareBase } from '../../utils/pwaLinks';
import { buildCashInviteText, buildCashInviteUrl, buildCashInviteWhatsAppUrl } from '../../utils/cashInvite';
import { JoinProgressIndicator } from './JoinProgressIndicator';
import { MultiplayerLobbyView } from './MultiplayerLobbyView';
import { MultiplayerPlayTab } from './MultiplayerPlayTab';
import { MultiplayerRoomsTab } from './MultiplayerRoomsTab';
import { MultiplayerHubModals } from './MultiplayerHubModals';
import { usePlayerProfile } from '../../context/PlayerProfileContext';
import { useInvitations } from '../../context/InvitationsContext';
import { useFriendsHub } from '../../hooks/useFriendsHub';
import { useFriendChallenges } from '../../hooks/useFriendChallenges';
import { FriendsPanel } from '../social/FriendsPanel';
import { ActiveGameConflictModal, AuthRequirementModal } from '../social/HubDialogs';
import { NativeScreenHeader } from '../common/NativeScreenHeader';
import { NativeSegmentedNav, SegmentTab } from '../common/NativeSegmentedNav';
import { useBackLayer } from '../../hooks/useBackLayer';

export type MultiplayerTab = 'play' | 'rooms' | 'social';
export type QuickPillarFilter = 'ALL' | 'ONLY_HUMANS' | 'READY_TO_PLAY';

export interface MultiplayerScreenProps {
  isOpen: boolean;
  onClose: () => void;
  sourceScreen?: 'HOME' | 'GAME';
  soundEnabled?: boolean;
  onToggleSound?: () => void;
  // Room state
  room: MultiplayerRoom | null;
  localPlayerId: string;
  errorMessage?: string | null;
  // Hub actions
  onCreateRoom: (settings: {
    playerName: string;
    fillWithBots: boolean;
    maxPlayers?: number;
    baseBet: number;
    initialCapital: number;
    enableDoubleKora: boolean;
    enableUnder21: boolean;
    turnTimerSeconds?: number;
    afkAction?: 'auto_play' | 'replace_bot';
    isPublic?: boolean;
  }, confirmLeaveCurrent?: boolean) => Promise<{ success: boolean; error?: string; errorCode?: string; activeGameRoomCode?: string } | void>;
  onJoinRoom: (roomCode: string, playerName: string, confirmLeaveCurrent?: boolean) => Promise<{ success: boolean; error?: string; errorCode?: string; activeGameRoomCode?: string }>;
  onQuickMatch: (settings?: { baseBet?: number; initialCapital?: number }, confirmLeaveCurrent?: boolean) => Promise<{ success: boolean; error?: string; errorCode?: string; activeGameRoomCode?: string }>;
  /** Centre social ouvert : l'onglet « Amis » vit dans la page Social, il disparaît ici. */
  hideFriendsTab?: boolean;
  /** Invitation à une table Kora Cash acceptée : ouvre la page d'invitation Cash de cette table. */
  onOpenCashInvite?: (roomCode: string) => void;
  // Lobby actions
  onStartGame: () => Promise<void>;
  onToggleReady?: (isReady: boolean) => void;
  onToggleFillWithBots: (enabled: boolean) => Promise<void>;
  onUpdateSettings?: (settings: Partial<MultiplayerRoom>) => Promise<void>;
  onAlertUnreadyPlayers?: () => Promise<void>;
  onVoteStartWithBots?: () => Promise<void>;
  onClaimHost?: () => Promise<boolean>;
  onLeaveRoom: () => Promise<void>;
  onKickPlayer?: (playerId: string) => Promise<void>;
  onOpenAccountSettings?: () => void;
}

export const MultiplayerScreen: React.FC<MultiplayerScreenProps> = ({
  isOpen,
  onClose,
  sourceScreen = 'HOME',
  soundEnabled = true,
  onToggleSound,
  onOpenAccountSettings,
  room,
  localPlayerId,
  errorMessage,
  onCreateRoom,
  onJoinRoom,
  onQuickMatch,
  onStartGame,
  onToggleReady,
  onToggleFillWithBots,
  onUpdateSettings,
  onAlertUnreadyPlayers,
  onVoteStartWithBots,
  onClaimHost,
  onLeaveRoom,
  onKickPlayer,
  onOpenCashInvite,
  hideFriendsTab = false,
}) => {
  // 3-Pillar Navigation Tabs (Zero horizontal scroll)
  const [activeTab, setActiveTab] = useState<MultiplayerTab>('play');

  // Rend le bouton "Remplir avec des bots" plus visible dès que l'attente dépasse botFillReminderSeconds
  // (même seuil que la relance côté serveur), pour qu'un hôte qui ne remarquerait pas le bouton au premier
  // coup d'œil finisse par le voir.
  const [isLongWait, setIsLongWait] = useState(false);
  useVisibleInterval(() => {
    if (!room?.createdAt || room.fillWithBots) {
      if (isLongWait) setIsLongWait(false);
      return;
    }
    const reminderMs = getPublicParamNumber('botFillReminderSeconds') * 1000;
    setIsLongWait(Date.now() - room.createdAt >= reminderMs);
  }, 3000);

  // Active game conflict state (Confirmation dialog when trying to join/create during an active match)
  const [activeGameConflict, setActiveGameConflict] = useState<{
    activeRoomCode: string;
    message?: string;
    onConfirmLeaveAndProceed: () => Promise<void>;
  } | null>(null);

  // Profile & Auth Status
  const { isLoggedIn, loginWithGoogle, profile, activeSanction } = usePlayerProfile();
  const [showAuthRequirementModal, setShowAuthRequirementModal] = useState<boolean>(false);
  const [authRequirementReason, setAuthRequirementReason] = useState<string>('');
  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(false);

  const handleGoogleSignIn = async () => {
    setIsAuthLoading(true);
    try {
      const outcome = await loginWithGoogle();
      if (outcome.ok) {
        setShowAuthRequirementModal(false);
        setHubSuccessMsg("Compte Google connecté.");
        triggerHaptic('success');
      } else if (outcome.ok === false && outcome.message) {
        setHubErrorMsg(outcome.message);
        triggerHaptic('heavy');
      }
    } catch (err: any) {
      setHubErrorMsg(err?.message || "La connexion Google a échoué. Réessaie.");
      triggerHaptic('heavy');
    } finally {
      setIsAuthLoading(false);
    }
  };

  // Dedicated Modals
  const [showJoinCodeModal, setShowJoinCodeModal] = useState<boolean>(false);
  const [showCreateModal, setShowCreateModal] = useState<boolean>(false);
  const [showAddFriendModal, setShowAddFriendModal] = useState<boolean>(false);
  const [showFilterBottomSheet, setShowFilterBottomSheet] = useState<boolean>(false);
  const [showQrModal, setShowQrModal] = useState<boolean>(false);
  const [showTableQr, setShowTableQr] = useState<boolean>(false);
  // « Nouvelle table comme la dernière fois » : mémoire locale, feuille de confirmation, invitations à lancer à l'arrivée de la salle.
  const [lastTable, setLastTable] = useState<LastTable | null>(() => parseLastTable(getPersistentItem(LAST_TABLE_STORAGE_KEY)));
  const [showQuickTable, setShowQuickTable] = useState<boolean>(false);
  const [quickUnticked, setQuickUnticked] = useState<string[]>([]);

  // Player identity & Code Input
  // Le pseudo se modifie uniquement dans le profil : c'est le même à table, au Palmarès et sur tous les appareils.
  const playerName = profile?.displayName || getLocalPlayerName();
  const [roomCodeInput, setRoomCodeInput] = useState<string>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return (params.get('room') || params.get('join') || '').toUpperCase();
    } catch {
      return '';
    }
  });

  // Creation options
  const [isPublicRoom, setIsPublicRoom] = useState<boolean>(true);
  const [maxPlayers, setMaxPlayers] = useState<number>(2); // Default to 2 players (1vs1)
  const [fillWithBots, setFillWithBots] = useState<boolean>(false); // Default: wait for humans unless toggled
  const [baseBet, setBaseBet] = useState<number>(10);
  const [initialCapital, setInitialCapital] = useState<number>(100);
  const [turnTimerSeconds, setTurnTimerSeconds] = useState<number>(() => getPublicParamNumber('turnTimerSeconds'));
  const [enableDoubleKora, setEnableDoubleKora] = useState<boolean>(true);
  const [enableUnder21, setEnableUnder21] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [hubErrorMsg, setHubErrorMsg] = useState<string | null>(null);
  const [hubSuccessMsg, setHubSuccessMsg] = useState<string | null>(null);

  // Progressive waiting state for join, create, and quick match (0-10s, 10-30s, 30-60s)
  const [joinWaitAction, setJoinWaitAction] = useState<{
    type: 'join' | 'create' | 'quickmatch';
    elapsedSeconds: number;
    roomCode?: string;
  } | null>(null);

  useEffect(() => {
    if (!joinWaitAction) return;
    // delay-ok: cadence d'un compteur de secondes affiché (une seconde reste une seconde), pas un délai de jeu
    const interval = setInterval(() => {
      setJoinWaitAction((prev) => (prev ? { ...prev, elapsedSeconds: prev.elapsedSeconds + 1 } : null));
    }, 1000);
    return () => clearInterval(interval);
  }, [joinWaitAction?.type]);

  const handleCancelPendingAction = () => {
    webSocketService.cancelPendingJoin();
    if (quickMatchIntervalRef.current) {
      clearInterval(quickMatchIntervalRef.current);
      quickMatchIntervalRef.current = null;
    }
    setJoinWaitAction(null);
    setIsLoading(false);
    setIsQuickMatching(false);
    triggerHaptic('light');
  };

  // Server live connection status
  const [isConnected, setIsConnected] = useState<boolean>(() => webSocketService.isConnected());

  // Quick match state
  const [quickMatchBet, setQuickMatchBet] = useState<number>(10);
  const [isQuickMatching, setIsQuickMatching] = useState<boolean>(false);
  const [quickMatchTimer, setQuickMatchTimer] = useState<number>(3);
  const quickMatchIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Live public rooms & search filters
  const [publicRooms, setPublicRooms] = useState<PublicRoomSummary[]>([]);
  const [isRefreshingRooms, setIsRefreshingRooms] = useState<boolean>(false);
  const [quickFilter, setQuickFilter] = useState<QuickPillarFilter>('ALL');
  const [advancedFilters, setAdvancedFilters] = useState<AdvancedRoomFilters>({
    betLevel: 'ALL',
    playerCapacity: 'ALL',
    requireDoubleKora: false,
    requireUnder21: false,
  });

  // Social & Contacts

  // Navigation depuis la cloche des notifications : ouvre directement le bon onglet (sans action automatique)
  useEffect(() => {
    const applyNotificationTarget = () => {
      const target = notificationNavigation.consume();
      if (!target) return;
      if (hideFriendsTab && target.tab === 'social') return;
      setActiveTab(target.tab);
      if (target.friendSubTab) setFriendSubTab(target.friendSubTab);
    };
    if (isOpen) applyNotificationTarget();
    return notificationNavigation.subscribe(() => {
      if (isOpen) applyNotificationTarget();
    });
  }, [isOpen]);
  const { incomingInvitations, acceptInvitation, declineInvitation } = useInvitations();
  const friendsHub = useFriendsHub({
    isOpen, room, activeTab, isLoggedIn, profile, incomingInvitations, declineInvitation,
    setHubSuccessMsg, setHubErrorMsg, setAuthRequirementReason, setShowAuthRequirementModal, setShowAddFriendModal,
  });
  const {
    localContacts, setLocalContacts, recentPlayers, setRecentPlayers, cloudFriends,
    friendSubTab, setFriendSubTab, friendsPresenceMap,
    newFriendInput, setNewFriendInput, isSearchingFriends, friendSearchResults, setFriendSearchResults,
    friendActionPendingMap, setFriendActionPendingMap, friendAcceptedToast, setFriendAcceptedToast,
    selectedH2HOpponent, setSelectedH2HOpponent,
    acceptedFriends, pendingReceivedRequests, pendingSentRequests, onlineFriendIds,
    handleAcceptFriendRequest, handleDeclineFriendRequest, handleCancelSentRequest, handleRemoveFriend,
    handleBlockPlayer, handleSearchFriend, handleSendFriendRequest, handleAddFriendLegacyFallback,
  } = friendsHub;
  // Lobby states
  const [copied, setCopied] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);
  const [isStarting, setIsStarting] = useState<boolean>(false);
  const [graceSecondsLeft, setGraceSecondsLeft] = useState<number | null>(null);

  // Sync host transfer inactivity / disconnect grace timer
  useEffect(() => {
    const targetExpiresAt =
      room?.hostTransferGraceExpiresAt ||
      room?.players?.find((p) => p.isHost || p.id === room?.hostId)?.disconnectGraceExpiresAt;

    if (!targetExpiresAt) {
      setGraceSecondsLeft(null);
      return;
    }

    const updateGrace = () => {
      const target =
        room?.hostTransferGraceExpiresAt ||
        room?.players?.find((p) => p.isHost || p.id === room?.hostId)?.disconnectGraceExpiresAt;
      if (!target) {
        setGraceSecondsLeft(null);
        return;
      }
      const diff = Math.max(0, Math.ceil((target - webSocketService.getServerTime()) / 1000));
      setGraceSecondsLeft(diff);
    };

    updateGrace();
    // delay-ok: rafraîchissement visuel du compte à rebours de transfert d'hôte (la grâce, elle, est réglable : hostGraceSeconds)
    const interval = setInterval(updateGrace, 500);
    return () => clearInterval(interval);
  }, [room?.hostTransferGraceExpiresAt, room?.players, room?.hostId]);

  const [autoStartSecondsLeft, setAutoStartSecondsLeft] = useState<number | null>(null);

  // Sync public room auto-start countdown timer
  useEffect(() => {
    if (!room?.autoStartCountdownAt) {
      setAutoStartSecondsLeft(null);
      return;
    }

    const updateAutoStart = () => {
      const diff = Math.max(0, Math.ceil((room.autoStartCountdownAt! - webSocketService.getServerTime()) / 1000));
      setAutoStartSecondsLeft(diff);
    };

    updateAutoStart();
    const interval = setInterval(updateAutoStart, 250);
    return () => clearInterval(interval);
  }, [room?.autoStartCountdownAt]);

  // Check socket connection status periodically
  useEffect(() => {
    if (!isOpen) return;
    // delay-ok: rafraîchissement visuel de l'indicateur de connexion (lecture d'un état local, aucun appel réseau)
    const interval = setInterval(() => {
      setIsConnected(webSocketService.isConnected());
    }, 2000);
    return () => clearInterval(interval);
  }, [isOpen]);

  // Keyboard navigation (Escape to safely go back or close modals)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        if (showAuthRequirementModal) {
          setShowAuthRequirementModal(false);
        } else if (showJoinCodeModal) {
          setShowJoinCodeModal(false);
        } else if (showCreateModal) {
          setShowCreateModal(false);
        } else if (showAddFriendModal) {
          setShowAddFriendModal(false);
        } else if (showFilterBottomSheet) {
          setShowFilterBottomSheet(false);
        } else if (showQrModal) {
          setShowQrModal(false);
        } else {
          handleBack();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isOpen,
    room,
    sourceScreen,
    showAuthRequirementModal,
    showJoinCodeModal,
    showCreateModal,
    showAddFriendModal,
    showFilterBottomSheet,
    showQrModal,
  ]);

  // Sync incoming server error message
  useEffect(() => {
    if (errorMessage) {
      setHubErrorMsg(errorMessage);
    }
  }, [errorMessage]);

  // Load and subscribe to public rooms and invitations
  useEffect(() => {
    if (!isOpen) return;

    refreshPublicRooms();

    const unsubPublic = webSocketService.onPublicRooms((rooms) => {
      setPublicRooms(rooms);
      setIsRefreshingRooms(false);
    });

    // Sync URL param if present (e.g. ?room=CODE or ?join=CODE). Pas en mode intégré : le salon d'attente n'y existe pas.
    try {
      const params = new URLSearchParams(window.location.search);
      const roomParam = params.get('room') || params.get('join');
      const fromParam = params.get('from');
      const friendCodeParam = params.get('friendCode');
      const friendNameParam = params.get('friendName');

      if (friendCodeParam && friendNameParam) {
        FriendService.addLocalContact({
          id: 'usr_' + friendCodeParam.replace('#NK-', ''),
          name: friendNameParam,
          avatarSeed: 'avatar_1',
        });
        setLocalContacts(FriendService.getLocalContacts());
        setHubSuccessMsg(`Contact ${friendNameParam} ajouté.`);
      }

      if (roomParam && !room) {
        setRoomCodeInput(roomParam.toUpperCase());
        setShowJoinCodeModal(true);
      }
    } catch (e) {
      console.error('URL parse error:', e);
    }

    return () => {
      unsubPublic();
    };
  }, [isOpen, room]);

  const refreshPublicRooms = () => {
    setIsRefreshingRooms(true);
    webSocketService.requestPublicRooms().catch(() => {
      setIsRefreshingRooms(false);
    });
  };

  // Quick Match with 3s countdown & bot fallback
  const handleStartQuickMatch = () => {
    if (activeSanction && activeSanction.active) {
      if (activeSanction.type === 'TEMP_BAN' || activeSanction.type === 'PERM_BAN') {
        setHubErrorMsg(`🚫 Sanction Fair-Play active (${activeSanction.type}) : ${activeSanction.reason}`);
        triggerHaptic('heavy');
        return;
      }
    }

    if (!playerName.trim()) {
      setHubErrorMsg('Renseigne ton pseudo de joueur.');
      return;
    }
    setHubErrorMsg(null);
    setIsQuickMatching(true);
    setQuickMatchTimer(3);
    triggerHaptic('medium');

    if (quickMatchIntervalRef.current) {
      clearInterval(quickMatchIntervalRef.current);
    }

    let remaining = 3;
    // delay-ok: cadence d'un compte à rebours affiché à la seconde avant la Partie rapide, pas un délai de jeu
    quickMatchIntervalRef.current = setInterval(async () => {
      remaining -= 1;
      setQuickMatchTimer(remaining);

      if (remaining <= 0) {
        if (quickMatchIntervalRef.current) clearInterval(quickMatchIntervalRef.current);
        // Execute quick match on server with automatic bot fallback
        setJoinWaitAction({ type: 'quickmatch', elapsedSeconds: 0 });
        try {
          const res = await onQuickMatch({
            baseBet: quickMatchBet,
            initialCapital: 100,
          });
          if (!res.success) {
            if (res.errorCode === 'ACTIVE_GAME_IN_PROGRESS' && res.activeGameRoomCode) {
              setActiveGameConflict({
                activeRoomCode: res.activeGameRoomCode,
                message: res.error,
                onConfirmLeaveAndProceed: async () => {
                  setActiveGameConflict(null);
                  setIsLoading(true);
                  setJoinWaitAction({ type: 'quickmatch', elapsedSeconds: 0 });
                  try {
                    const retryRes = await onQuickMatch({
                      baseBet: quickMatchBet,
                      initialCapital: 100,
                    }, true);
                    if (!retryRes.success) {
                      setHubErrorMsg(retryRes.error || 'La recherche n\'a pas abouti. Réessaie.');
                    }
                  } finally {
                    setIsLoading(false);
                    setJoinWaitAction(null);
                  }
                },
              });
              return;
            }
            setHubErrorMsg(res.error || 'La recherche n\'a pas abouti. Réessaie.');
          }
        } catch (err: any) {
          setHubErrorMsg(err?.message || 'La recherche n\'a pas abouti. Réessaie.');
        } finally {
          setIsQuickMatching(false);
          setJoinWaitAction(null);
        }
      }
    }, 1000);
  };

  const handleCancelQuickMatch = () => {
    handleCancelPendingAction();
  };

  const handleCreate = async (confirmLeaveCurrent?: boolean, override?: LastTableSettings, inviteIds?: string[]) => {
    // Fair-play check: table creation restriction
    if (activeSanction && activeSanction.active) {
      if (
        activeSanction.type === 'RESTRICT_CREATE_ROOM' ||
        activeSanction.type === 'TEMP_BAN' ||
        activeSanction.type === 'PERM_BAN'
      ) {
        setHubErrorMsg(`🚫 Création restreinte par le Fair-Play (${activeSanction.type}) : ${activeSanction.reason}`);
        triggerHaptic('heavy');
        return;
      }
    }

    if (!playerName.trim()) {
      setHubErrorMsg('Entre ton pseudo de joueur.');
      return;
    }
    if (playerName.trim().toLowerCase() === 'katika') {
      setHubErrorMsg("Le pseudonyme 'Katika' est réservé à l'administration.");
      return;
    }

    // Creator Policy: Private tables require Google login
    const cfg: LastTableSettings = override ?? { isPublic: isPublicRoom, fillWithBots, maxPlayers, baseBet, initialCapital, turnTimerSeconds, enableDoubleKora, enableUnder21 };
    if (!cfg.isPublic && !isLoggedIn) {
      setAuthRequirementReason("Connecte-toi avec Google pour créer une table privée.");
      setShowAuthRequirementModal(true);
      return;
    }

    setHubErrorMsg(null);
    setIsLoading(true);
    setJoinWaitAction({ type: 'create', elapsedSeconds: 0 });
    try {
      const res = await onCreateRoom({
        playerName: playerName.trim(),
        fillWithBots: cfg.fillWithBots,
        maxPlayers: cfg.maxPlayers,
        baseBet: cfg.baseBet,
        initialCapital: cfg.initialCapital,
        turnTimerSeconds: cfg.turnTimerSeconds,
        enableDoubleKora: cfg.enableDoubleKora,
        enableUnder21: cfg.enableUnder21,
        isPublic: cfg.isPublic,
      }, confirmLeaveCurrent);
      if (res && !res.success) {
        if (res.errorCode === 'ACTIVE_GAME_IN_PROGRESS' && res.activeGameRoomCode) {
          setActiveGameConflict({
            activeRoomCode: res.activeGameRoomCode,
            message: res.error,
            onConfirmLeaveAndProceed: async () => {
              await handleCreate(true, override, inviteIds);
            },
          });
          return;
        }
        throw new Error(res.error || 'La table n\'a pas pu être créée. Réessaie.');
      }
      setShowCreateModal(false);
      setShowQuickTable(false);
      setActiveGameConflict(null);
      const next = mergeLastTable(lastTable, cfg, null);
      setLastTable(next);
      setPersistentItem(LAST_TABLE_STORAGE_KEY, serializeLastTable(next));
      if (inviteIds) setPendingTableInvite(inviteIds);
    } catch (err: any) {
      const errorMsg = err.message || 'La table n\'a pas pu être créée. Réessaie.';
      if (errorMsg.includes('Connexion Google requise')) {
        setAuthRequirementReason(errorMsg);
        setShowAuthRequirementModal(true);
      }
      setHubErrorMsg(errorMsg);
    } finally {
      setIsLoading(false);
      setJoinWaitAction(null);
    }
  };

  const handleJoin = async (codeToJoin?: string, confirmLeaveCurrent?: boolean) => {
    // Fair-play check: banned players cannot join tables
    if (activeSanction && activeSanction.active) {
      if (activeSanction.type === 'TEMP_BAN' || activeSanction.type === 'PERM_BAN') {
        setHubErrorMsg(`🚫 Accès restreint par le Fair-Play (${activeSanction.type}) : ${activeSanction.reason}`);
        triggerHaptic('heavy');
        return;
      }
    }

    const code = (codeToJoin || roomCodeInput).trim().toUpperCase();
    if (!playerName.trim()) {
      setHubErrorMsg('Entre ton pseudo de joueur.');
      return;
    }
    if (playerName.trim().toLowerCase() === 'katika') {
      setHubErrorMsg("Le pseudonyme 'Katika' est réservé à l'administration.");
      return;
    }
    if (!code) {
      setHubErrorMsg('Entre le code du salon.');
      return;
    }
    setHubErrorMsg(null);
    setIsLoading(true);
    setJoinWaitAction({ type: 'join', elapsedSeconds: 0, roomCode: code });
    try {
      const res = await onJoinRoom(code, playerName.trim(), confirmLeaveCurrent);
      if (res.success) {
        setShowJoinCodeModal(false);
        setActiveGameConflict(null);
      } else {
        if (res.errorCode === 'ACTIVE_GAME_IN_PROGRESS' && res.activeGameRoomCode) {
          setActiveGameConflict({
            activeRoomCode: res.activeGameRoomCode,
            message: res.error,
            onConfirmLeaveAndProceed: async () => {
              await handleJoin(code, true);
            },
          });
          return;
        }
        if (res.error && res.error.includes('Connexion Google requise')) {
          setAuthRequirementReason(res.error);
          setShowAuthRequirementModal(true);
        }
        setHubErrorMsg(res.error || 'Impossible de rejoindre le salon.');
      }
    } catch (err: any) {
      const errorMsg = err.message || 'Connexion à la table impossible. Réessaie.';
      if (errorMsg.includes('Connexion Google requise')) {
        setAuthRequirementReason(errorMsg);
        setShowAuthRequirementModal(true);
      }
      setHubErrorMsg(errorMsg);
    } finally {
      setIsLoading(false);
      setJoinWaitAction(null);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        let code = text.trim();
        if (code.includes('join=')) {
          const match = code.match(/join=([A-Za-z0-9]+)/);
          if (match && match[1]) {
            code = match[1];
          }
        } else if (code.includes('room=')) {
          const match = code.match(/room=([A-Za-z0-9]+)/);
          if (match && match[1]) {
            code = match[1];
          }
        }
        code = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        setRoomCodeInput(code);
        triggerHaptic('light');
      }
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleCopyCode = () => {
    if (!room) return;
    navigator.clipboard.writeText(room.id);
    setCopied(true);
    triggerHaptic('light');
    setTimeout(() => setCopied(false), getPublicParamNumber('uiCopyConfirmMs'));
  };

  const handleCopyLink = async () => {
    if (!room) return;
    // Une table Kora Cash se rejoint depuis Kora Cash : son lien est ?cash=CODE, jamais ?join=CODE.
    const shareUrl = room.cash ? buildCashInviteUrl(getPwaShareBase(), room.id) : FriendService.getShareInviteUrl(room.id, localPlayerId);
    const shareData = {
      title: room.cash ? 'Njambo Kora - Table Kora Cash' : 'Njambo Kora - Table Multijoueur',
      text: room.cash
        ? buildCashInviteText({ code: room.id, bet: room.baseBet, rakePercent: room.cash.rakePercent })
        : `Rejoins ma table de Njambo Kora ! Code : ${room.id}`,
      url: shareUrl,
    };

    if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
      try {
        await navigator.share(shareData);
        triggerHaptic('medium');
        return;
      } catch {
        // Fallback to clipboard
      }
    }

    navigator.clipboard.writeText(shareUrl);
    setCopiedLink(true);
    triggerHaptic('light');
    setTimeout(() => setCopiedLink(false), getPublicParamNumber('uiCopyConfirmMs'));
  };

  const handleWhatsAppShare = () => {
    if (!room) return;
    triggerHaptic('medium');
    const waUrl = room.cash
      ? buildCashInviteWhatsAppUrl({
          code: room.id,
          bet: room.baseBet,
          rakePercent: room.cash.rakePercent,
          url: buildCashInviteUrl(getPwaShareBase(), room.id),
        })
      : FriendService.getWhatsAppShareUrl(room.id, playerName, {
          baseBet: room.baseBet,
          fillWithBots: room.fillWithBots,
        });
    window.open(waUrl, '_blank');
  };

  const friendChallenges = useFriendChallenges({
    isLoggedIn, room, playerName, onCreateRoom, friendsPresenceMap, setIsLoading, setHubSuccessMsg, setHubErrorMsg,
    setAuthRequirementReason, setShowAuthRequirementModal, setActiveGameConflict,
  });
  const { handleSendDirectInvite, handleWhatsAppInviteFriend, handleChallengeFriend, handleInviteOnlinePlayer } = friendChallenges;

  // Table créée via « comme la dernière fois » : feuille de partage native tout de suite, puis invitations directes aux coéquipiers cochés.
  useEffect(() => {
    if (!room || room.hostId !== localPlayerId) return;
    const ids = takePendingTableInvite();
    if (!ids) return;
    void handleCopyLink();
    ids.forEach((id) => { void handleSendDirectInvite(id); });
  }, [room?.id]);

  // On retient les coéquipiers de la table dont je suis l'hôte, pour le bouton de la prochaine fois.
  useEffect(() => {
    if (!room || room.hostId !== localPlayerId) return;
    const mates = pickTeammates(room.players, localPlayerId);
    if (mates.length === 0) return;
    if (room.cash) {
      // Table Kora Cash : mémoire à part, ajoutée à la dernière table Cash connue (jamais mélangée aux tables gratuites).
      const prevCash = parseLastCashTable(getPersistentItem(LAST_CASH_TABLE_STORAGE_KEY));
      if (prevCash && JSON.stringify(prevCash.teammates) !== JSON.stringify(mates)) {
        setPersistentItem(LAST_CASH_TABLE_STORAGE_KEY, serializeLastCashTable({ ...prevCash, teammates: mates }));
      }
      return;
    }
    setLastTable((prev) => {
      if (!prev) return prev;
      const same = prev.teammates.length === mates.length && prev.teammates.every((t, i) => t.id === mates[i].id);
      if (same) return prev;
      const next = mergeLastTable(prev, prev.settings, mates);
      setPersistentItem(LAST_TABLE_STORAGE_KEY, serializeLastTable(next));
      return next;
    });
  }, [room?.players?.length, room?.id]);

  const handleAcceptInvite = (invite: GameInvitation, confirmLeaveCurrent?: boolean) => {
    if (invite.cash) {
      // Table Kora Cash : on prévient l'hôte, puis la page d'invitation Cash décide de l'entrée (jamais de JOIN_ROOM direct).
      acceptInvitation(invite);
      onOpenCashInvite?.(invite.roomCode);
      return;
    }
    acceptInvitation(invite, confirmLeaveCurrent);
    handleJoin(invite.roomCode, confirmLeaveCurrent);
  };

  const handleDeclineInvite = (invite: GameInvitation) => {
    declineInvitation(invite);
    triggerHaptic('light');
  };

  const isAnyDialogOpen =
    showAuthRequirementModal ||
    showJoinCodeModal ||
    showCreateModal ||
    showAddFriendModal ||
    showFilterBottomSheet ||
    showQuickTable ||
    showQrModal;

  const closeTopDialog = () => {
    if (showAuthRequirementModal) {
      setShowAuthRequirementModal(false);
    } else if (showJoinCodeModal) {
      setShowJoinCodeModal(false);
    } else if (showCreateModal) {
      setShowCreateModal(false);
    } else if (showAddFriendModal) {
      setShowAddFriendModal(false);
    } else if (showFilterBottomSheet) {
      setShowFilterBottomSheet(false);
    } else if (showQuickTable) {
      setShowQuickTable(false);
    } else if (showQrModal) {
      setShowQrModal(false);
    }
  };

  useBackLayer(isOpen && isAnyDialogOpen, closeTopDialog);

  const handleBack = async () => {
    if (isAnyDialogOpen) {
      closeTopDialog();
      return;
    }

    if (sourceScreen === 'GAME' && !room) {
      // Opened as overlay during an active game -> safely close without disconnect or forfeit
      onClose();
      return;
    }

    if (room) {
      // Inside active lobby -> leave room cleanly and return to hub
      await onLeaveRoom();
      return;
    }

    // From hub -> close hub
    onClose();
  };

  const handleHome = async () => {
    if (room) {
      await onLeaveRoom();
    }
    onClose();
  };

  // Lobby calculations
  const [alertSent, setAlertSent] = useState<boolean>(false);
  const [isQuickMatchExpanded, setIsQuickMatchExpanded] = useState(false);
  const isHost = room ? room.hostId === localPlayerId : false;
  const hostPlayer = room?.players.find((p) => p.isHost || p.id === room.hostId);
  const isHostDisconnected = hostPlayer ? !hostPlayer.connected : true;
  const localPlayer = room?.players?.find((p) => p.id === localPlayerId);
  const isLocalReady = localPlayer?.isReady ?? false;
  const isLocalSpectator = Boolean(localPlayer?.isSpectator);
  const roomMaxCapacity = Math.min(4, Math.max(2, room?.maxPlayers || 4));

  const seatedPlayers = useMemo(() => {
    return room?.players ? room.players.filter((p) => !p.isSpectator) : [];
  }, [room]);
  const spectators = useMemo(() => {
    return room?.players ? room.players.filter((p) => p.isSpectator) : [];
  }, [room]);

  const connectedHumans = useMemo(() => {
    return seatedPlayers.filter((p) => p.isHuman && p.connected !== false);
  }, [seatedPlayers]);
  const connectedHumansCount = connectedHumans.length;
  const hasMinimumHumans = connectedHumansCount >= 2;

  const unreadyGuests = useMemo(() => {
    return seatedPlayers.filter((p) => p.isHuman && !p.isHost && !p.isReady && p.connected !== false);
  }, [seatedPlayers]);
  const allGuestsReady = unreadyGuests.length === 0;

  // 2 humains suffisent : le nombre de places est un maximum. Avec fillWithBots, les bots complètent les places restantes.
  const canStartGame = room ? hasMinimumHumans && allGuestsReady : false;
  const currentTimer = room ? room.turnTimerSeconds ?? getPublicParamNumber('turnTimerSeconds') : getPublicParamNumber('turnTimerSeconds');
  const hasEmptySeats = seatedPlayers.length < roomMaxCapacity;

  // Filtered Public Rooms combining Quick Pillars and Advanced Bottom Sheet
  const filteredRooms = useMemo(() => {
    return publicRooms.filter((r) => {
      // 1. Quick Pillar Filters
      if (quickFilter === 'ONLY_HUMANS' && r.fillWithBots) return false;
      if (quickFilter === 'READY_TO_PLAY' && r.playersCount < 2) return false;

      // 2. Advanced Filters
      if (advancedFilters.betLevel === 'SMALL' && r.baseBet > 25) return false;
      if (advancedFilters.betLevel === 'MEDIUM' && (r.baseBet < 26 || r.baseBet > 50)) return false;
      if (advancedFilters.betLevel === 'LARGE' && r.baseBet < 51) return false;

      if (advancedFilters.playerCapacity !== 'ALL' && r.maxPlayers !== advancedFilters.playerCapacity) return false;
      if (advancedFilters.requireDoubleKora && !r.enableDoubleKora) return false;
      if (advancedFilters.requireUnder21 && !r.enableUnder21) return false;

      return true;
    });
  }, [publicRooms, quickFilter, advancedFilters]);

  const hasActiveAdvancedFilters =
    advancedFilters.betLevel !== 'ALL' ||
    advancedFilters.playerCapacity !== 'ALL' ||
    advancedFilters.requireDoubleKora ||
    advancedFilters.requireUnder21;

  const multiplayerTabs: SegmentTab<MultiplayerTab>[] = useMemo(
    () => [
      { id: 'play', label: 'Jouer', shortLabel: 'Jouer', icon: Zap },
      {
        id: 'rooms',
        label: 'Salons',
        shortLabel: 'Salons',
        icon: Globe,
        badge: publicRooms.length > 0 ? String(publicRooms.length) : undefined,
        badgeColor: 'bg-slate-800 text-slate-300',
      },
      ...(hideFriendsTab
        ? []
        : [
            {
              id: 'social' as const,
              label: 'Amis',
              shortLabel: 'Amis',
              icon: Users,
              badge: incomingInvitations.length > 0 ? String(incomingInvitations.length) : undefined,
              badgeColor: 'bg-rose-500 text-white animate-pulse',
            },
          ]),
    ],
    [publicRooms.length, incomingInvitations.length, hideFriendsTab]
  );

  const showExpanded = isQuickMatchExpanded || isQuickMatching;

  if (!isOpen) return null;

  return (
    <motion.div
      initial={{ x: '100%' }}
      animate={{ x: 0 }}
      exit={{ x: '100%' }}
      transition={{ type: 'spring', damping: 25, stiffness: 200 }}
      id="multiplayer-native-screen"
      className="fixed inset-x-0 top-0 bottom-[var(--app-bottom-nav,0px)] z-[65] bg-slate-950 text-slate-100 flex flex-col font-sans select-none overflow-hidden comfort-ui"
    >
      {/* ========================================================================= */}
      {/* 1. TOP UNIFIED HEADER BAR (Option A Back button + Sound Toggle)           */}
      {/* ========================================================================= */}
      {(
      <NativeScreenHeader
        id="native-multiplayer-header"
        backLabel="Retour"
        onBack={handleBack}
        backTitle={room ? 'Quitter la table' : 'Retour'}
        title={
          <span className="block text-xs sm:text-sm md:text-base font-black tracking-tight uppercase text-white truncate">
            {room ? `Table #${room.id}` : 'Multijoueur'}
          </span>
        }
        subtitle={
          room
            ? `${connectedHumansCount}/${roomMaxCapacity} joueurs${
                spectators.length > 0 ? ` · ${spectators.length} obs` : ''
              } · ${room.baseBet} ${room.cash ? 'FCFA' : 'jetons'}`
            : 'Njambo Kora en direct'
        }
        onToggleSound={room ? undefined : onToggleSound}
        soundEnabled={soundEnabled}
        onHome={room ? handleHome : undefined}
        hideNotificationBell={Boolean(room)}
        contextBadge={
          <span
            className={`text-xs font-bold px-2 py-0.5 rounded-full border flex items-center gap-1 shrink-0 ${
              isConnected
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
            }`}
            title={isConnected ? 'Connecté' : 'Connexion en cours...'}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400 animate-ping'
              }`}
            />
            <span className="hidden sm:inline">{isConnected ? 'En ligne' : 'Connexion'}</span>
          </span>
        }
        rightActions={
          room ? (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                id="btn-whatsapp-share-lobby"
                onClick={handleWhatsAppShare}
                className="h-9 px-2.5 sm:px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 shadow-md shadow-emerald-600/20 transition active:scale-95 cursor-pointer shrink-0"
                title="Inviter directement via WhatsApp"
              >
                <MessageCircle className="w-4 h-4" />
                <span className="hidden sm:inline">WhatsApp</span>
              </button>
              <button
                type="button"
                id="btn-table-qr-header"
                onClick={() => { triggerHaptic('light'); setShowTableQr(true); }}
                className="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-400 border border-slate-700/80 flex items-center justify-center transition active:scale-95 cursor-pointer shrink-0 shadow-sm"
                title="QR code de la table"
                aria-label="QR code de la table"
              >
                <QrCode className="w-4 h-4" />
              </button>
              <button
                type="button"
                id="btn-copy-room-code-header"
                onClick={handleCopyCode}
                className="h-9 px-2.5 sm:px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 text-xs font-bold flex items-center gap-1.5 transition active:scale-95 cursor-pointer shrink-0 shadow-sm"
                title="Copier le code"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-emerald-400 font-black">Copié</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-amber-400" />
                    <span>Code</span>
                  </>
                )}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                id="btn-multiplayer-settings"
                onClick={onOpenAccountSettings}
                className="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700/80 flex items-center justify-center transition active:scale-95 cursor-pointer shadow-sm shrink-0"
                title="Réglages du compte"
                aria-label="Réglages"
              >
                <Settings className="w-4 h-4" />
              </button>
            </div>
          )
        }
      />
      )}

      {/* ========================================================================= */}
      {/* SCENARIO A : ACTIVE LOBBY ROOM                                            */}
      {/* ========================================================================= */}
      {room ? (
        <MultiplayerLobbyView
          room={room}
          localPlayerId={localPlayerId}
          isHost={isHost}
          isHostDisconnected={isHostDisconnected}
          graceSecondsLeft={graceSecondsLeft}
          autoStartSecondsLeft={autoStartSecondsLeft}
          isStarting={isStarting}
          setIsStarting={setIsStarting}
          isLongWait={isLongWait}
          isLocalSpectator={isLocalSpectator}
          isLocalReady={isLocalReady}
          hasEmptySeats={hasEmptySeats}
          hasMinimumHumans={hasMinimumHumans}
          allGuestsReady={allGuestsReady}
          canStartGame={canStartGame}
          connectedHumansCount={connectedHumansCount}
          roomMaxCapacity={roomMaxCapacity}
          currentTimer={currentTimer}
          seatedPlayers={seatedPlayers}
          spectators={spectators}
          unreadyGuests={unreadyGuests}
          alertSent={alertSent}
          setAlertSent={setAlertSent}
          isLoggedIn={isLoggedIn}
          profileUid={profile?.uid}
          acceptedFriends={acceptedFriends}
          pendingSentRequests={pendingSentRequests}
          pendingReceivedRequests={pendingReceivedRequests}
          friendActionPendingMap={friendActionPendingMap}
          setFriendActionPendingMap={setFriendActionPendingMap}
          friendAcceptedToast={friendAcceptedToast}
          setFriendAcceptedToast={setFriendAcceptedToast}
          setLocalContacts={setLocalContacts}
          setHubSuccessMsg={setHubSuccessMsg}
          setHubErrorMsg={setHubErrorMsg}
          handleSendFriendRequest={handleSendFriendRequest}
          onStartGame={onStartGame}
          onToggleReady={onToggleReady}
          onToggleFillWithBots={onToggleFillWithBots}
          onAlertUnreadyPlayers={onAlertUnreadyPlayers}
          onVoteStartWithBots={onVoteStartWithBots}
          onClaimHost={onClaimHost}
          onKickPlayer={onKickPlayer}
          onWhatsAppShare={handleWhatsAppShare}
          onOpenTableQr={() => setShowTableQr(true)}
          onLeaveLobby={handleBack}
          testEnvBanner={
            isHost && isTestEnvironment() ? (
              <div
                id="banner-test-environment-host"
                className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-start gap-3 shadow-xl"
              >
                <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0 border border-amber-500/30">
                  <AlertTriangle className="w-4.5 h-4.5 text-amber-400" />
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-xs font-black text-amber-200">
                    Environnement de test
                  </span>
                  <span className="text-xs text-amber-300/90 leading-relaxed">
                    Tu es sur l'environnement de test. Tes amis ne pourront pas rejoindre depuis le lien public. Ouvre{' '}
                    <a
                      href="https://njambo-kora.ai.studio"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-bold underline text-amber-200 hover:text-white"
                    >
                      https://njambo-kora.ai.studio
                    </a>{' '}
                    pour créer ta table.
                  </span>
                </div>
              </div>
            ) : undefined
          }
        />
      ) : (
        /* ========================================================================= */
        /* SCENARIO B : HUB MODE (3 Mobile Pillars - 0 Horizontal Scroll)             */
        /* ========================================================================= */
        <main className="flex-1 overflow-y-auto no-scrollbar p-3.5 sm:p-6 max-w-lg mx-auto w-full flex flex-col gap-4">
          {/* Real-time Friend Acceptance Toast Banner in Hub */}
          {friendAcceptedToast && (
            <div className="p-3 rounded-2xl bg-gradient-to-r from-emerald-500/25 to-emerald-500/25 border border-emerald-500/50 text-emerald-200 flex items-center justify-between gap-3 shadow-lg shadow-emerald-500/10 animate-in fade-in slide-in-from-top duration-300">
              <div className="flex items-center gap-2.5 min-w-0">
                <PlayerAvatar
                  avatarId={(friendAcceptedToast.avatarId as any) || 'avatar_1'}
                  size="sm"
                  className="w-8 h-8 shrink-0 ring-2 ring-emerald-400"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-xs font-black text-white truncate">
                    {friendAcceptedToast.name} a accepté ta demande !
                  </span>
                  <span className="text-xs text-emerald-300/90 font-medium truncate">
                    Vous êtes désormais amis.
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFriendAcceptedToast(null)}
                className="w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-300 hover:text-white flex items-center justify-center shrink-0 cursor-pointer"
                title="Fermer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* ===================================================================== */}
          {/* 3-PILLAR SEGMENTED CONTROL (100% width, No scrollbar)                 */}
          {/* ===================================================================== */}
          {(
          <NativeSegmentedNav
            tabs={multiplayerTabs}
            activeTab={activeTab}
            onChange={(tabId) => {
              setActiveTab(tabId);
              triggerHaptic('light');
            }}
            ariaLabel="Navigation multijoueur"
          />
          )}

          {/* Active Fair-Play Sanction Warning Banner (Lot 3 - C) */}
          {activeSanction && activeSanction.active && (
            <div className="p-3.5 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-rose-200 flex items-start gap-3 shadow-md animate-in fade-in">
              <div className="p-2 rounded-xl bg-rose-500/20 text-rose-400 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-0.5 flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-black uppercase tracking-wider text-rose-300">
                    Sanction Fair-Play : {activeSanction.type}
                  </h4>
                  {activeSanction.expiresAt && (
                    <span className="text-xs font-mono px-2 py-0.5 rounded-full bg-rose-500/30 text-rose-200 font-bold shrink-0">
                      Expire dans {Math.max(1, Math.ceil((activeSanction.expiresAt - Date.now()) / 60000))} min
                    </span>
                  )}
                </div>
                <p className="text-xs text-rose-200 font-medium">
                  {activeSanction.reason}
                </p>
                <p className="text-xs text-rose-300/80">
                  Les abandons répétés en cours de partie limitent tes accès aux salons multijoueurs.
                </p>
              </div>
            </div>
          )}

          {/* Feedback Messages */}
          {isLoading && joinWaitAction?.type === 'join' && !showJoinCodeModal && (
            <JoinProgressIndicator
              variant="banner"
              roomCode={joinWaitAction.roomCode}
              elapsedSeconds={joinWaitAction.elapsedSeconds}
              onCancel={handleCancelPendingAction}
            />
          )}

          {hubErrorMsg && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{hubErrorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setHubErrorMsg(null)}
                className="text-rose-400 hover:text-white p-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {hubSuccessMsg && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Check className="w-4 h-4 shrink-0" />
                <span>{hubSuccessMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setHubSuccessMsg(null)}
                className="text-emerald-400 hover:text-white p-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* ===================================================================== */}
          {/* PILIER 1 : ⚡ JOUER (Partie rapide + Code + Créer Table)              */}
          {/* ===================================================================== */}
          {activeTab === 'play' && (
            <MultiplayerPlayTab
              lastTable={lastTable}
              isLoading={isLoading}
              activeSanction={activeSanction}
              roomCodeInput={roomCodeInput}
              setRoomCodeInput={setRoomCodeInput}
              joinWaitAction={joinWaitAction}
              showExpanded={showExpanded}
              onToggleQuickMatchExpanded={() => {
                setIsQuickMatchExpanded((prev) => !prev);
                triggerHaptic('light');
              }}
              quickMatchBet={quickMatchBet}
              setQuickMatchBet={setQuickMatchBet}
              isQuickMatching={isQuickMatching}
              quickMatchTimer={quickMatchTimer}
              onOpenQuickTable={() => {
                setQuickUnticked([]);
                setShowQuickTable(true);
              }}
              onOpenCreateModal={() => setShowCreateModal(true)}
              onSetHubErrorMsg={setHubErrorMsg}
              onPasteClipboard={handlePasteClipboard}
              onJoin={handleJoin}
              onCancelPendingAction={handleCancelPendingAction}
              onStartQuickMatch={handleStartQuickMatch}
              onCancelQuickMatch={handleCancelQuickMatch}
            />
          )}

          {/* ===================================================================== */}
          {/* PILIER 2 : 🌐 SALONS EN DIRECT (Liste Verticale Propre)               */}
          {/* ===================================================================== */}
          {activeTab === 'rooms' && (
            <MultiplayerRoomsTab
              quickFilter={quickFilter}
              setQuickFilter={(filter) => {
                setQuickFilter(filter);
                triggerHaptic('light');
              }}
              hasActiveAdvancedFilters={hasActiveAdvancedFilters}
              onOpenAdvancedFilters={() => setShowFilterBottomSheet(true)}
              isRefreshingRooms={isRefreshingRooms}
              onRefreshRooms={refreshPublicRooms}
              filteredRooms={filteredRooms}
              isLoading={isLoading}
              onOpenCreateModal={() => setShowCreateModal(true)}
              onJoinRoomCode={(code) => void handleJoin(code)}
            />
          )}

          {/* ===================================================================== */}
          {/* PILIER 3 : 👥 AMIS & INVITATIONS                                      */}
          {/* ===================================================================== */}
          {activeTab === 'social' && (
            <FriendsPanel
              hub={friendsHub}
              challenges={friendChallenges}
              isLoggedIn={isLoggedIn}
              profile={profile}
              localPlayerId={localPlayerId}
              playerName={playerName}
              room={room}
              isAuthLoading={isAuthLoading}
              onJoinRoomCode={(code) => void handleJoin(code)}
              onGoogleSignIn={handleGoogleSignIn}
              incomingInvitations={incomingInvitations}
              onAcceptInvite={handleAcceptInvite}
              onDeclineInvite={handleDeclineInvite}
              setHubErrorMsg={setHubErrorMsg}
              setHubSuccessMsg={setHubSuccessMsg}
              showAddFriendModal={showAddFriendModal}
              setShowAddFriendModal={setShowAddFriendModal}
              showQrModal={showQrModal}
              setShowQrModal={setShowQrModal}
            />
          )}
        </main>
      )}

      <MultiplayerHubModals
        showJoinCodeModal={showJoinCodeModal}
        setShowJoinCodeModal={setShowJoinCodeModal}
        showQuickTable={showQuickTable}
        setShowQuickTable={setShowQuickTable}
        showCreateModal={showCreateModal}
        setShowCreateModal={setShowCreateModal}
        lastTable={lastTable}
        quickUnticked={quickUnticked}
        setQuickUnticked={setQuickUnticked}
        roomCodeInput={roomCodeInput}
        setRoomCodeInput={setRoomCodeInput}
        isPublicRoom={isPublicRoom}
        setIsPublicRoom={setIsPublicRoom}
        maxPlayers={maxPlayers}
        setMaxPlayers={setMaxPlayers}
        fillWithBots={fillWithBots}
        setFillWithBots={setFillWithBots}
        baseBet={baseBet}
        setBaseBet={setBaseBet}
        initialCapital={initialCapital}
        setInitialCapital={setInitialCapital}
        turnTimerSeconds={turnTimerSeconds}
        setTurnTimerSeconds={setTurnTimerSeconds}
        enableDoubleKora={enableDoubleKora}
        setEnableDoubleKora={setEnableDoubleKora}
        enableUnder21={enableUnder21}
        setEnableUnder21={setEnableUnder21}
        isLoading={isLoading}
        isLoggedIn={isLoggedIn}
        isAuthLoading={isAuthLoading}
        hubErrorMsg={hubErrorMsg}
        setHubErrorMsg={setHubErrorMsg}
        joinWaitAction={joinWaitAction}
        onCancelPendingAction={handleCancelPendingAction}
        onPasteClipboard={handlePasteClipboard}
        onJoin={handleJoin}
        onCreate={handleCreate}
        onGoogleSignIn={handleGoogleSignIn}
      />


      {/* ========================================================================= */}
      {/* BOTTOM SHEET : FILTRES AVANCÉS DES SALONS                                 */}
      {/* ========================================================================= */}
      <RoomFilterBottomSheet
        isOpen={showFilterBottomSheet}
        onClose={() => setShowFilterBottomSheet(false)}
        filters={advancedFilters}
        onApply={(newFilters) => setAdvancedFilters(newFilters)}
        onReset={() => {
          setAdvancedFilters({
            betLevel: 'ALL',
            playerCapacity: 'ALL',
            requireDoubleKora: false,
            requireUnder21: false,
          });
        }}
      />


      {room && (
        <TableQrSheet
          open={showTableQr}
          onClose={() => setShowTableQr(false)}
          code={room.id}
          cash={Boolean(room.cash)}
          url={room.cash ? buildCashInviteUrl(getPwaShareBase(), room.id) : FriendService.getShareInviteUrl(room.id, localPlayerId)}
        />
      )}
      <AuthRequirementModal
        open={showAuthRequirementModal}
        reason={authRequirementReason}
        isAuthLoading={isAuthLoading}
        onGoogleSignIn={handleGoogleSignIn}
        onClose={() => setShowAuthRequirementModal(false)}
      />

      <ActiveGameConflictModal
        conflict={activeGameConflict}
        setConflict={setActiveGameConflict}
        onReturnToGame={(code) => {
          setShowJoinCodeModal(false);
          setShowCreateModal(false);
          void handleJoin(code);
        }}
      />

    </motion.div>
  );
};
