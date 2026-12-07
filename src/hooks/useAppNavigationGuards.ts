import { useEffect, useRef } from 'react';
import type React from 'react';
import type { GamePhase } from '../types';
import { notificationScreen } from './useNotificationHistory';
import { consumeBackLayer } from '../utils/backLayers';
import { triggerHaptic } from '../utils/sound';

export interface UseAppNavigationGuardsOptions {
  currentScreen: 'HOME' | 'GAME';
  routePathRef: React.MutableRefObject<string>;
  isOnlineActive: boolean;
  multiplayerStatus?: string;
  soloGamePhase: GamePhase;
  showQuitModal: boolean;
  setShowQuitModal: (open: boolean) => void;
  showHomeModeSheet: boolean;
  setShowHomeModeSheet: (open: boolean) => void;
  showRulesModal: boolean;
  setShowRulesModal: (open: boolean) => void;
  showSavedSessionsModal: boolean;
  setShowSavedSessionsModal: (open: boolean) => void;
  showSetupModal: boolean;
  setShowSetupModal: (open: boolean) => void;
  showTestModeModal: boolean;
  setShowTestModeModal: (open: boolean) => void;
  showInstallModal: boolean;
  setShowInstallModal: (open: boolean) => void;
  isNotificationScreenOpen: boolean;
  isProfileModalOpen: boolean;
  setIsProfileModalOpen: (open: boolean) => void;
  isLeaderboardOpen: boolean;
  setIsLeaderboardOpen: (open: boolean) => void;
  isKoraCashOpen: boolean;
  setIsKoraCashOpen: (open: boolean) => void;
  isSocialOpen: boolean;
  setIsSocialOpen: (open: boolean) => void;
  showMultiplayerHub: boolean;
  setShowMultiplayerHub: (open: boolean) => void;
  showMultiplayerLobby: boolean;
  setShowMultiplayerLobby: (open: boolean) => void;
  handleLeaveMultiplayer: () => void;
  triggerToast: (message: string) => void;
}

/**
 * Protège l'utilisateur contre les sorties accidentelles (bouton Retour mobile,
 * fermeture/rechargement de l'onglet en pleine partie, touche Échap).
 */
export function useAppNavigationGuards({
  currentScreen,
  routePathRef,
  isOnlineActive,
  multiplayerStatus,
  soloGamePhase,
  showQuitModal,
  setShowQuitModal,
  showHomeModeSheet,
  setShowHomeModeSheet,
  showRulesModal,
  setShowRulesModal,
  showSavedSessionsModal,
  setShowSavedSessionsModal,
  showSetupModal,
  setShowSetupModal,
  showTestModeModal,
  setShowTestModeModal,
  showInstallModal,
  setShowInstallModal,
  isNotificationScreenOpen,
  isProfileModalOpen,
  setIsProfileModalOpen,
  isLeaderboardOpen,
  setIsLeaderboardOpen,
  isKoraCashOpen,
  setIsKoraCashOpen,
  isSocialOpen,
  setIsSocialOpen,
  showMultiplayerHub,
  setShowMultiplayerHub,
  showMultiplayerLobby,
  setShowMultiplayerLobby,
  handleLeaveMultiplayer,
  triggerToast,
}: UseAppNavigationGuardsOptions): void {
  const rearmBackGuard = () => {
    window.history.pushState({ njamboBack: 'active' }, '', routePathRef.current);
  };

  // Sur l'accueil, le premier appui reste sur la sentinelle : un second appui quitte vraiment le jeu.
  const exitWindowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeExitWindow = () => {
    if (exitWindowTimerRef.current === null) return;
    clearTimeout(exitWindowTimerRef.current);
    exitWindowTimerRef.current = null;
    rearmBackGuard();
  };

  // Jalon 2: Accidental Navigation Guard (Popstate / Mobile Android Back Button / Swiping)
  useEffect(() => {
    // Un écran s'ouvre pendant la fenêtre de sortie : le prochain Retour doit le fermer, pas quitter le jeu.
    closeExitWindow();

    const handlePopState = () => {
      // 1. If any overlay modal is open, dismiss it first in priority order
      if (showQuitModal) {
        setShowQuitModal(false);
        rearmBackGuard();
        return;
      }
      if (showHomeModeSheet) {
        setShowHomeModeSheet(false);
        rearmBackGuard();
        return;
      }
      if (showRulesModal) {
        setShowRulesModal(false);
        rearmBackGuard();
        return;
      }
      // Fenêtre ouverte à l'intérieur d'un écran : elle se ferme avant l'écran lui-même
      if (consumeBackLayer()) {
        rearmBackGuard();
        return;
      }
      if (showSavedSessionsModal) {
        setShowSavedSessionsModal(false);
        rearmBackGuard();
        return;
      }
      if (showSetupModal) {
        setShowSetupModal(false);
        rearmBackGuard();
        return;
      }
      if (showTestModeModal) {
        setShowTestModeModal(false);
        rearmBackGuard();
        return;
      }
      if (isNotificationScreenOpen) {
        notificationScreen.close();
        rearmBackGuard();
        return;
      }
      if (isLeaderboardOpen) {
        setIsLeaderboardOpen(false);
        rearmBackGuard();
        return;
      }
      if (isProfileModalOpen) {
        setIsProfileModalOpen(false);
        rearmBackGuard();
        return;
      }
      if (isKoraCashOpen) {
        setIsKoraCashOpen(false);
        rearmBackGuard();
        return;
      }
      if (isSocialOpen) {
        setIsSocialOpen(false);
        rearmBackGuard();
        return;
      }
      if (showInstallModal) {
        setShowInstallModal(false);
        rearmBackGuard();
        return;
      }
      if (showMultiplayerLobby) {
        handleLeaveMultiplayer();
        rearmBackGuard();
        return;
      }
      if (showMultiplayerHub) {
        setShowMultiplayerHub(false);
        rearmBackGuard();
        return;
      }

      // 2. If inside GAME screen, prevent abrupt exit and open confirmation modal
      if (currentScreen === 'GAME') {
        rearmBackGuard();
        setShowQuitModal(true);
        triggerToast('Partie en cours : confirme pour quitter.');
        triggerHaptic('light');
        return;
      }

      // 3. If on HOME screen, require double-press within 2 seconds to quit
      if (currentScreen === 'HOME') {
        triggerToast('Appuie à nouveau pour quitter');
        triggerHaptic('light');
        // delay-ok: fenêtre du double appui pour quitter le jeu, pas un délai de jeu
        exitWindowTimerRef.current = setTimeout(closeExitWindow, 2000);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [
    currentScreen,
    showQuitModal,
    showHomeModeSheet,
    showRulesModal,
    showSavedSessionsModal,
    showSetupModal,
    showTestModeModal,
    showInstallModal,
    isNotificationScreenOpen,
    isProfileModalOpen,
    isLeaderboardOpen,
    isKoraCashOpen,
    isSocialOpen,
    showMultiplayerHub,
    showMultiplayerLobby,
    setIsProfileModalOpen,
    setIsLeaderboardOpen,
    setShowInstallModal,
    setShowMultiplayerHub,
    setShowMultiplayerLobby,
    handleLeaveMultiplayer,
    triggerToast,
  ]);

  // Jalon 2: Accidental Tab Close / Reload Guard (beforeunload)
  useEffect(() => {
    const isGameActive =
      currentScreen === 'GAME' &&
      ((isOnlineActive && multiplayerStatus === 'PLAYING') ||
        (!isOnlineActive && soloGamePhase === 'PLAYING'));

    if (!isGameActive) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = 'Une manche est en cours. Si tu quittes, tu risques un forfait.';
      return e.returnValue;
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [currentScreen, isOnlineActive, multiplayerStatus, soloGamePhase]);

  // Jalon 2: Keyboard Escape Key Guard
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showQuitModal) {
          setShowQuitModal(false);
          return;
        }
        if (showHomeModeSheet) {
          setShowHomeModeSheet(false);
          return;
        }
        if (showRulesModal) {
          setShowRulesModal(false);
          return;
        }
        if (consumeBackLayer()) {
          return;
        }
        if (showSavedSessionsModal) {
          setShowSavedSessionsModal(false);
          return;
        }
        if (showSetupModal) {
          setShowSetupModal(false);
          return;
        }
        if (showTestModeModal) {
          setShowTestModeModal(false);
          return;
        }
        if (isNotificationScreenOpen) {
          notificationScreen.close();
          return;
        }
        if (isLeaderboardOpen) {
          setIsLeaderboardOpen(false);
          return;
        }
        if (isProfileModalOpen) {
          setIsProfileModalOpen(false);
          return;
        }
        if (isKoraCashOpen) {
          setIsKoraCashOpen(false);
          return;
        }
        if (isSocialOpen) {
          setIsSocialOpen(false);
          return;
        }
        if (showMultiplayerHub || showMultiplayerLobby) {
          setShowMultiplayerHub(false);
          setShowMultiplayerLobby(false);
          return;
        }
        if (currentScreen === 'GAME') {
          setShowQuitModal(true);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    currentScreen,
    showQuitModal,
    showHomeModeSheet,
    showRulesModal,
    showSavedSessionsModal,
    showSetupModal,
    showTestModeModal,
    isNotificationScreenOpen,
    isLeaderboardOpen,
    isProfileModalOpen,
    isKoraCashOpen,
    isSocialOpen,
    showMultiplayerHub,
    showMultiplayerLobby,
    setIsLeaderboardOpen,
    setIsProfileModalOpen,
    setShowMultiplayerHub,
    setShowMultiplayerLobby,
  ]);
}
