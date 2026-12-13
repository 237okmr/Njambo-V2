import React from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  Clock,
  Crown,
  Eye,
  LogOut,
  MessageCircle,
  Play,
  QrCode,
  UserPlus,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type { FriendDocument, LocalContact, MultiplayerRoom, RoomPlayer } from '../../types';
import { getPublicParamNumber } from '../../services/publicConfig';
import { FriendService } from '../../services/friendService';
import { webSocketService } from '../../services/websocketService';
import { triggerHaptic } from '../../utils/sound';
import { PlayerAvatar } from '../profile/PlayerAvatar';

export interface MultiplayerLobbyViewProps {
  room: MultiplayerRoom;
  localPlayerId: string;
  isHost: boolean;
  isHostDisconnected: boolean;
  graceSecondsLeft: number | null;
  autoStartSecondsLeft: number | null;
  isStarting: boolean;
  setIsStarting: React.Dispatch<React.SetStateAction<boolean>>;
  isLongWait: boolean;
  isLocalSpectator: boolean;
  isLocalReady: boolean;
  hasEmptySeats: boolean;
  hasMinimumHumans: boolean;
  allGuestsReady: boolean;
  canStartGame: boolean;
  connectedHumansCount: number;
  roomMaxCapacity: number;
  currentTimer: number;
  seatedPlayers: RoomPlayer[];
  spectators: RoomPlayer[];
  unreadyGuests: RoomPlayer[];
  alertSent: boolean;
  setAlertSent: React.Dispatch<React.SetStateAction<boolean>>;
  isLoggedIn: boolean;
  profileUid?: string;
  acceptedFriends: Array<FriendDocument | LocalContact>;
  pendingSentRequests: FriendDocument[];
  pendingReceivedRequests: FriendDocument[];
  friendActionPendingMap: Record<string, boolean>;
  setFriendActionPendingMap: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  friendAcceptedToast: { name: string; avatarId?: string } | null;
  setFriendAcceptedToast: React.Dispatch<React.SetStateAction<{ name: string; avatarId?: string } | null>>;
  setLocalContacts: React.Dispatch<React.SetStateAction<LocalContact[]>>;
  setHubSuccessMsg: (msg: string | null) => void;
  setHubErrorMsg: (msg: string | null) => void;
  handleSendFriendRequest: (target: { uid: string; displayName: string; avatarId?: string }) => Promise<void>;
  onStartGame: () => Promise<void>;
  onToggleReady?: (isReady: boolean) => void;
  onToggleFillWithBots: (enabled: boolean) => Promise<void>;
  onAlertUnreadyPlayers?: () => Promise<void>;
  onVoteStartWithBots?: () => Promise<void>;
  onClaimHost?: () => Promise<boolean>;
  onKickPlayer?: (playerId: string) => Promise<void>;
  onWhatsAppShare: () => void;
  onOpenTableQr: () => void;
  onLeaveLobby: () => void;
  testEnvBanner?: React.ReactNode;
}

/**
 * Vue du salon multijoueur actif (Scénario A : bannières hôte/compte à rebours, résumé de table, sièges, observateurs et partage).
 */
export const MultiplayerLobbyView: React.FC<MultiplayerLobbyViewProps> = ({
  room,
  localPlayerId,
  isHost,
  isHostDisconnected,
  graceSecondsLeft,
  autoStartSecondsLeft,
  isStarting,
  setIsStarting,
  isLongWait,
  isLocalSpectator,
  isLocalReady,
  hasEmptySeats,
  hasMinimumHumans,
  allGuestsReady,
  canStartGame,
  connectedHumansCount,
  roomMaxCapacity,
  currentTimer,
  seatedPlayers,
  spectators,
  unreadyGuests,
  alertSent,
  setAlertSent,
  isLoggedIn,
  profileUid,
  acceptedFriends,
  pendingSentRequests,
  pendingReceivedRequests,
  friendActionPendingMap,
  setFriendActionPendingMap,
  friendAcceptedToast,
  setFriendAcceptedToast,
  setLocalContacts,
  setHubSuccessMsg,
  setHubErrorMsg,
  handleSendFriendRequest,
  onStartGame,
  onToggleReady,
  onToggleFillWithBots,
  onAlertUnreadyPlayers,
  onVoteStartWithBots,
  onClaimHost,
  onKickPlayer,
  onWhatsAppShare,
  onOpenTableQr,
  onLeaveLobby,
  testEnvBanner,
}) => {
  return (
    <main className="flex-1 overflow-y-auto no-scrollbar p-3.5 sm:p-6 max-w-lg mx-auto w-full flex flex-col gap-4">
      {testEnvBanner}

      {/* Real-time Friend Acceptance Toast Banner in Lobby */}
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

      {/* Host Absent in Grace Period (e.g. sharing WhatsApp) */}
      {!isHost && isHostDisconnected && graceSecondsLeft !== null && graceSecondsLeft > 0 && (
        <div className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-between gap-3 shadow-xl animate-pulse">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0 border border-amber-500/30">
              <Clock className="w-4.5 h-4.5 animate-spin text-amber-400" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-black text-amber-200 truncate">
                L'hôte a quitté l'app quelques instants, la table l'attend
              </span>
              <span className="text-xs text-amber-300/90 truncate">
                Temps restant : {graceSecondsLeft}s
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Host Disconnected Alert Banner (After Grace Period Expired) */}
      {!isHost && isHostDisconnected && (graceSecondsLeft === null || graceSecondsLeft <= 0) && (
        <div className="p-3.5 rounded-2xl bg-rose-500/15 border border-rose-500/40 flex items-center justify-between gap-3 shadow-xl">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-rose-500/20 text-rose-300 flex items-center justify-center shrink-0 border border-rose-500/30">
              <AlertCircle className="w-4.5 h-4.5 text-rose-400" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-black text-rose-200 truncate">
                ⚠️ L'hôte est déconnecté
              </span>
              <span className="text-xs text-rose-300/90 truncate">
                Reprends l'organisation du salon pour lancer la partie.
              </span>
            </div>
          </div>
          {onClaimHost && (
            <button
              type="button"
              id="btn-claim-disconnected-host"
              onClick={async () => {
                await onClaimHost();
              }}
              className="h-8 px-3 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 text-slate-950 text-xs font-black shrink-0 transition active:scale-95 cursor-pointer shadow-md hover:brightness-110"
            >
              Devenir hôte
            </button>
          )}
        </div>
      )}

      {/* Host Inactivity Alert Banner (When Host is connected but idle) */}
      {graceSecondsLeft !== null && graceSecondsLeft > 0 && !isHostDisconnected && (
        <div className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-between gap-3 shadow-xl animate-pulse">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0 border border-amber-500/30">
              <Clock className="w-4.5 h-4.5 animate-spin text-amber-400" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-black text-amber-200 truncate">
                {isHost ? '⚠️ Inactivité détectée !' : '⚠️ L’hôte est inactif...'}
              </span>
              <span className="text-xs text-amber-300/90 truncate">
                {isHost
                  ? `Transféré dans ${graceSecondsLeft}s si non lancé`
                  : `Transfert du rôle d'hôte dans ${graceSecondsLeft}s`}
              </span>
            </div>
          </div>
          {!isHost && (
            <button
              type="button"
              id="btn-emergency-claim-start"
              onClick={async () => {
                setIsStarting(true);
                try {
                  if (onClaimHost) {
                    await onClaimHost();
                  }
                  await onStartGame();
                } catch {
                  setIsStarting(false);
                }
              }}
              className="h-8 px-3 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 text-slate-950 text-xs font-black shrink-0 transition active:scale-95 cursor-pointer shadow-md hover:brightness-110"
            >
              Lancer quand même
            </button>
          )}
        </div>
      )}

      {/* Public Room Auto-Start Countdown Alert Banner */}
      {room.autoStartCountdownAt && autoStartSecondsLeft !== null && autoStartSecondsLeft > 0 && (
        <div
          id="banner-autostart-countdown"
          className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-between gap-3 shadow-xl animate-pulse"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0 border border-amber-500/30 font-black text-sm">
              {autoStartSecondsLeft}s
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-black text-amber-200 truncate">
                {isHost
                  ? `La partie démarre dans ${autoStartSecondsLeft} s (tu peux aussi appuyer sur Lancer)`
                  : `La partie démarre dans ${autoStartSecondsLeft} s`}
              </span>
              <span className="text-xs text-amber-300/90 truncate">
                {isHost
                  ? 'Table publique prête · Démarrage automatique imminent, ou appuie sur Lancer'
                  : 'Table publique prête · Démarrage automatique'}
              </span>
            </div>
          </div>
          {isHost && canStartGame && (
            <button
              type="button"
              id="btn-banner-start-now"
              disabled={isStarting}
              onClick={async () => {
                setIsStarting(true);
                try {
                  await onStartGame();
                } catch {
                  setIsStarting(false);
                }
              }}
              className="h-8 px-3 rounded-xl bg-gradient-to-r from-emerald-400 to-emerald-500 text-slate-950 text-xs font-black shrink-0 transition active:scale-95 cursor-pointer shadow-md hover:brightness-110 flex items-center gap-1"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Lancer</span>
            </button>
          )}
        </div>
      )}

      {/* Room Summary Card */}
      <div className="p-4 rounded-2xl bg-gradient-to-br from-slate-900 to-slate-800 border border-slate-800 shadow-xl flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col items-center justify-center shrink-0">
              <span className="text-xs font-black uppercase tracking-wider text-amber-400">Code</span>
              <span className="text-lg font-black text-white tracking-wider">{room.id}</span>
            </div>
            <div className="flex flex-col">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-sm font-black text-white truncate max-w-[140px]">
                  Table de {room.hostName}
                </span>
                <span className="text-xs font-bold px-1.5 py-0.2 rounded-full bg-slate-500/20 text-slate-300 border border-slate-500/30">
                  {room.isPublic !== false ? 'Public' : 'Privé'}
                </span>
                {/* Badge 100 % humains vs Mixte */}
                <span
                  className={`text-xs font-black px-2 py-0.5 rounded-full border ${
                    !room.fillWithBots
                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                      : 'bg-slate-500/20 text-slate-300 border-slate-500/40'
                  }`}
                >
                  {!room.fillWithBots ? '👥 100 % humains' : '🤖 Mode mixte'}
                </span>
                {room.cash && (
                  <span id="lobby-cash-badge" className="text-xs font-black px-2 py-0.5 rounded-full border bg-amber-500/20 text-amber-300 border-amber-500/40">
                    Kora Cash
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-400 mt-1 flex-wrap">
                <span>
                  Mise : <strong className="text-amber-400">{room.baseBet} {room.cash ? 'FCFA' : 'jetons'}</strong>
                </span>
                <span>·</span>
                {room.cash ? (
                  <span>
                    Commission : <strong className="text-amber-300">{room.cash.rakePercent} % du pot gagné</strong>
                  </span>
                ) : (
                  <span>
                    Capital : <strong className="text-amber-300">{room.initialCapital || 100} jetons</strong>
                  </span>
                )}
                <span>·</span>
                <span>
                  Temps par tour : <strong className="text-white">{currentTimer}s</strong>
                </span>
              </div>
            </div>
          </div>

          {/* Ready / Start Button */}
          <div>
            {!isHost && (
              isLocalSpectator ? (
                hasEmptySeats && onToggleReady ? (
                  <button
                    type="button"
                    id="btn-spectator-take-seat"
                    onClick={() => {
                      onToggleReady(true);
                      triggerHaptic('medium');
                    }}
                    className="h-10 px-4 rounded-xl text-xs font-black bg-gradient-to-r from-emerald-400 to-emerald-500 text-slate-950 flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer shadow-lg shadow-emerald-500/20 hover:brightness-110"
                    title="Prendre place sur un siège libre à la table"
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Prendre un siège 🪑</span>
                  </button>
                ) : (
                  <span className="h-10 px-3 rounded-xl text-xs font-bold bg-slate-950/80 border border-slate-500/30 text-slate-300 flex items-center justify-center gap-1.5">
                    <Eye className="w-3.5 h-3.5" />
                    <span>Observateur</span>
                  </span>
                )
              ) : (
                <div className="flex flex-col items-end gap-1.5">
                  {onToggleReady && (
                    <button
                      type="button"
                      id="btn-toggle-ready"
                      onClick={() => {
                        onToggleReady(!isLocalReady);
                        triggerHaptic('medium');
                      }}
                      className={`h-10 px-4 rounded-xl text-xs font-black flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer shadow-lg ${
                        isLocalReady
                          ? 'bg-emerald-500 text-slate-950 shadow-emerald-500/20'
                          : 'bg-slate-800 text-white border border-slate-700 hover:bg-slate-700'
                      }`}
                    >
                      <Check className={`w-3.5 h-3.5 ${isLocalReady ? 'text-slate-950' : 'text-slate-400'}`} />
                      <span>{isLocalReady ? 'Prêt !' : 'Je suis prêt'}</span>
                    </button>
                  )}
                  <span
                    id="lobby-non-host-status"
                    className={`text-xs font-semibold flex items-center gap-1 text-right ${
                      room.autoStartCountdownAt ? 'text-amber-300 animate-pulse' : 'text-slate-400'
                    }`}
                  >
                    {room.autoStartCountdownAt && <Clock className="w-3 h-3 text-amber-400 animate-spin" />}
                    {room.autoStartCountdownAt
                      ? `La partie démarre dans ${autoStartSecondsLeft !== null ? autoStartSecondsLeft : Math.max(0, Math.ceil((room.autoStartCountdownAt - webSocketService.getServerTime()) / 1000))} s`
                      : "En attente que l'hôte lance la partie"}
                  </span>
                </div>
              )
            )}

            {isHost && (
              <div className="flex flex-col items-end gap-1.5">
                <div className="flex items-center gap-2">
                  {!allGuestsReady && hasMinimumHumans && onAlertUnreadyPlayers && (
                    <button
                      type="button"
                      id="btn-alert-unready-players-header"
                      onClick={async () => {
                        try {
                          await onAlertUnreadyPlayers();
                          setAlertSent(true);
                          triggerHaptic('heavy');
                          setTimeout(() => setAlertSent(false), getPublicParamNumber('uiToastDurationMs'));
                        } catch (err) {
                          console.error(err);
                        }
                      }}
                      className="h-10 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/40 text-xs font-bold flex items-center gap-1.5 transition active:scale-95 cursor-pointer shadow"
                      title="Alerter les joueurs assis qui ne sont pas encore prêts"
                    >
                      {alertSent ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">Alerte envoyée !</span>
                        </>
                      ) : (
                        <>
                          <Zap className="w-3.5 h-3.5 text-amber-400 animate-bounce" />
                          <span>Alerter ({unreadyGuests.length})</span>
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    id="btn-start-multiplayer-game"
                    disabled={!canStartGame || isStarting}
                    onClick={async () => {
                      setIsStarting(true);
                      try {
                        await onStartGame();
                      } catch {
                        setIsStarting(false);
                      }
                    }}
                    title={
                      !hasMinimumHumans
                        ? 'Au moins 2 joueurs requis'
                        : !allGuestsReady
                        ? `En attente de : ${unreadyGuests.map((g) => g.name).join(', ')}`
                        : !room.fillWithBots && connectedHumansCount < roomMaxCapacity
                        ? `Lancer à ${connectedHumansCount} joueurs : les places libres se fermeront`
                        : 'Lancer la partie'
                    }
                    className={`h-10 px-5 rounded-xl text-xs font-black flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer shadow-lg ${
                      canStartGame && !isStarting
                        ? 'bg-gradient-to-r from-emerald-400 to-emerald-500 text-slate-950 hover:from-emerald-300 shadow-emerald-500/20'
                        : 'bg-slate-800 text-slate-500 cursor-not-allowed border border-slate-700'
                    }`}
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>
                      {isStarting
                        ? 'Lancement...'
                        : !hasMinimumHumans
                        ? `En attente (${connectedHumansCount}/${roomMaxCapacity})`
                        : !allGuestsReady
                        ? `En attente (${unreadyGuests.length})`
                        : room.autoStartCountdownAt && autoStartSecondsLeft !== null
                        ? `Lancer (${autoStartSecondsLeft}s)`
                        : !room.fillWithBots && connectedHumansCount < roomMaxCapacity
                        ? `Lancer à ${connectedHumansCount}`
                        : 'Lancer'}
                    </span>
                  </button>
                </div>

                {room.isPublic !== false && room.autoStartCountdownAt && (
                  <span
                    id="lobby-host-autostart-status"
                    className="text-xs text-amber-300 font-semibold flex items-center gap-1 text-right animate-pulse"
                  >
                    <Clock className="w-3 h-3 text-amber-400 animate-spin" />
                    {`La partie démarre dans ${autoStartSecondsLeft !== null ? autoStartSecondsLeft : Math.max(0, Math.ceil((room.autoStartCountdownAt - webSocketService.getServerTime()) / 1000))} s (tu peux aussi appuyer sur Lancer)`}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Host or Guest Emergency Action: Switch or Vote Bots */}
        {!room.fillWithBots && !room.cash && (
          <div className={`pt-2 border-t flex items-center justify-between gap-2 ${isLongWait ? 'border-amber-700/60' : 'border-slate-800'}`}>
            <span className={`text-xs flex items-center gap-1 ${isLongWait ? 'text-amber-300 font-bold' : 'text-slate-400'}`}>
              {isLongWait && <Clock className="w-3 h-3 animate-pulse" />}
              {isHost
                ? "L'attente est trop longue ?"
                : (room.botVotes && room.botVotes.length > 0)
                ? `Vote bots en cours (${room.botVotes.length} vote${room.botVotes.length > 1 ? 's' : ''})`
                : "L'attente est trop longue ?"}
            </span>
            <button
              type="button"
              id="btn-toggle-fill-bots"
              onClick={() => {
                if (isHost) {
                  onToggleFillWithBots(true);
                } else if (onVoteStartWithBots) {
                  onVoteStartWithBots();
                } else {
                  onToggleFillWithBots(true);
                }
              }}
              className={`h-8 px-3 rounded-lg border text-xs font-bold flex items-center gap-1.5 cursor-pointer transition active:scale-95 ${
                isLongWait
                  ? 'bg-amber-500/30 hover:bg-amber-500/40 text-amber-200 border-amber-500/60 animate-pulse'
                  : !isHost && room.botVotes?.includes(localPlayerId)
                  ? 'bg-slate-600/40 text-slate-200 border-slate-500/60'
                  : 'bg-slate-500/20 hover:bg-slate-500/30 text-slate-300 border-slate-500/40'
              }`}
            >
              <Bot className="w-3.5 h-3.5 text-slate-400" />
              <span>
                {isHost
                  ? '+ Remplir avec des bots'
                  : !isHost && room.botVotes?.includes(localPlayerId)
                  ? '✓ Vote enregistré'
                  : '+ Voter pour les bots'}
              </span>
            </button>
          </div>
        )}

        {/* Active Variants Badges */}
        <div className="flex items-center gap-2 pt-2 border-t border-slate-800/80 text-xs flex-wrap">
          <span className="text-slate-400 font-medium">Règles :</span>
          <span className="px-2 py-0.5 rounded-md bg-slate-800 text-amber-300 font-bold border border-slate-700">
            Trois 7 (toujours actif)
          </span>
          {room.enableDoubleKora && (
            <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30">
              Double Kora (×4)
            </span>
          )}
          {room.enableUnder21 && (
            <span className="px-2 py-0.5 rounded-md bg-slate-500/20 text-slate-300 font-bold border border-slate-500/30">
              Moins de 21
            </span>
          )}
        </div>
      </div>

      {/* Players Seats Grid */}
      <div className="flex flex-col gap-2">
        <span className="text-xs font-black text-slate-400 uppercase tracking-wider">
          Joueurs à la table ({roomMaxCapacity} max)
        </span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {seatedPlayers.map((p, idx) => {
            const isMe = p.id === localPlayerId || (Boolean(profileUid) && p.id === profileUid);
            const isFriend = acceptedFriends.some((f: any) => (f.friendUid || f.id) === p.id);
            const isPendingSent = pendingSentRequests.some((f) => f.friendUid === p.id);
            const isPendingReceived = pendingReceivedRequests.some((f) => f.friendUid === p.id);
            const isActing = Boolean(friendActionPendingMap[p.id]);

            return (
              <div
                key={`${p.id || 'player'}_${idx}`}
                className={`p-3 rounded-2xl border flex items-center justify-between gap-3 transition ${
                  isMe
                    ? 'bg-amber-500/10 border-amber-500/40 shadow-sm'
                    : p.isHuman
                    ? 'bg-slate-900 border-slate-800'
                    : 'bg-slate-900/50 border-slate-800/60 opacity-80'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="relative shrink-0">
                    <PlayerAvatar
                      avatarId={(p.avatarSeed as any) || 'avatar_1'}
                      size="sm"
                      className="w-9 h-9"
                    />
                    {p.isHost && (
                      <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-amber-400 text-slate-950 flex items-center justify-center shadow">
                        <Crown className="w-2.5 h-2.5" />
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="text-xs font-black text-white truncate max-w-[100px]">{p.name}</span>
                      {isMe && (
                        <span className="text-xs font-black px-1 rounded bg-amber-400 text-slate-950 uppercase">
                          Moi
                        </span>
                      )}
                      {isMe && isLoggedIn && (
                        <span className="text-xs font-black px-1 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-0.5" title="Google lié">
                          <Check className="w-2 h-2" /> Google
                        </span>
                      )}
                    </div>
                    <span className="text-xs text-slate-400 truncate">
                      {p.isHost ? 'Hôte' : p.isHuman ? 'Humain' : 'Robot'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!isMe && p.isHuman && (
                    isFriend ? (
                      <span
                        className="h-7 px-2 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-xs font-bold flex items-center gap-1 select-none"
                        title="Ce joueur fait partie de tes amis"
                      >
                        <Check className="w-3 h-3 text-emerald-400" />
                        <span>Ami</span>
                      </span>
                    ) : isPendingSent ? (
                      <span
                        className="h-7 px-2 rounded-lg bg-amber-500/15 text-amber-300 border border-amber-500/30 text-xs font-bold flex items-center gap-1 select-none"
                        title="Demande d'ami envoyée, en attente d'acceptation"
                      >
                        <Clock className="w-3 h-3 text-amber-400 animate-pulse" />
                        <span>En attente</span>
                      </span>
                    ) : isPendingReceived ? (
                      <button
                        type="button"
                        disabled={isActing}
                        onClick={async () => {
                          if (profileUid) {
                            setFriendActionPendingMap((prev) => ({ ...prev, [p.id]: true }));
                            try {
                              await FriendService.acceptCloudFriendRequest(profileUid, p.id, p.name, (p as any).avatarSeed || (p as any).avatarId);
                              setHubSuccessMsg(`Demande acceptée ! ${p.name} est maintenant ton ami.`);
                              triggerHaptic('success');
                              setTimeout(() => setHubSuccessMsg(null), getPublicParamNumber('uiToastLongDurationMs'));
                            } catch (e: any) {
                              setHubErrorMsg(e?.message || "La demande n'a pas pu être acceptée. Réessaie.");
                            } finally {
                              setFriendActionPendingMap((prev) => ({ ...prev, [p.id]: false }));
                            }
                          }
                        }}
                        className="h-7 px-2 rounded-lg bg-gradient-to-r from-emerald-500 to-emerald-600 text-slate-950 text-xs font-bold hover:brightness-110 transition cursor-pointer shadow-xs"
                        title="Accepter la demande d'ami"
                      >
                        {isActing ? '...' : 'Accepter'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isActing}
                        onClick={async () => {
                          if (isLoggedIn && profileUid) {
                            await handleSendFriendRequest({
                              uid: p.id,
                              displayName: p.name,
                              avatarId: p.avatarSeed,
                            });
                          } else {
                            FriendService.addLocalContact({
                              id: p.id,
                              name: p.name,
                              avatarSeed: p.avatarSeed,
                            });
                            setLocalContacts(FriendService.getLocalContacts());
                            triggerHaptic('success');
                          }
                        }}
                        className="h-7 px-2 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/40 text-xs font-bold hover:bg-amber-500 hover:text-slate-950 transition cursor-pointer flex items-center gap-1"
                        title="Ajouter en ami"
                      >
                        <UserPlus className="w-3 h-3" />
                        <span>{isActing ? '...' : '+ Ami'}</span>
                      </button>
                    )
                  )}

                  {p.isHost ? (
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                      Hôte
                    </span>
                  ) : p.isReady ? (
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
                      <Check className="w-2.5 h-2.5" /> Prêt
                    </span>
                  ) : (
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700">
                      Attente
                    </span>
                  )}
                  {room.hostId === localPlayerId && !p.isHost && p.isHuman && onKickPlayer && (
                    <button
                      type="button"
                      onClick={() => onKickPlayer(p.id)}
                      className="ml-1 text-slate-500 hover:text-rose-400 p-1 rounded-full hover:bg-rose-500/10 transition cursor-pointer"
                      title="Expulser ce joueur"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {Array.from({ length: Math.max(0, roomMaxCapacity - seatedPlayers.length) }).map((_, idx) => (
            <div
              key={`empty_seat_${idx}`}
              className="p-3 rounded-2xl border border-dashed border-slate-800 bg-slate-900/30 flex items-center justify-between gap-3 text-slate-600"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full border border-dashed border-slate-700 bg-slate-800 flex items-center justify-center text-slate-600 text-xs">
                  👤
                </div>
                <div className="flex flex-col">
                  <span className="text-xs font-semibold text-slate-500">Siège libre</span>
                  <span className="text-xs text-slate-600">
                    {room.fillWithBots ? 'Complété par un bot au lancement' : 'En attente d’un joueur...'}
                  </span>
                </div>
              </div>
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-800 text-slate-600 border border-slate-800">
                Libre
              </span>
            </div>
          ))}
        </div>

        {/* Dedicated Spectators Area in Lobby */}
        {spectators.length > 0 && (
          <div className="p-3 rounded-2xl bg-slate-950/60 border border-slate-800 flex flex-col gap-2 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-400 flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5" />
                <span>Observateurs en direct ({spectators.length})</span>
              </span>
              {isLocalSpectator && (
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-950 text-slate-300 border border-slate-500/30">
                  Tu es observateur
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {spectators.map((spec, idx) => {
                const isMe = spec.id === localPlayerId;
                return (
                  <div
                    key={`${spec.id}_${idx}`}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs ${
                      isMe
                        ? 'bg-slate-950/80 border border-slate-500/40 text-slate-200'
                        : 'bg-slate-900 border border-slate-800 text-slate-300'
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full bg-slate-400 shrink-0" />
                    <span className="font-semibold truncate max-w-[120px]">
                      {spec.name.replace(/\s*\(Obs\)$/, '')}
                    </span>
                    {isMe && (
                      <span className="text-xs font-black text-slate-300 uppercase">(Moi)</span>
                    )}
                    {room.hostId === localPlayerId && !isMe && onKickPlayer && (
                      <button
                        type="button"
                        onClick={() => onKickPlayer(spec.id)}
                        className="ml-1 text-slate-500 hover:text-rose-400 p-0.5 rounded-full hover:bg-rose-500/10 transition cursor-pointer"
                        title="Expulser cet observateur"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* WhatsApp Direct Invite Banner */}
      <button
        type="button"
        onClick={onWhatsAppShare}
        className="w-full p-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs flex items-center justify-between gap-2 shadow-lg shadow-emerald-600/20 transition active:scale-98 cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <MessageCircle className="w-5 h-5" />
          <span className="text-left">Inviter un ami sur WhatsApp en 1 clic</span>
        </div>
        <span className="px-2 py-0.5 rounded-full bg-white/20 text-xs">Partager</span>
      </button>

      <button
        type="button"
        id="btn-table-qr-banner"
        onClick={() => { triggerHaptic('light'); onOpenTableQr(); }}
        className="w-full p-3 rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-bold text-xs flex items-center justify-center gap-2 transition active:scale-98 cursor-pointer"
      >
        <QrCode className="w-4 h-4 text-amber-400" />
        <span>Ils sont à côté de toi ? Afficher le QR code</span>
      </button>

      {/* Bottom Leave Table Button for mobile ergonomics */}
      <button
        type="button"
        id="btn-leave-lobby-bottom"
        onClick={onLeaveLobby}
        className="w-full py-2.5 px-4 rounded-xl border border-rose-500/20 bg-rose-500/5 hover:bg-rose-500/10 text-rose-300 font-bold text-xs flex items-center justify-center gap-1.5 transition active:scale-98 cursor-pointer mb-6"
      >
        <LogOut className="w-3.5 h-3.5 text-rose-400" />
        <span>Quitter cette table</span>
      </button>
    </main>
  );
};
