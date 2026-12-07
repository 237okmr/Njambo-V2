import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import type { NotifyOptions } from '../components/common/NotificationCenter';
import { pushNotificationService } from '../services/pushNotificationService';
import { wsService } from '../services/websocketService';
import { readCashInviteCode, recallCashInviteCode, rememberCashInviteCode, stripCashInviteParam } from '../utils/cashInvite';
import { inviteFailureMotif, reportInviteStep } from '../utils/inviteSignal';
import { storeSocialMode } from '../utils/socialCenter';

export interface DeepLinkWaitState {
  active: boolean;
  roomCode: string;
  elapsedSeconds: number;
}

export interface UseAppDeepLinksOptions {
  multiplayerRoomId?: string;
  localPlayerName: string;
  socialCenterEnabled: boolean;
  socialCenterEnabledRef: React.MutableRefObject<boolean>;
  handleJoinRoom: (roomCode: string, playerName: string) => Promise<{ success: boolean; error?: string; errorCode?: string }>;
  setIsMultiplayerMode: (open: boolean) => void;
  setShowMultiplayerHub: (open: boolean) => void;
  setCashInviteCode: (code: string | null) => void;
  setIsKoraCashOpen: (open: boolean) => void;
  setIsSocialOpen: (open: boolean) => void;
  setSocialTarget: (target: { friendSubTab?: 'FRIENDS' | 'RECEIVED' | 'SENT' } | null) => void;
  dismissInvitation: (inviteId: string) => void;
  triggerToast: (message: string) => void;
  notify: (options: string | NotifyOptions) => string | void;
}

/**
 * Gère les liens profonds (?cash=, ?join=, ?social=calls) et les clics / messages
 * reçus depuis le Service Worker pour les notifications push.
 */
export function useAppDeepLinks({
  multiplayerRoomId,
  localPlayerName,
  socialCenterEnabled,
  socialCenterEnabledRef,
  handleJoinRoom,
  setIsMultiplayerMode,
  setShowMultiplayerHub,
  setCashInviteCode,
  setIsKoraCashOpen,
  setIsSocialOpen,
  setSocialTarget,
  dismissInvitation,
  triggerToast,
  notify,
}: UseAppDeepLinksOptions) {
  // Lien d'invitation Kora Cash (?cash=CODE) : ouvre Kora Cash sur cette table, y compris après la connexion Google.
  // Le paramètre ?join= des tables gratuites n'est pas concerné.
  useEffect(() => {
    const fromUrl = readCashInviteCode(window.location.search);
    const code = fromUrl || recallCashInviteCode();
    if (!code) return;
    rememberCashInviteCode(code);
    setCashInviteCode(code);
    setIsKoraCashOpen(true);
    if (fromUrl) {
      try {
        const { pathname, hash } = window.location;
        window.history.replaceState(window.history.state, '', pathname + stripCashInviteParam(window.location.search) + hash);
      } catch {
        // Adresse non modifiable : le code reste lisible, sans conséquence.
      }
    }
  }, []);

  // ------------------------------------------------------------------
  // Liens profonds (?join=CODE) et clics sur notifications push
  // ------------------------------------------------------------------
  const currentRoomIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentRoomIdRef.current = multiplayerRoomId ? multiplayerRoomId.toUpperCase() : null;
  }, [multiplayerRoomId]);

  // 1) Lien /game/?join=CODE (app fermée puis ouverte depuis une notification, ou lien partagé).
  //    Traité UNE seule fois ; en cas d'échec ou d'annulation le hub s'ouvre avec le code prérempli.
  const deepLinkHandledRef = useRef<boolean>(false);
  const [deepLinkWaitState, setDeepLinkWaitState] = useState<DeepLinkWaitState | null>(null);

  useEffect(() => {
    if (!deepLinkWaitState?.active) return;
    const interval = setInterval(() => {
      setDeepLinkWaitState((prev) => (prev ? { ...prev, elapsedSeconds: prev.elapsedSeconds + 1 } : null));
    }, 1000);
    return () => clearInterval(interval);
  }, [deepLinkWaitState?.active]);

  const handleCancelDeepLink = useCallback(() => {
    wsService.cancelPendingJoin();
    setDeepLinkWaitState(null);
    triggerToast('Connexion à la table annulée.');
    setShowMultiplayerHub(true);
    setTimeout(() => {
      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch {
        // ignore
      }
    }, 400);
  }, [triggerToast, setShowMultiplayerHub]);

  // Lien partagé (sans notification) : une carte « Rejoindre la table de X » d'abord, un seul geste ensuite.
  const [arrivalCode, setArrivalCode] = useState<string | null>(null);
  const cleanDeepLinkUrl = useCallback(() => {
    // delay-ok: nettoyage de l'adresse du navigateur après ouverture du hub (même geste que les autres liens profonds), aucun effet sur la table
    setTimeout(() => {
      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch {
        // ignore
      }
    }, 400);
  }, []);

  useEffect(() => {
    if (deepLinkHandledRef.current) return;
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const rawCode = urlParams.get('join') || urlParams.get('room');
      if (!rawCode) return;
      const cleanCode = rawCode.replace(/[^A-Za-z0-9]/g, '').trim().toUpperCase();
      if (!cleanCode) return;
      deepLinkHandledRef.current = true;

      // Lien partagé par un joueur (WhatsApp, QR…) : pas de rejoindre automatique, la carte d'arrivée demande un seul geste.
      // Une notification d'invitation (?inv=) vaut déjà un « oui » : elle suit le chemin direct ci-dessous.
      if (!urlParams.get('inv') && wsService.getCurrentRoom()?.id !== cleanCode) {
        setArrivalCode(cleanCode);
        return;
      }

      // Ouverture depuis une notification d'invitation alors que l'app était fermée :
      // on solde l'invitation (l'invitant reçoit « accepté ») comme le fait le bouton Rejoindre.
      const inviteId = urlParams.get('inv');
      if (inviteId) {
        wsService.respondDirectInvite(inviteId, true);
      }

      setDeepLinkWaitState({ active: true, roomCode: cleanCode, elapsedSeconds: 0 });

      // Déjà assis à cette table (le lien vient d'un rafraîchissement ou d'un second clic) : rien à refaire.
      const alreadyHere = wsService.getCurrentRoom()?.id === cleanCode;
      if (alreadyHere) {
        setDeepLinkWaitState(null);
        setIsMultiplayerMode(true);
        setShowMultiplayerHub(false);
        setTimeout(() => {
          try {
            window.history.replaceState({}, document.title, window.location.pathname);
          } catch {
            // ignore
          }
        }, 400);
        return;
      }

      reportInviteStep('click'); // mesure anonyme : tentative de jointure (ici automatique, sans carte d'arrivée)
      handleJoinRoom(cleanCode, localPlayerName).then((res) => {
        setDeepLinkWaitState((prev) => {
          if (!prev || !prev.active) return null; // already cancelled
          return null;
        });
        if (res.success) {
          reportInviteStep('joined');
          triggerToast(`Table #${cleanCode} rejointe.`);
        } else {
          reportInviteStep('failed', inviteFailureMotif(res.errorCode));
          triggerToast(res.error || 'Connexion à la table impossible.');
          setShowMultiplayerHub(true); // le code reste prérempli tant que l'URL n'est pas nettoyée
        }
        // Nettoyage de l'URL une fois le résultat connu (évite tout rejeu au rechargement).
        setTimeout(() => {
          try {
            window.history.replaceState({}, document.title, window.location.pathname);
          } catch {
            // ignore
          }
        }, 400);
      });
    } catch {
      // ignore
    }
  }, [handleJoinRoom, localPlayerName, triggerToast, setShowMultiplayerHub]);

  const handleArrivalJoin = useCallback(
    (name: string) => {
      const code = arrivalCode;
      if (!code) return;
      setArrivalCode(null);
      reportInviteStep('click'); // mesure anonyme : l'invité a touché « Rejoindre la table »
      setDeepLinkWaitState({ active: true, roomCode: code, elapsedSeconds: 0 });
      handleJoinRoom(code, name).then((res) => {
        setDeepLinkWaitState(null);
        if (res.success) {
          reportInviteStep('joined');
          triggerToast(`Table #${code} rejointe.`);
        } else {
          reportInviteStep('failed', inviteFailureMotif(res.errorCode));
          triggerToast(res.error || 'Connexion à la table impossible.');
          setShowMultiplayerHub(true); // le code reste prérempli tant que l'URL n'est pas nettoyée
        }
        cleanDeepLinkUrl();
      });
    },
    [arrivalCode, handleJoinRoom, triggerToast, setShowMultiplayerHub, cleanDeepLinkUrl]
  );

  const handleArrivalLater = useCallback(() => {
    reportInviteStep('later'); // mesure anonyme : « Pas maintenant »
    setArrivalCode(null);
    setShowMultiplayerHub(true); // le code reste prérempli tant que l'URL n'est pas nettoyée
    cleanDeepLinkUrl();
  }, [setShowMultiplayerHub, cleanDeepLinkUrl]);

  // Ouverture depuis une notification d'appel alors que l'app était fermée (?social=calls&mode=free|cash) :
  // Social s'ouvre sur les invitations, dans le bon mode. Le lien est nettoyé aussitôt.
  const socialLinkHandledRef = useRef<boolean>(false);
  useEffect(() => {
    if (socialLinkHandledRef.current || !socialCenterEnabled) return;
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('social') !== 'calls') return;
      socialLinkHandledRef.current = true;
      storeSocialMode(params.get('mode') === 'cash' ? 'CASH' : 'FREE');
      setSocialTarget(null);
      setIsSocialOpen(true);
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch {
      // ignore
    }
  }, [socialCenterEnabled]);

  // 2) Messages du service worker : clic sur une notification, renouvellement d'abonnement.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const handleSwMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'PUSH_SUBSCRIPTION_CHANGED') {
        pushNotificationService.syncSubscription({ id: wsService.getLocalPlayerId(), name: localPlayerName });
        return;
      }
      if (msg.type !== 'PUSH_NOTIFICATION_CLICKED') return;

      const d = msg.data || {};
      const roomCode: string | undefined = d.roomCode ? String(d.roomCode).toUpperCase() : undefined;

      // Appel « je cherche une partie », réponse « partant » ou rendez-vous : on ouvre Social sur les invitations, dans le bon mode, sans rien faire de plus.
      if (d.type === 'SEARCH_CALL' || d.type === 'APPOINTMENT') {
        if (socialCenterEnabledRef.current) {
          storeSocialMode(d.mode === 'CASH' ? 'CASH' : 'FREE');
          setSocialTarget(null);
          setShowMultiplayerHub(false);
          setIsSocialOpen(true);
        }
        return;
      }

      // Forfait déjà prononcé : rien à rejoindre, on explique simplement.
      if (d.type === 'FORFEIT_DECLARED') {
        notify({ message: 'Tu as été déclaré forfait sur cette table.', tone: 'warning', durationMs: 6000 });
        return;
      }
      if (!roomCode) return;

      // Déjà assis à cette table : la fenêtre a juste été ramenée au premier plan, on ne rejoint pas deux fois.
      if (currentRoomIdRef.current === roomCode) return;

      // Invitation périmée : message clair plutôt qu'un échec de connexion.
      if (d.type === 'INVITATION' && typeof d.expiresAt === 'number' && wsService.getServerTime() > d.expiresAt) {
        notify({ message: 'Cette invitation a expiré.', tone: 'warning' });
        return;
      }

      // Invitation : on répond « accepté » pour que l'invitant reçoive son retour et que l'invitation soit soldée.
      if (d.type === 'INVITATION' && d.inviteId) {
        dismissInvitation(d.inviteId);
        wsService.respondDirectInvite(d.inviteId, true);
      }

      handleJoinRoom(roomCode, localPlayerName).then((res) => {
        if (res.success) {
          triggerToast(`Table #${roomCode} rejointe.`);
        } else {
          triggerToast(res.error || 'Connexion à la table impossible.');
        }
      });
    };

    navigator.serviceWorker.addEventListener('message', handleSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleSwMessage);
  }, [handleJoinRoom, localPlayerName, triggerToast, notify]);

  // 3) Retour dans l'app : on vide le tiroir de notifications (elles sont périmées) et le badge.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        pushNotificationService.clearDeliveredNotifications();
      }
    };
    onVisible();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  return {
    deepLinkWaitState,
    arrivalCode,
    handleCancelDeepLink,
    handleArrivalJoin,
    handleArrivalLater,
  };
}
