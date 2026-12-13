import React from 'react';
import {
  AlertTriangle,
  Bot,
  ClipboardPaste,
  Coins,
  Crown,
  Globe,
  KeyRound,
  Lock,
  PlusCircle,
  Users,
  X,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getTurnTimerChoices } from '../../../server/engine/engineParams';
import { getPublicParamNumber } from '../../services/publicConfig';
import type { LastTable, LastTableSettings } from '../../utils/lastTable';
import { JoinProgressIndicator } from './JoinProgressIndicator';
import { GoogleIcon } from '../common/GoogleIcon';

export interface MultiplayerHubModalsProps {
  showJoinCodeModal: boolean;
  setShowJoinCodeModal: (open: boolean) => void;
  showQuickTable: boolean;
  setShowQuickTable: (open: boolean) => void;
  showCreateModal: boolean;
  setShowCreateModal: (open: boolean) => void;
  lastTable: LastTable | null;
  quickUnticked: string[];
  setQuickUnticked: React.Dispatch<React.SetStateAction<string[]>>;
  roomCodeInput: string;
  setRoomCodeInput: (val: string) => void;
  isPublicRoom: boolean;
  setIsPublicRoom: (val: boolean) => void;
  maxPlayers: number;
  setMaxPlayers: (val: number) => void;
  fillWithBots: boolean;
  setFillWithBots: (val: boolean) => void;
  baseBet: number;
  setBaseBet: (val: number) => void;
  initialCapital: number;
  setInitialCapital: (val: number) => void;
  turnTimerSeconds: number;
  setTurnTimerSeconds: (val: number) => void;
  enableDoubleKora: boolean;
  setEnableDoubleKora: (val: boolean) => void;
  enableUnder21: boolean;
  setEnableUnder21: (val: boolean) => void;
  isLoading: boolean;
  isLoggedIn: boolean;
  isAuthLoading: boolean;
  hubErrorMsg: string | null;
  setHubErrorMsg: (msg: string | null) => void;
  joinWaitAction: { type: 'join' | 'create' | 'quickmatch'; elapsedSeconds: number; roomCode?: string } | null;
  onCancelPendingAction: () => void;
  onPasteClipboard: () => void;
  onJoin: (code?: string) => void;
  onCreate: (confirmLeaveCurrent?: boolean, override?: LastTableSettings, inviteIds?: string[]) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
}

/**
 * Modales principales du hub multijoueur : rejoindre par code, recréer la dernière table et créer un salon personnalisé.
 */
export const MultiplayerHubModals: React.FC<MultiplayerHubModalsProps> = ({
  showJoinCodeModal,
  setShowJoinCodeModal,
  showQuickTable,
  setShowQuickTable,
  showCreateModal,
  setShowCreateModal,
  lastTable,
  quickUnticked,
  setQuickUnticked,
  roomCodeInput,
  setRoomCodeInput,
  isPublicRoom,
  setIsPublicRoom,
  maxPlayers,
  setMaxPlayers,
  fillWithBots,
  setFillWithBots,
  baseBet,
  setBaseBet,
  initialCapital,
  setInitialCapital,
  turnTimerSeconds,
  setTurnTimerSeconds,
  enableDoubleKora,
  setEnableDoubleKora,
  enableUnder21,
  setEnableUnder21,
  isLoading,
  isLoggedIn,
  isAuthLoading,
  hubErrorMsg,
  setHubErrorMsg,
  joinWaitAction,
  onCancelPendingAction,
  onPasteClipboard,
  onJoin,
  onCreate,
  onGoogleSignIn,
}) => {
  return (
    <>
      {/* ========================================================================= */}
      {/* MODAL 1 : REJOINDRE PAR CODE                                              */}
      {/* ========================================================================= */}
      <AnimatePresence>
        {showJoinCodeModal && (
          <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-slate-900 border border-slate-800 rounded-3xl max-w-sm w-full p-4 sm:p-5 shadow-2xl flex flex-col gap-4"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <KeyRound className="w-5 h-5 text-amber-400" />
                  <h3 className="text-base font-black text-white">Rejoindre par code</h3>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (isLoading) onCancelPendingAction();
                    setShowJoinCodeModal(false);
                  }}
                  className="w-8 h-8 rounded-full bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {hubErrorMsg && (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{hubErrorMsg}</span>
                  </div>
                  <button type="button" onClick={() => setHubErrorMsg(null)} className="text-rose-400 hover:text-white p-1">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              <div className="flex flex-col gap-2">
                <label className="text-xs text-slate-400 font-bold">Code de la table (4 à 6 lettres)</label>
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
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ========================================================================= */}
      {/* MODAL 2 : CRÉER UN SALON PERSONNALISÉ (Sélecteur Central 2 Cartes)        */}
      {/* ========================================================================= */}
      <AnimatePresence>
        {showQuickTable && lastTable && (
          <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3" onClick={() => !isLoading && setShowQuickTable(false)}>
            <div onClick={(e) => e.stopPropagation()} className="bg-slate-900 border border-slate-800 rounded-3xl max-w-sm w-full p-4 shadow-2xl flex flex-col gap-3">
              <h3 className="text-base font-black text-white">Nouvelle table comme la dernière fois</h3>
              <p className="text-xs text-slate-300">
                {lastTable.settings.maxPlayers} joueurs · mise {lastTable.settings.baseBet} · capital {lastTable.settings.initialCapital} · {lastTable.settings.isPublic ? 'table publique' : 'table privée'}
              </p>
              {lastTable.teammates.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-bold text-slate-400">Prévenir par notification :</span>
                  <div className="flex flex-wrap gap-2">
                    {lastTable.teammates.map((t) => {
                      const on = !quickUnticked.includes(t.id);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setQuickUnticked((prev) => (on ? [...prev, t.id] : prev.filter((x) => x !== t.id)))}
                          className={`h-9 px-3 rounded-full text-xs font-bold border cursor-pointer ${on ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200' : 'bg-slate-800 border-slate-700 text-slate-400'}`}
                        >
                          {on ? '✓ ' : ''}{t.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <p className="text-xs text-slate-400">Aucun coéquipier retenu pour l'instant : tu partageras le lien.</p>
              )}
              <button
                type="button"
                id="btn-quick-table-confirm"
                disabled={isLoading}
                onClick={() => {
                  const ids = lastTable.teammates.filter((t) => !quickUnticked.includes(t.id)).map((t) => t.id);
                  void onCreate(false, lastTable.settings, ids);
                }}
                className="w-full h-12 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-black cursor-pointer disabled:opacity-60"
              >
                {isLoading ? 'Création…' : 'Créer et partager le lien'}
              </button>
              <button type="button" disabled={isLoading} onClick={() => setShowQuickTable(false)} className="text-xs font-bold text-slate-400 cursor-pointer py-1">
                Annuler
              </button>
            </div>
          </div>
        )}

        {showCreateModal && (
          <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-2.5 sm:p-4">
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-slate-900 border border-slate-800 rounded-3xl max-w-sm w-full p-3.5 sm:p-4 shadow-2xl flex flex-col gap-2 sm:gap-2.5 max-h-[96dvh] overflow-y-auto no-scrollbar"
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between pb-0.5">
                <div className="flex items-center gap-2">
                  <Crown className="w-4.5 h-4.5 text-emerald-400" />
                  <h3 className="text-sm sm:text-base font-black text-white">Créer une table</h3>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (isLoading) onCancelPendingAction();
                    setShowCreateModal(false);
                  }}
                  className="w-7 h-7 rounded-full bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center cursor-pointer transition active:scale-95"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              {hubErrorMsg && (
                <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{hubErrorMsg}</span>
                  </div>
                  <button type="button" onClick={() => setHubErrorMsg(null)} className="text-rose-400 hover:text-white p-1">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* 1. CAPACITÉ DE LA TABLE (2, 3 ou 4 Joueurs) */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-slate-400 font-bold flex items-center gap-1">
                    <Users className="w-3 h-3 text-amber-400" /> Capacité de la table
                  </span>
                  <span className="text-xs text-slate-500">2 à 4 joueurs</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
                  {[
                    { count: 2, label: '2 Joueurs', sub: 'Duel' },
                    { count: 3, label: '3 Joueurs', sub: 'Trio' },
                    { count: 4, label: '4 Joueurs', sub: 'Carré' },
                  ].map((item, idx) => (
                    <button
                      key={`${item.count}_${idx}`}
                      type="button"
                      onClick={() => setMaxPlayers(item.count)}
                      className={`h-9 sm:h-9.5 rounded-xl flex flex-col items-center justify-center transition cursor-pointer border ${
                        maxPlayers === item.count
                          ? 'bg-amber-500/20 border-amber-500/60 text-amber-300 shadow-sm'
                          : 'bg-slate-950 text-slate-400 border-slate-800 hover:bg-slate-800/60'
                      }`}
                    >
                      <span className="text-xs font-black leading-tight">{item.label}</span>
                      <span className="text-xs opacity-70 leading-none">{item.sub}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 2. SÉLECTEUR CENTRAL : TYPE D'ADVERSAIRES (HAUTEUR RÉDUITE & HORIZONTALE) */}
              <div className="flex flex-col gap-1">
                <span className="text-xs text-slate-400 font-bold">Type d'adversaires</span>
                <div className="grid grid-cols-2 gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={() => setFillWithBots(false)}
                    className={`h-9 sm:h-9.5 rounded-xl border flex items-center justify-center gap-2 transition cursor-pointer text-xs font-black ${
                      !fillWithBots
                        ? 'bg-amber-500/20 border-amber-500/60 text-amber-300 shadow-sm'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:bg-slate-800/60'
                    }`}
                  >
                    <Users className="w-3.5 h-3.5 shrink-0" />
                    <span>100 % humains</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setFillWithBots(true)}
                    className={`h-9 sm:h-9.5 rounded-xl border flex items-center justify-center gap-2 transition cursor-pointer text-xs font-black ${
                      fillWithBots
                        ? 'bg-amber-500/20 border-amber-500/60 text-amber-300 shadow-sm'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:bg-slate-800/60'
                    }`}
                  >
                    <Bot className="w-3.5 h-3.5 shrink-0" />
                    <span>Avec des bots</span>
                  </button>
                </div>
              </div>

              {/* 3. Visibilité de la table */}
              <div className="flex flex-col gap-1">
                <span className="text-xs text-slate-400 font-bold">Visibilité de la table</span>
                <div className="grid grid-cols-2 gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={() => setIsPublicRoom(true)}
                    className={`h-9 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 cursor-pointer transition ${
                      isPublicRoom
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 shadow-sm'
                        : 'bg-slate-950 text-slate-400 border-slate-800'
                    }`}
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>Public</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsPublicRoom(false)}
                    className={`h-9 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 cursor-pointer transition ${
                      !isPublicRoom
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 shadow-sm'
                        : 'bg-slate-950 text-slate-400 border-slate-800'
                    }`}
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Privé (code)</span>
                    {!isLoggedIn && (
                      <span className="w-3.5 h-3.5 rounded-full bg-white flex items-center justify-center ml-0.5 shadow-sm">
                        <GoogleIcon className="w-2 h-2" />
                      </span>
                    )}
                  </button>
                </div>

                {/* Appel contextuel pour le mode Privé */}
                {!isPublicRoom && !isLoggedIn && (
                  <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col gap-1.5">
                    <div className="flex items-start gap-2">
                      <div className="w-6 h-6 rounded-lg bg-white flex items-center justify-center shrink-0 shadow-sm mt-0.5">
                        <GoogleIcon className="w-3.5 h-3.5" />
                      </div>
                      <div className="flex flex-col min-w-0">
                        <span className="text-xs font-bold text-white">Compte Google requis en privé</span>
                        <span className="text-xs text-slate-300 leading-tight">
                          Garantit l'accès aux invités et enregistre l'historique du salon.
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.08]">
                      <button
                        type="button"
                        onClick={() => setIsPublicRoom(true)}
                        className="text-xs text-slate-400 hover:text-white underline cursor-pointer"
                      >
                        Passer en public (sans compte)
                      </button>
                      <button
                        type="button"
                        id="btn-create-modal-google-auth"
                        disabled={isAuthLoading}
                        onClick={onGoogleSignIn}
                        className="h-6.5 px-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-950 font-black text-xs flex items-center gap-1 shadow transition active:scale-95 cursor-pointer disabled:opacity-50"
                      >
                        <GoogleIcon className="w-3 h-3" />
                        <span>{isAuthLoading ? '...' : 'Sauvegarder avec Google'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 4. Mise par partie */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-slate-400 font-bold flex items-center gap-1">
                    <Coins className="w-3 h-3 text-amber-400" /> Mise par partie
                  </span>
                  <span className="text-xs text-slate-500">Coût de chaque partie</span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {[10, 25, 50, 100].map((bet, idx) => (
                    <button
                      key={`${bet}_${idx}`}
                      type="button"
                      onClick={() => setBaseBet(bet)}
                      className={`h-8 rounded-xl text-xs font-black transition cursor-pointer ${
                        baseBet === bet
                          ? 'bg-amber-500 text-slate-950 shadow-sm font-black'
                          : 'bg-slate-950 text-slate-300 border border-slate-800 hover:bg-slate-800'
                      }`}
                    >
                      {bet} jetons
                    </button>
                  ))}
                </div>
              </div>

              {/* 5. Capital de départ */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-slate-400 font-bold flex items-center gap-1">
                    <Coins className="w-3 h-3 text-amber-400" /> Capital de départ
                  </span>
                  <span className="text-xs text-slate-500">Total avant élimination</span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {[50, 100, 200, 500].map((cap, idx) => (
                    <button
                      key={`${cap}_${idx}`}
                      type="button"
                      onClick={() => setInitialCapital(cap)}
                      className={`h-8 rounded-xl text-xs font-black transition cursor-pointer ${
                        initialCapital === cap
                          ? 'bg-amber-500 text-slate-950 shadow-sm font-black'
                          : 'bg-slate-950 text-slate-300 border border-slate-800 hover:bg-slate-800'
                      }`}
                    >
                      {cap} jetons
                    </button>
                  ))}
                </div>
              </div>

              {/* 6. Temps par tour */}
              <div className="flex flex-col gap-1">
                <span className="text-xs text-slate-400 font-bold">Temps par tour</span>
                <div className="grid grid-cols-3 gap-1.5">
                  {getTurnTimerChoices(getPublicParamNumber('turnTimerSeconds')).map((t, idx) => (
                    <button
                      key={`${t}_${idx}`}
                      type="button"
                      onClick={() => setTurnTimerSeconds(t)}
                      className={`h-8 rounded-xl text-xs font-black transition cursor-pointer ${
                        turnTimerSeconds === t
                          ? 'bg-emerald-500 text-slate-950 shadow-sm font-black'
                          : 'bg-slate-950 text-slate-300 border border-slate-800'
                      }`}
                    >
                      {t} sec
                    </button>
                  ))}
                </div>
              </div>

              {/* 7. Variantes en grille compacte 2 colonnes */}
              <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800">
                <div className="flex items-center justify-between p-2 rounded-xl bg-slate-950/70 border border-slate-800/70">
                  <div className="flex flex-col min-w-0 pr-1">
                    <span className="text-xs font-bold text-white truncate">Double Kora</span>
                    <span className="text-xs text-emerald-400 font-bold">×4 gain</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEnableDoubleKora(!enableDoubleKora)}
                    className={`w-9 h-5 rounded-full p-0.5 transition cursor-pointer shrink-0 ${
                      enableDoubleKora ? 'bg-emerald-500' : 'bg-slate-800'
                    }`}
                  >
                    <div
                      className={`w-4 h-4 rounded-full bg-white transition transform ${
                        enableDoubleKora ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between p-2 rounded-xl bg-slate-950/70 border border-slate-800/70">
                  <div className="flex flex-col min-w-0 pr-1">
                    <span className="text-xs font-bold text-white truncate">Moins de 21</span>
                    <span className="text-xs text-slate-400 font-bold">≤ 21 victoire</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEnableUnder21(!enableUnder21)}
                    className={`w-9 h-5 rounded-full p-0.5 transition cursor-pointer shrink-0 ${
                      enableUnder21 ? 'bg-emerald-500' : 'bg-slate-800'
                    }`}
                  >
                    <div
                      className={`w-4 h-4 rounded-full bg-white transition transform ${
                        enableUnder21 ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* 8. BOUTON PRIMAIRE CTA HAUT DE GAMME UI/UX */}
              {isLoading && joinWaitAction?.type === 'create' ? (
                <JoinProgressIndicator
                  variant="card"
                  elapsedSeconds={joinWaitAction.elapsedSeconds}
                  onCancel={onCancelPendingAction}
                />
              ) : !isPublicRoom && !isLoggedIn ? (
                <button
                  type="button"
                  id="btn-create-room-login-google"
                  disabled={isAuthLoading}
                  onClick={onGoogleSignIn}
                  className="w-full h-12 sm:h-13 rounded-2xl bg-white hover:bg-slate-100 text-slate-950 font-black text-xs sm:text-sm transition active:scale-[0.98] cursor-pointer shadow-xl flex items-center justify-center gap-2.5 disabled:opacity-50 border-t border-white/60 mt-0.5"
                >
                  <div className="w-6 h-6 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                    <GoogleIcon className="w-4 h-4" />
                  </div>
                  <span>{isAuthLoading ? 'Connexion...' : 'Sauvegarder avec Google pour créer'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  id="btn-confirm-create-room"
                  disabled={isLoading}
                  onClick={() => onCreate()}
                  className="w-full h-13 sm:h-14 rounded-2xl bg-gradient-to-r from-emerald-400 via-emerald-500 to-emerald-400 hover:from-emerald-300 hover:via-emerald-400 hover:to-emerald-300 text-slate-950 font-black text-xs sm:text-sm tracking-wide transition-all duration-150 active:scale-[0.98] cursor-pointer shadow-[0_6px_25px_-2px_rgba(16,185,129,0.55)] hover:shadow-[0_8px_30px_rgba(16,185,129,0.7)] border-t border-emerald-200/60 border-b-2 border-emerald-700/50 flex items-center justify-between px-4 sm:px-5 disabled:opacity-50 mt-1 group"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-xl bg-slate-950/15 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <PlusCircle className="w-5 h-5 text-slate-950" />
                    </div>
                    <div className="flex flex-col text-left min-w-0">
                      <span className="font-black text-xs sm:text-sm text-slate-950 leading-tight">
                        {isLoading
                          ? 'Création du salon...'
                          : `Créer la table ${isPublicRoom ? 'Publique' : 'Privée'}`}
                      </span>
                      <span className="text-xs text-emerald-950/80 font-bold leading-none">
                        Lancement immédiat
                      </span>
                    </div>
                  </div>

                  <span className="px-3 py-1 rounded-xl bg-slate-950/15 border border-slate-950/20 text-slate-950 font-black text-xs flex items-center gap-1 shrink-0 shadow-inner">
                    {baseBet} jetons
                  </span>
                </button>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
};
