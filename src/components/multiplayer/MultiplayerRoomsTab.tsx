import React from 'react';
import {
  Clock,
  Eye,
  Globe,
  RefreshCw,
  Sliders,
  UserPlus,
  Users,
} from 'lucide-react';
import type { PublicRoomSummary } from '../../types';
import type { QuickPillarFilter } from './MultiplayerScreen';
import { triggerHaptic } from '../../utils/sound';
import { PlayerAvatar } from '../profile/PlayerAvatar';

export interface MultiplayerRoomsTabProps {
  quickFilter: QuickPillarFilter;
  setQuickFilter: (filter: QuickPillarFilter) => void;
  hasActiveAdvancedFilters: boolean;
  onOpenAdvancedFilters: () => void;
  isRefreshingRooms: boolean;
  onRefreshRooms: () => void;
  filteredRooms: PublicRoomSummary[];
  isLoading: boolean;
  onOpenCreateModal: () => void;
  onJoinRoomCode: (roomId: string) => void;
}

/**
 * Pilier 2 du hub multijoueur : barre de filtres rapides/avancés et liste des salons publics en direct.
 */
export const MultiplayerRoomsTab: React.FC<MultiplayerRoomsTabProps> = ({
  quickFilter,
  setQuickFilter,
  hasActiveAdvancedFilters,
  onOpenAdvancedFilters,
  isRefreshingRooms,
  onRefreshRooms,
  filteredRooms,
  isLoading,
  onOpenCreateModal,
  onJoinRoomCode,
}) => {
  const activeRooms = filteredRooms.filter((r) => !r.hostAbsent);
  const waitingRooms = filteredRooms.filter((r) => r.hostAbsent);

  const renderRoomCard = (r: PublicRoomSummary, idx: number) => {
    const isLobby = r.status === 'LOBBY';
    const isPlaying = r.status === 'PLAYING' || r.status === 'PARTIE_OVER' || r.status === 'MANCHE_OVER';
    const isLobbyFull = isLobby && r.playersCount >= r.maxPlayers;
    const canReplaceBot = isPlaying && Boolean(r.hasReplaceableBot);

    return (
      <div
        key={`${r.id}_${idx}`}
        className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col gap-2.5 shadow-sm hover:border-slate-700 transition"
      >
        {/* Line 1: Host info */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <PlayerAvatar
              avatarId={(r.hostAvatarSeed as any) || 'avatar_1'}
              size="sm"
              className="w-8 h-8 shrink-0"
            />
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-black text-white truncate">{r.hostName}</span>
              <span className="text-xs text-slate-400">Code #{r.id}</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap justify-end">
            {/* Host absent badge */}
            {r.hostAbsent && (
              <span className="text-xs font-black px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 flex items-center gap-1">
                <Clock className="w-2.5 h-2.5 text-amber-300 animate-spin" />
                Hôte absent
              </span>
            )}

            {/* Status Pill */}
            {isPlaying ? (
              r.status === 'MANCHE_OVER' ? (
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-500/20 text-slate-300 border border-slate-500/40 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                  Fin de manche
                </span>
              ) : canReplaceBot ? (
                <span className="text-xs font-black px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 flex items-center gap-1 animate-pulse">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  Place libre
                </span>
              ) : (
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-500/20 text-slate-300 border border-slate-500/40 flex items-center gap-1">
                  <Eye className="w-2.5 h-2.5 text-slate-300" />
                  En direct
                </span>
              )
            ) : (
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">
                Salon
              </span>
            )}

            {/* Human vs Bot Badge */}
            <span
              className={`text-xs font-black px-2 py-0.5 rounded-full border ${
                !r.fillWithBots
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                  : 'bg-slate-500/20 text-slate-300 border-slate-500/40'
              }`}
            >
              {!r.fillWithBots ? '👥 Humains' : '🤖 Mixte'}
            </span>
            <span className="text-xs font-black text-amber-400">Mise : {r.baseBet} jetons</span>
          </div>
        </div>

        {/* Line 2: Details & Badges */}
        <div className="flex items-center gap-2 text-xs text-slate-400 flex-wrap">
          {isPlaying ? (
            <>
              <span className="text-slate-300 font-semibold">Partie #{r.currentPartie || 1}</span>
              <span>·</span>
              <span>
                {r.humanPlayersCount ?? r.playersCount} humain(s)
                {r.botPlayersCount ? ` + ${r.botPlayersCount} bot(s)` : ''}
              </span>
              {canReplaceBot && (
                <>
                  <span>·</span>
                  <span className="text-amber-300 font-bold">Relais : {r.prorataCapitalEstimate} jetons</span>
                </>
              )}
              {Boolean(r.spectatorsCount) && (
                <>
                  <span>·</span>
                  <span className="text-slate-400">{r.spectatorsCount} spectateur(s)</span>
                </>
              )}
            </>
          ) : (
            <>
              <span>{Math.min(r.maxPlayers, r.playersCount)}/{r.maxPlayers} Joueurs</span>
              <span>·</span>
              <span>Capital : <strong className="text-slate-300 font-bold">{r.initialCapital || 100} jetons</strong></span>
            </>
          )}
          {r.enableDoubleKora && <span>· <span className="text-emerald-400 font-bold">Double Kora</span></span>}
          {r.enableUnder21 && <span>· <span className="text-slate-400 font-bold">Moins de 21</span></span>}
        </div>

        {/* Host absent detailed timestamp subtitle */}
        {r.hostAbsent && (
          <div className="text-xs text-amber-300/90 font-mono flex items-center gap-1.5 bg-amber-500/10 px-2.5 py-1 rounded-lg border border-amber-500/20">
            <Clock className="w-3 h-3 text-amber-400 shrink-0" />
            <span>
              Créée il y a {Math.max(0, Math.floor((Date.now() - (r.createdAt || Date.now())) / 60000))} min · Hôte absent depuis {Math.max(0, Math.floor((Date.now() - (r.hostAbsentSince || r.createdAt || Date.now())) / 60000))} min
            </span>
          </div>
        )}

        {/* Line 3: Action Button (100% width, dynamic per state) */}
        <button
          type="button"
          disabled={isLoading || isLobbyFull}
          onClick={() => onJoinRoomCode(r.id)}
          className={`w-full h-10 rounded-xl text-xs font-black transition active:scale-98 cursor-pointer flex items-center justify-center gap-2 ${
            isLobbyFull
              ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
              : isPlaying && canReplaceBot
              ? 'bg-gradient-to-r from-emerald-500 to-emerald-500 hover:from-emerald-400 hover:to-emerald-400 text-slate-950 shadow-md shadow-emerald-500/20'
              : isPlaying
              ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-500/30'
              : 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-md shadow-amber-500/20'
          }`}
        >
          {isLobbyFull ? (
            'Table complète (4/4)'
          ) : isPlaying && canReplaceBot ? (
            <>
              <UserPlus className="w-3.5 h-3.5" />
              <span>Prendre la place d'un bot ({r.prorataCapitalEstimate} jetons)</span>
            </>
          ) : isPlaying ? (
            <>
              <Eye className="w-3.5 h-3.5" />
              <span>{r.status === 'MANCHE_OVER' ? 'Rejoindre (fin de manche)' : 'Regarder en direct'}</span>
            </>
          ) : (
            'Rejoindre la table'
          )}
        </button>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3.5">
      {/* Filter bar (3 quick pills + Advanced Button) */}
      <div className="flex items-center justify-between gap-2">
        {/* 3 Quick Pills */}
        <div className="grid grid-cols-3 gap-1.5 flex-1">
          <button
            type="button"
            onClick={() => {
              setQuickFilter('ALL');
              triggerHaptic('light');
            }}
            className={`h-8 rounded-lg text-xs font-bold transition cursor-pointer flex items-center justify-center ${
              quickFilter === 'ALL'
                ? 'bg-amber-500 text-slate-950 font-black'
                : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
            }`}
          >
            Toutes
          </button>
          <button
            type="button"
            onClick={() => {
              setQuickFilter('ONLY_HUMANS');
              triggerHaptic('light');
            }}
            className={`h-8 rounded-lg text-xs font-bold transition cursor-pointer flex items-center justify-center ${
              quickFilter === 'ONLY_HUMANS'
                ? 'bg-amber-500 text-slate-950 font-black'
                : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
            }`}
          >
            👥 Humains
          </button>
          <button
            type="button"
            onClick={() => {
              setQuickFilter('READY_TO_PLAY');
              triggerHaptic('light');
            }}
            className={`h-8 rounded-lg text-xs font-bold transition cursor-pointer flex items-center justify-center ${
              quickFilter === 'READY_TO_PLAY'
                ? 'bg-amber-500 text-slate-950 font-black'
                : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
            }`}
          >
            🟢 Prêtes
          </button>
        </div>

        {/* Advanced Filters Button */}
        <button
          type="button"
          onClick={onOpenAdvancedFilters}
          className={`h-8 px-2.5 rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer shrink-0 transition ${
            hasActiveAdvancedFilters
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50'
              : 'bg-slate-900 border border-slate-800 text-slate-300 hover:text-white'
          }`}
          title="Filtres avancés"
        >
          <Sliders className="w-3.5 h-3.5 text-amber-400" />
          <span className="hidden xs:inline">Filtres</span>
          {hasActiveAdvancedFilters && <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />}
        </button>

        {/* Refresh Button */}
        <button
          type="button"
          onClick={onRefreshRooms}
          disabled={isRefreshingRooms}
          className="h-8 w-8 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer shrink-0"
          title="Actualiser la liste"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingRooms ? 'animate-spin text-amber-400' : ''}`} />
        </button>
      </div>

      {/* Public Rooms List */}
      {filteredRooms.length === 0 ? (
        <div className="py-12 px-6 rounded-3xl bg-slate-900/40 border border-slate-800/80 flex flex-col items-center justify-center text-center gap-4 relative overflow-hidden">
          <div className="w-16 h-16 rounded-full bg-slate-500/10 flex items-center justify-center mb-2">
            <Globe className="w-8 h-8 text-slate-400 opacity-80" />
          </div>
          <div className="flex flex-col gap-1">
            <h3 className="text-sm font-black text-slate-200">Aucune table disponible</h3>
            <p className="text-xs text-slate-400 max-w-[250px] leading-relaxed">
              Aucune table publique ne correspond à tes critères. Crée ta propre table et laisse les autres te rejoindre !
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenCreateModal}
            className="mt-2 h-10 px-6 rounded-xl bg-gradient-to-r from-emerald-400 to-emerald-500 hover:from-emerald-300 hover:to-emerald-400 text-slate-950 font-black text-xs sm:text-sm shadow-xl shadow-emerald-500/20 flex items-center justify-center gap-2 cursor-pointer transition-all active:scale-95 animate-pulse"
          >
            <span>Créer une table publique</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {activeRooms.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {waitingRooms.length > 0 && (
                <div className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 px-1 pt-1">
                  <Users className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Tables actives ({activeRooms.length})</span>
                </div>
              )}
              {activeRooms.map(renderRoomCard)}
            </div>
          )}
          {waitingRooms.length > 0 && (
            <div className="flex flex-col gap-2.5 mt-2">
              <div className="text-xs font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5 px-1 pt-2 border-t border-slate-800/80">
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>En attente de l'hôte ({waitingRooms.length})</span>
              </div>
              {waitingRooms.map(renderRoomCard)}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
