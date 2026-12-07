import React from 'react';
import { AnimatePresence } from 'motion/react';
import { LogOut, RefreshCw } from 'lucide-react';
import type { GameInvitation, GamePhase, MultiplayerRoom } from '../types';
import type { KoraCashTab } from '../services/koraCashFormat';
import { wsService } from '../services/websocketService';
import { notificationScreen } from '../hooks/useNotificationHistory';
import type { DeepLinkWaitState } from '../hooks/useAppDeepLinks';
import { activeBottomNavItem, isBottomNavVisible } from '../utils/bottomNav';
import { totalInvitations, countInvitations } from '../utils/socialCenter';

type ModeCounts = ReturnType<typeof countInvitations>;
import { ErrorBoundary } from './common/ErrorBoundary';
import { BottomNavBar } from './common/BottomNavBar';
import { NotificationViewport } from './common/NotificationCenter';
import { TopNotificationStack } from './common/TopNotificationStack';
import { InstallPwaModal } from './InstallPwaModal';
import { KoraCashScreen } from './KoraCashScreen';
import type { CashTableRequest } from './KoraCashTablesPanel';
import { KoraHunterAlertBanner } from './KoraHunterAlertBanner';
import { PushOptInBanner } from './PushOptInBanner';
import { UpdateNotificationBanner } from './UpdateNotificationBanner';
import { GlobalLeaderboardModal } from './leaderboard/GlobalLeaderboardModal';
import { DirectInviteToast } from './multiplayer/DirectInviteToast';
import { JoinArrivalCard } from './multiplayer/JoinArrivalCard';
import { JoinProgressIndicator } from './multiplayer/JoinProgressIndicator';
import type { MultiplayerScreenProps } from './multiplayer/MultiplayerScreen';
import { NotificationHistoryScreen } from './notifications/NotificationHistoryScreen';
import { PlayerProfileScreen, type ProfileTabType } from './profile/PlayerProfileScreen';
import { SocialScreen } from './social/SocialScreen';

export interface AppModalsProps {
  currentScreen: 'HOME' | 'GAME';
  setCurrentScreen: (screen: 'HOME' | 'GAME') => void;
  isMultiplayerMode: boolean;
  isOnlineActive: boolean;
  isGamePlaying: boolean;
  soloGamePhase: GamePhase;
  activePlayerCount: number;
  showKoraHunterAlert: boolean;

  // Modals & navigation visibility
  showInstallModal: boolean;
  setShowInstallModal: (open: boolean) => void;
  deferredInstallPrompt: any;
  isSocialOpen: boolean;
  setIsSocialOpen: (open: boolean) => void;
  socialTarget: { friendSubTab?: 'FRIENDS' | 'RECEIVED' | 'SENT' } | null;
  setSocialTarget: (target: { friendSubTab?: 'FRIENDS' | 'RECEIVED' | 'SENT' } | null) => void;
  showMultiplayerHub: boolean;
  setShowMultiplayerHub: (open: boolean) => void;
  showMultiplayerLobby: boolean;
  isProfileModalOpen: boolean;
  setIsProfileModalOpen: (open: boolean) => void;
  profileInitialTab: ProfileTabType;
  isLeaderboardOpen: boolean;
  setIsLeaderboardOpen: (open: boolean) => void;
  isKoraCashOpen: boolean;
  setIsKoraCashOpen: (open: boolean) => void;
  koraCashInitialTab: KoraCashTab | undefined;
  setKoraCashInitialTab: (tab: KoraCashTab | undefined) => void;
  cashInviteCode: string | null;
  clearCashInvite: () => void;
  isNotificationScreenOpen: boolean;
  showRulesModal: boolean;
  showSetupModal: boolean;
  showSavedSessionsModal: boolean;
  showTestModeModal: boolean;
  setShowHomeModeSheet: (open: boolean) => void;

  // Audio
  soundEnabled: boolean;
  toggleSound: () => void;

  // Social & Multiplayer
  socialCenterEnabled: boolean;
  socialCashAvailable: boolean;
  socialCounts: ModeCounts;
  socialSearchCounts: ModeCounts;
  socialAppointmentCounts: ModeCounts;
  multiplayerRoom: MultiplayerRoom | null;
  localPlayerId: string;
  localPlayerName: string;
  renderMultiplayerScreen: () => React.ReactNode;
  incomingInvitations: GameInvitation[];
  onAcceptInvitation: (invitation: GameInvitation) => Promise<void>;
  onDeclineInvitation: (invitation: GameInvitation) => void;
  onDismissInvitation: (inviteId: string) => void;
  onBlockInvitation: (invitation: GameInvitation) => Promise<void>;
  onResumeSocialTable: (room: MultiplayerRoom) => void;
  onJoinRoom: (roomCode: string, playerName: string) => Promise<{ success: boolean; error?: string; errorCode?: string }>;
  onCreateRoom: MultiplayerScreenProps['onCreateRoom'];
  onOpenCashTable: (request: CashTableRequest, playerName: string) => Promise<{ success: boolean; error?: string }>;
  onDismissKoraHunterAlert: () => void;

  // Push opt-in, PWA updates & version overlays
  pushOptIn: {
    visible: boolean;
    busy: boolean;
    enable: () => void;
    later: () => void;
  };
  updateAvailable: boolean;
  isAppReloading: boolean;
  forceReload: (userInitiated?: boolean) => void;
  versionStatus: {
    isProtocolCompatible: boolean;
    updateRecommended: boolean;
    serverVersion?: string;
  } | null;
  dismissedVersionBanner: boolean;
  setDismissedVersionBanner: (dismissed: boolean) => void;
  isSessionTakenOver: boolean;

  // Deep links & arrival
  arrivalCode: string | null;
  onArrivalJoin: (name: string) => void;
  onArrivalLater: () => void;
  deepLinkWaitState: DeepLinkWaitState | null;
  onCancelDeepLink: () => void;
  triggerToast: (message: string) => void;
}

/**
 * Regroupe les écrans/modales secondaires de navigation, la barre du bas,
 * la pile de notifications et les écrans bloquants globaux.
 */
export const AppModals: React.FC<AppModalsProps> = ({
  currentScreen,
  setCurrentScreen,
  isMultiplayerMode,
  isOnlineActive,
  isGamePlaying,
  soloGamePhase,
  activePlayerCount,
  showKoraHunterAlert,
  showInstallModal,
  setShowInstallModal,
  deferredInstallPrompt,
  isSocialOpen,
  setIsSocialOpen,
  socialTarget,
  setSocialTarget,
  showMultiplayerHub,
  setShowMultiplayerHub,
  showMultiplayerLobby,
  isProfileModalOpen,
  setIsProfileModalOpen,
  profileInitialTab,
  isLeaderboardOpen,
  setIsLeaderboardOpen,
  isKoraCashOpen,
  setIsKoraCashOpen,
  koraCashInitialTab,
  setKoraCashInitialTab,
  cashInviteCode,
  clearCashInvite,
  isNotificationScreenOpen,
  showRulesModal,
  showSetupModal,
  showSavedSessionsModal,
  showTestModeModal,
  setShowHomeModeSheet,
  soundEnabled,
  toggleSound,
  socialCenterEnabled,
  socialCashAvailable,
  socialCounts,
  socialSearchCounts,
  socialAppointmentCounts,
  multiplayerRoom,
  localPlayerId,
  localPlayerName,
  renderMultiplayerScreen,
  incomingInvitations,
  onAcceptInvitation,
  onDeclineInvitation,
  onDismissInvitation,
  onBlockInvitation,
  onResumeSocialTable,
  onJoinRoom,
  onCreateRoom,
  onOpenCashTable,
  onDismissKoraHunterAlert,
  pushOptIn,
  updateAvailable,
  isAppReloading,
  forceReload,
  versionStatus,
  dismissedVersionBanner,
  setDismissedVersionBanner,
  isSessionTakenOver,
  arrivalCode,
  onArrivalJoin,
  onArrivalLater,
  deepLinkWaitState,
  onCancelDeepLink,
  triggerToast,
}) => (
  <>
    {/* Install PWA Modal */}
    <InstallPwaModal
      isOpen={showInstallModal}
      onClose={() => setShowInstallModal(false)}
      deferredPrompt={deferredInstallPrompt}
    />

    {/* Page Social : invitations, amis, joueurs en ligne, tables */}
    <AnimatePresence>
      {isSocialOpen && socialCenterEnabled && (
        <ErrorBoundary
          fallbackTitle="La page Social n'a pas pu s'ouvrir"
          fallbackMessage="Ferme cette fenêtre puis réessaie."
          onClose={() => setIsSocialOpen(false)}
        >
          <SocialScreen
            onClose={() => {
              setIsSocialOpen(false);
              setSocialTarget(null);
            }}
            initialSubTab={socialTarget?.friendSubTab ? 'FRIENDS' : 'INVITATIONS'}
            invitations={incomingInvitations}
            onAccept={(inv) => {
              if (!inv.cash) setIsSocialOpen(false);
              void onAcceptInvitation(inv);
            }}
            onDecline={onDeclineInvitation}
            onBlock={onBlockInvitation}
            room={multiplayerRoom}
            onResumeTable={onResumeSocialTable}
            onOpenMultiplayer={() => {
              setIsSocialOpen(false);
              setShowMultiplayerHub(true);
            }}
            onOpenKoraCash={() => {
              setIsSocialOpen(false);
              setIsKoraCashOpen(true);
            }}
            onOpenKoraCashWallet={() => {
              setIsSocialOpen(false);
              setKoraCashInitialTab('wallet');
              setIsKoraCashOpen(true);
            }}
            onJoinCode={async (code) => {
              const res = await onJoinRoom(code, localPlayerName);
              if (res.success) {
                setIsSocialOpen(false);
                const current = wsService.getCurrentRoom();
                if (current && current.status !== 'LOBBY') setCurrentScreen('GAME');
              }
              return res;
            }}
            cashAvailable={socialCashAvailable}
            localPlayerId={localPlayerId}
            onCreateRoom={onCreateRoom}
            initialFriendSubTab={socialTarget?.friendSubTab}
          />
        </ErrorBoundary>
      )}
    </AnimatePresence>

    {/* Native Full-Screen Multiplayer Screen (Hub & Lobby) */}
    <AnimatePresence>
      {(showMultiplayerHub || (showMultiplayerLobby && Boolean(multiplayerRoom))) && renderMultiplayerScreen()}
    </AnimatePresence>

    {/* Player Profile & Palmarès Native Fullscreen Screen */}
    <AnimatePresence>
      {isProfileModalOpen && (
        <ErrorBoundary
          fallbackTitle="Le profil n'a pas pu s'ouvrir"
          fallbackMessage="Ferme cette fenêtre puis réessaie."
          onClose={() => setIsProfileModalOpen(false)}
        >
          <PlayerProfileScreen
            isOpen={true}
            onClose={() => setIsProfileModalOpen(false)}
            sourceScreen={currentScreen}
            isGameActive={currentScreen === 'GAME' && soloGamePhase !== 'SETUP' && soloGamePhase !== 'MANCHE_OVER'}
            isMultiplayer={isOnlineActive}
            gamePlayerCount={activePlayerCount}
            soundEnabled={soundEnabled}
            onToggleSound={toggleSound}
            onOpenLeaderboard={() => setIsLeaderboardOpen(true)}
            initialTab={profileInitialTab}
            onOpenKoraCash={
              currentScreen === 'HOME'
                ? () => {
                    setIsProfileModalOpen(false);
                    setIsKoraCashOpen(true);
                  }
                : undefined
            }
          />
        </ErrorBoundary>
      )}
    </AnimatePresence>

    {/* Global Leaderboard & Palmarès Modal (Lot 4) */}
    <AnimatePresence>
      {isLeaderboardOpen && (
        <GlobalLeaderboardModal
          isOpen={true}
          onClose={() => setIsLeaderboardOpen(false)}
          onOpenProfile={() => {
            setIsLeaderboardOpen(false);
            setIsProfileModalOpen(true);
          }}
        />
      )}
    </AnimatePresence>

    {/* Page Kora Cash */}
    <AnimatePresence>
      {isKoraCashOpen && (
        <ErrorBoundary>
          <KoraCashScreen
            inviteCode={cashInviteCode}
            initialTab={koraCashInitialTab}
            onInviteDone={clearCashInvite}
            onClose={() => {
              setIsKoraCashOpen(false);
              setKoraCashInitialTab(undefined);
              clearCashInvite();
            }}
            onOpenCashTable={(request) => onOpenCashTable(request, localPlayerName)}
            onOpenSocial={
              socialCenterEnabled
                ? () => {
                    setIsKoraCashOpen(false);
                    setKoraCashInitialTab(undefined);
                    setIsSocialOpen(true);
                  }
                : undefined
            }
            onResumeCashTable={(roomCode) => {
              void onJoinRoom(roomCode, localPlayerName).then((res) => {
                if (!res.success) {
                  triggerToast(res.error || 'Retour à la table impossible.');
                  return;
                }
                const current = wsService.getCurrentRoom();
                if (current && current.status !== 'LOBBY') setCurrentScreen('GAME');
              });
            }}
          />
        </ErrorBoundary>
      )}
    </AnimatePresence>

    {/* Barre de navigation principale */}
    <BottomNavBar
      isVisible={isBottomNavVisible({
        isOnHomeScreen: currentScreen === 'HOME',
        isInRoomLobby: showMultiplayerLobby,
        isSecondaryScreenOpen:
          showRulesModal ||
          isNotificationScreenOpen ||
          showSetupModal ||
          showSavedSessionsModal ||
          showTestModeModal ||
          showInstallModal,
      })}
      socialEnabled={socialCenterEnabled}
      socialBadge={totalInvitations(socialCounts) + totalInvitations(socialSearchCounts) + totalInvitations(socialAppointmentCounts)}
      activeItem={activeBottomNavItem({
        leaderboard: isLeaderboardOpen,
        profile: isProfileModalOpen,
        koraCash: isKoraCashOpen,
        social: isSocialOpen,
      })}
      onNavigate={(item) => {
        setShowHomeModeSheet(false);
        setShowMultiplayerHub(false);
        setIsLeaderboardOpen(item === 'leaderboard');
        setIsProfileModalOpen(item === 'profile');
        setIsKoraCashOpen(item === 'koraCash');
        setIsSocialOpen(item === 'social');
      }}
    />

    {/* Écran plein « Notifications » (ouvert par la cloche) */}
    <AnimatePresence>
      {isNotificationScreenOpen && <NotificationHistoryScreen onClose={() => notificationScreen.close()} />}
    </AnimatePresence>

    {/* Pile de notifications unique : invitation, alerte Kora, toasts, mise à jour, version */}
    <TopNotificationStack>
      <DirectInviteToast
        invitations={incomingInvitations}
        onAccept={onAcceptInvitation}
        onDecline={onDeclineInvitation}
        onDismiss={onDismissInvitation}
        onBlock={onBlockInvitation}
        compact={currentScreen === 'GAME'}
        willSaveSolo={currentScreen === 'GAME' && !isMultiplayerMode}
      />

      {currentScreen === 'GAME' && (
        <KoraHunterAlertBanner
          show={showKoraHunterAlert}
          onDismiss={onDismissKoraHunterAlert}
        />
      )}

      {pushOptIn.visible && (
        <PushOptInBanner busy={pushOptIn.busy} onEnable={pushOptIn.enable} onLater={pushOptIn.later} />
      )}

      <NotificationViewport />

      <UpdateNotificationBanner
        updateAvailable={updateAvailable}
        isReloading={isAppReloading}
        onUpdateNow={() => forceReload(true)}
        isGameActive={isGamePlaying}
      />

      {versionStatus?.updateRecommended && versionStatus?.isProtocolCompatible !== false && !dismissedVersionBanner && (
        <div className="pointer-events-auto w-[calc(100%-1.5rem)] max-w-sm rounded-2xl border border-amber-500/50 bg-slate-900/95 p-3 text-amber-300 shadow-xl backdrop-blur-md flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 text-xs font-medium">
            <span className="text-base">🚀</span>
            <span>Nouvelle version disponible ({versionStatus.serverVersion || '2.5.22'}).</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="min-h-[44px] rounded-xl bg-amber-500 px-3 text-xs font-black text-slate-950 transition hover:bg-amber-400 active:scale-95"
            >
              Recharger
            </button>
            <button
              type="button"
              aria-label="Masquer l'avertissement"
              onClick={() => setDismissedVersionBanner(true)}
              className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-400 transition hover:text-white"
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </TopNotificationStack>

    {arrivalCode && (
      <JoinArrivalCard code={arrivalCode} initialName={localPlayerName} onJoin={onArrivalJoin} onLater={onArrivalLater} />
    )}

    {/* Deep Link Joining Overlay */}
    {deepLinkWaitState?.active && (
      <JoinProgressIndicator
        variant="overlay"
        roomCode={deepLinkWaitState.roomCode}
        elapsedSeconds={deepLinkWaitState.elapsedSeconds}
        onCancel={onCancelDeepLink}
      />
    )}

    {/* Critical Version Negotiation Overlay (Tier 1 - Strict Protocol Mismatch) */}
    {versionStatus?.isProtocolCompatible === false && (
      <div className="fixed inset-0 z-[99999] bg-slate-950/95 backdrop-blur-lg flex items-center justify-center p-4 text-center">
        <div className="max-w-md w-full bg-slate-900 border-2 border-rose-500/80 rounded-3xl p-6 shadow-2xl flex flex-col items-center gap-4">
          <div className="w-16 h-16 rounded-full bg-rose-500/20 text-rose-400 border border-rose-500/40 flex items-center justify-center text-3xl font-black">
            ⚠️
          </div>
          <h2 className="text-xl font-black text-white">Mise à jour requise</h2>
          <p className="text-xs text-slate-300 leading-relaxed">
            Une nouvelle version du jeu est disponible.
          </p>
          <p className="text-xs text-amber-400 font-bold bg-amber-500/10 border border-amber-500/20 px-3 py-2 rounded-xl">
            Recharge le jeu pour continuer.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="w-full py-3.5 rounded-2xl bg-rose-500 text-white font-black text-sm hover:bg-rose-600 transition shadow-lg cursor-pointer"
          >
            Recharger le jeu
          </button>
        </div>
      </div>
    )}

    {/* Session Takeover Overlay (Tier 1 - Strict Reconnect Conflict) */}
    {isSessionTakenOver && (
      <div className="fixed inset-0 z-[99999] bg-slate-950/95 backdrop-blur-lg flex items-center justify-center p-4 text-center">
        <div className="max-w-md w-full bg-slate-900 border-2 border-amber-500/80 rounded-3xl p-6 shadow-2xl flex flex-col items-center gap-4">
          <div className="w-16 h-16 rounded-full bg-amber-500/20 text-amber-400 border border-amber-500/40 flex items-center justify-center text-3xl font-black">
            <LogOut className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-black text-white">Jeu en cours sur un autre onglet</h2>
          <p className="text-xs text-slate-300 leading-relaxed">
            Ton compte a été connecté sur un autre onglet ou un autre appareil. Par mesure de sécurité et pour éviter les conflits, cette session a été mise en pause.
          </p>
          <p className="text-xs text-amber-400 font-bold bg-amber-500/10 border border-amber-500/20 px-3 py-2 rounded-xl">
            Si tu souhaites reprendre la partie sur cet écran, clique sur le bouton ci-dessous pour forcer la reconnexion.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="w-full py-3.5 rounded-2xl bg-amber-500 text-slate-950 font-black text-sm hover:bg-amber-400 transition shadow-lg cursor-pointer flex items-center justify-center gap-2"
          >
            <RefreshCw className="w-4 h-4" />
            Reprendre la partie ici
          </button>
        </div>
      </div>
    )}
  </>
);
