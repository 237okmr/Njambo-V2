import React from 'react';
import {
  ChevronDown,
  ClipboardPaste,
  Coins,
  Crown,
  KeyRound,
  Play,
  PlusCircle,
  Zap,
} from 'lucide-react';
import type { FairPlaySanction } from '../../types/playerProfile';
import type { LastTable } from '../../utils/lastTable';
import { triggerHaptic } from '../../utils/sound';
import { JoinProgressIndicator } from './JoinProgressIndicator';

export interface MultiplayerPlayTabProps {
  lastTable: LastTable | null;
  isLoading: boolean;
  activeSanction: FairPlaySanction | null;
  roomCodeInput: string;
  setRoomCodeInput: (val: string) => void;
  joinWaitAction: { type: 'join' | 'create' | 'quickmatch'; elapsedSeconds: number; roomCode?: string } | null;
  showExpanded: boolean;
  onToggleQuickMatchExpanded: () => void;
  quickMatchBet: number;
  setQuickMatchBet: (bet: number) => void;
  isQuickMatching: boolean;
  quickMatchTimer: number;
  onOpenQuickTable: () => void;
  onOpenCreateModal: () => void;
  onSetHubErrorMsg: (msg: string | null) => void;
  onPasteClipboard: () => void;
  onJoin: (code?: string) => void;
  onCancelPendingAction: () => void;
  onStartQuickMatch: () => void;
  onCancelQuickMatch: () => void;
}

/**
 * Pilier 1 du hub multijoueur : rejouer la dernière table, créer une table, rejoindre par code ou lancer une partie rapide.
 */
export const MultiplayerPlayTab: React.FC<MultiplayerPlayTabProps> = ({
  lastTable,
  isLoading,
  activeSanction,
  roomCodeInput,
  setRoomCodeInput,
  joinWaitAction,
  showExpanded,
  onToggleQuickMatchExpanded,
  quickMatchBet,
  setQuickMatchBet,
  isQuickMatching,
  quickMatchTimer,
  onOpenQuickTable,
  onOpenCreateModal,
  onSetHubErrorMsg,
  onPasteClipboard,
  onJoin,
  onCancelPendingAction,
  onStartQuickMatch,
  onCancelQuickMatch,
}) => {
  return (
    <div className="flex flex-col gap-3.5">
      {lastTable && (
        <button
          type="button"
          id="btn-quick-table-last"
          disabled={isLoading}
          onClick={onOpenQuickTable}
          className="w-full p-4 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 flex items-center gap-3 text-left cursor-pointer transition active:scale-98 disabled:opacity-60"
        >
          <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
            <PlusCircle className="w-5 h-5 text-emerald-400" />
          </div>
          <div className="flex flex-col min-w-0">
            <span className="text-sm font-black text-white">Nouvelle table comme la dernière fois</span>
            <span className="text-xs text-slate-300 truncate">
              {lastTable.settings.maxPlayers} joueurs · mise {lastTable.settings.baseBet} · {lastTable.settings.isPublic ? 'publique' : 'privée'}
              {lastTable.teammates.length > 0 ? ` · ${lastTable.teammates.map((t) => t.name).join(', ')}` : ''}
            </span>
          </div>
        </button>
      )}
      {/* Hero Card : Créer un Salon personnalisé (Carte Héros Émeraude) */}
      <div className="p-5 rounded-3xl bg-gradient-to-br from-emerald-500/20 via-slate-900 to-slate-900 border border-emerald-500/40 shadow-xl flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-black uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
              <Crown className="w-3.5 h-3.5 fill-emerald-400 text-emerald-400" /> Salon personnalisé
            </span>
            <h2 className="text-lg sm:text-xl font-black text-white">Créer une table</h2>
            <p className="text-xs text-slate-300">
              Publique libre · Privée avec Google · Choisis les règles et les mises.
            </p>
          </div>
          <div className="w-12 h-12 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
            <Crown className="w-6 h-6 text-emerald-400 fill-emerald-400/20" />
          </div>
        </div>

        <button
          type="button"
          id="btn-open-create-room-modal"
          onClick={() => {
            if (
              activeSanction &&
              activeSanction.active &&
              (activeSanction.type === 'RESTRICT_CREATE_ROOM' ||
                activeSanction.type === 'TEMP_BAN' ||
                activeSanction.type === 'PERM_BAN')
            ) {
              onSetHubErrorMsg(`🚫 Création restreinte par le Fair-Play (${activeSanction.type}) : ${activeSanction.reason}`);
              triggerHaptic('heavy');
              return;
            }
            onOpenCreateModal();
          }}
          className="w-full h-12 rounded-2xl bg-gradient-to-r from-emerald-400 via-emerald-500 to-emerald-400 hover:from-emerald-300 text-slate-950 text-sm font-black flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/25 transition active:scale-98 cursor-pointer"
        >
          <PlusCircle className="w-4.5 h-4.5 text-slate-950" />
          <span>+ Créer une table</span>
        </button>
      </div>

      {/* Action Card 1 : Rejoindre par code */}
      <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800 shadow-md flex flex-col gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0">
            <KeyRound className="w-5 h-5 text-amber-400" />
          </div>
          <div className="flex flex-col min-w-0">
            <h3 className="text-xs sm:text-sm font-black text-white truncate">Rejoindre par code</h3>
            <p className="text-xs text-slate-400 truncate">Saisis le code à 4 lettres partagé</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            disabled={isLoading}
            maxLength={6}
            value={roomCodeInput}
            onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
            placeholder="Ex. : K8T4"
            className="flex-1 min-w-0 h-12 px-4 rounded-xl bg-slate-950 border border-slate-700 text-white font-black text-lg text-center tracking-[0.25em] uppercase focus:outline-none focus:border-amber-400 disabled:opacity-60"
          />
          <button
            type="button"
            disabled={isLoading}
            onClick={onPasteClipboard}
            title="Coller depuis le presse-papier"
            className="h-12 px-3 shrink-0 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <ClipboardPaste className="w-4 h-4" />
          </button>
        </div>

        {isLoading && joinWaitAction?.type === 'join' ? (
          <JoinProgressIndicator
            variant="card"
            roomCode={roomCodeInput}
            elapsedSeconds={joinWaitAction.elapsedSeconds}
            onCancel={onCancelPendingAction}
          />
        ) : (
          <button
            type="button"
            disabled={isLoading || !roomCodeInput.trim()}
            onClick={() => onJoin()}
            className="w-full h-12 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-sm transition active:scale-95 cursor-pointer shadow-lg shadow-amber-500/20 disabled:opacity-50"
          >
            Rejoindre la table
          </button>
        )}
      </div>

      {/* Card 3 : Automatique Instantané (Partie rapide - Carte Réduite) */}
      <div className="p-4 rounded-2xl bg-slate-900/90 border border-amber-500/30 shadow-md flex flex-col gap-3">
        <button
          type="button"
          onClick={onToggleQuickMatchExpanded}
          className="w-full flex items-center justify-between gap-3 text-left cursor-pointer group"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center shrink-0">
              <Zap className="w-5 h-5 text-amber-400 fill-amber-400" />
            </div>
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="text-xs sm:text-sm font-black text-white truncate group-hover:text-amber-300 transition-colors">Partie rapide</h3>
                <span className="hidden min-[400px]:inline text-xs font-black uppercase px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  Automatique
                </span>
              </div>
              <p className="text-xs text-slate-300 truncate">
                Trouve instantanément des adversaires ou démarre avec des bots.
              </p>
            </div>
          </div>

          <ChevronDown
            className={`w-5 h-5 text-slate-400 transition-transform duration-200 shrink-0 group-hover:text-amber-400 ${
              showExpanded ? 'rotate-180 text-amber-400' : 'rotate-0'
            }`}
          />
        </button>

        {showExpanded && (
          <>
            {/* Jetons Bet Selector Pills */}
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-bold text-slate-400 flex items-center gap-1">
                <Coins className="w-3.5 h-3.5 text-amber-400" /> Choisir la mise en jetons :
              </span>
              <div className="grid grid-cols-3 gap-2">
                {[10, 25, 50].map((bet, idx) => (
                  <button
                    key={`${bet}_${idx}`}
                    type="button"
                    onClick={() => {
                      setQuickMatchBet(bet);
                      triggerHaptic('light');
                    }}
                    className={`h-8 rounded-xl text-xs font-black transition cursor-pointer flex items-center justify-center gap-1 ${
                      quickMatchBet === bet
                        ? 'bg-amber-500 text-slate-950 font-black shadow-md shadow-amber-500/20'
                        : 'bg-slate-950 text-slate-300 border border-slate-800 hover:bg-slate-800'
                    }`}
                  >
                    <span>{bet}</span>
                    <span className="text-xs opacity-80">jetons</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Quick Match Action / Countdown / Progressive Wait */}
            {isQuickMatching ? (
              quickMatchTimer > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="w-full h-11 rounded-xl bg-amber-500/20 border border-amber-500/50 flex items-center justify-between px-3">
                    <div className="flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping" />
                      <span className="text-xs font-black text-amber-300">
                        Recherche d'une table ({quickMatchTimer}s)...
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={onCancelQuickMatch}
                      className="text-xs font-bold text-slate-400 hover:text-white underline cursor-pointer"
                    >
                      Annuler
                    </button>
                  </div>
                  <span className="text-xs text-slate-400 text-center">
                    Si aucune table n'est trouvée, la partie démarre avec des bots.
                  </span>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <JoinProgressIndicator
                    variant="card"
                    elapsedSeconds={joinWaitAction?.elapsedSeconds ?? 0}
                    onCancel={onCancelQuickMatch}
                  />
                </div>
              )
            ) : (
              <button
                type="button"
                id="btn-quick-play-hero"
                onClick={onStartQuickMatch}
                className="w-full h-10 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-amber-400 hover:from-amber-300 text-slate-950 text-xs font-black flex items-center justify-center gap-2 shadow-md shadow-amber-500/20 transition active:scale-98 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-slate-950" />
                <span>Lancer la recherche ({quickMatchBet} jetons)</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
};
