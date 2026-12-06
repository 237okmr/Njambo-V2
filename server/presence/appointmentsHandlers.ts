import { randomBytes } from 'crypto';
import { WebSocket } from 'ws';
import type { ClientMessage } from '../types';
import { pushService } from '../pushService';
import {
  Appointment,
  AppointmentView,
  applyAnswer,
  buildAppointmentViews,
  describeDelay,
  dueReminders,
  isAppointmentOver,
  normalizeAnswer,
  refusalMessage,
  validateNewAppointment,
} from './appointmentsRules';
import { normalizeSearchMode, selectRecipients } from './searchCallsRules';
import { mayUseCashSearch, presenceCandidates } from './searchCallsHandlers';
import type { SocialClient, SocialContext } from './socialContext';

function appointmentGraceMs(ctx: SocialContext): number {
  return Number(ctx.getEngineConfig().appointmentGraceMinutes ?? 60) * 60_000;
}

/** Relit les rendez-vous à venir une seule fois (première utilisation après un démarrage). Échec : on réessaiera. */
async function ensureAppointmentsLoaded(ctx: SocialContext): Promise<boolean> {
  if (ctx.getAppointmentsLoaded()) return true;
  let loading = ctx.getAppointmentsLoading();
  if (!loading) {
    loading = (async () => {
      try {
        const list = await ctx.getAppointmentsRuntime().loadUpcoming(Date.now() - appointmentGraceMs(ctx), 500);
        for (const a of list) if (!ctx.appointments.has(a.id)) ctx.appointments.set(a.id, a);
        ctx.setAppointmentsLoaded(true);
      } catch (err) {
        console.warn('[RoomManager] Lecture des rendez-vous impossible:', err instanceof Error ? err.message : String(err));
      } finally {
        ctx.setAppointmentsLoading(null);
      }
    })();
    ctx.setAppointmentsLoading(loading);
  }
  await loading;
  return ctx.getAppointmentsLoaded();
}

/** Rendez-vous visibles par ce joueur. Aucune lecture Firestore hors listes déjà en cache. */
async function buildAppointmentViewsFor(ctx: SocialContext, uid: string): Promise<AppointmentView[]> {
  if (ctx.appointments.size === 0) return [];
  const now = Date.now();
  const [settings, myBlocked] = await Promise.all([ctx.loadPresenceSettings(uid), ctx.getBlockedIds(uid)]);
  const others = [...new Set([...ctx.appointments.values()].filter((a) => a.organizerId !== uid).map((a) => a.organizerId))];
  const blockedOrganizers = new Set<string>();
  await Promise.all(
    others.map(async (id) => {
      if (myBlocked.has(id) || (await ctx.getBlockedIds(id)).has(uid)) blockedOrganizers.add(id);
    })
  );
  const cashOk = [...ctx.appointments.values()].some((a) => a.mode === 'CASH' && a.organizerId !== uid) ? await mayUseCashSearch(ctx, uid) : false;
  return buildAppointmentViews({
    viewerId: uid,
    appointments: ctx.appointments.values(),
    nowMs: now,
    graceMs: appointmentGraceMs(ctx),
    strangerAllowed: settings?.searchAlerts === true,
    canSeeMode: (mode) => (mode === 'CASH' ? cashOk : true),
    isBlocked: (id) => blockedOrganizers.has(id),
    limit: Number(ctx.getEngineConfig().onlinePlayersListMax ?? 50),
  });
}

export async function sendAppointmentsTo(ctx: SocialContext, uid: string): Promise<void> {
  const target = ctx.clients.get(uid);
  if (!target || target.socket.readyState !== WebSocket.OPEN || !ctx.isVerifiedGooglePlayer(target)) return;
  try {
    await ensureAppointmentsLoaded(ctx);
    const appointments = await buildAppointmentViewsFor(ctx, uid);
    ctx.sendMessage(target.socket, { type: 'APPOINTMENTS_UPDATE', appointments, timestamp: Date.now() });
  } catch (err) {
    console.warn('[RoomManager] Liste des rendez-vous impossible à produire:', err instanceof Error ? err.message : String(err));
  }
}

function appointmentPush(uid: string, title: string, body: string, a: Appointment, tag: string): void {
  pushService
    .sendNotificationToUser(uid, {
      title,
      body,
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      tag,
      data: {
        type: 'APPOINTMENT',
        mode: a.mode,
        appointmentId: a.id,
        fromUserId: a.organizerId,
        fromUserName: a.organizerName,
        expiresAt: a.startsAt,
        url: `/game/?social=calls&mode=${a.mode === 'CASH' ? 'cash' : 'free'}`,
      },
    })
    .catch((err) => console.warn('[RoomManager] Notification de rendez-vous non envoyée:', err));
}

async function validateAppointmentPlayer(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<boolean> {
  if (msg.isGuest || !ctx.isVerifiedGooglePlayer(client)) {
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'AUTH_REQUIRED', error: 'Connecte-toi avec Google pour utiliser les rendez-vous.' });
    return false;
  }
  if (!(await ensureAppointmentsLoaded(ctx))) {
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Les rendez-vous sont indisponibles pour le moment. Réessaie.' });
    return false;
  }
  return true;
}

export async function handleCreateAppointment(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const refuse = (error: string) => ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error });
  if (!(await validateAppointmentPlayer(ctx, client, msg))) return;
  const uid = client.playerId;
  const mode = normalizeSearchMode(msg.searchMode);
  if (!mode) return refuse('Ton rendez-vous n\'a pas pu être créé. Réessaie.');
  const sanction = ctx.getActivePlayerSanction(uid);
  if (sanction && (sanction.status === 'BANNED' || sanction.sanctionType === 'TEMP_BAN' || sanction.sanctionType === 'PERM_BAN')) {
    return refuse('Tu ne peux pas proposer de rendez-vous pour le moment.');
  }
  const engineConfig = ctx.getEngineConfig();
  if (engineConfig.isMaintenanceMode) return refuse('Le jeu est en maintenance. Réessaie plus tard.');
  if (mode === 'CASH') {
    const access = await ctx.getCashRuntime().getAccess().catch(() => ({ open: false }));
    if (!access.open || !(await mayUseCashSearch(ctx, uid))) return refuse('Kora Cash n\'est pas accessible pour toi pour le moment.');
  }

  const now = Date.now();
  const graceMs = appointmentGraceMs(ctx);
  const friendIds = await ctx.getConfirmedFriendIds(uid);
  const checked = validateNewAppointment({
    nowMs: now,
    startsAt: msg.startsAt,
    minLeadMs: Number(engineConfig.appointmentMinLeadSeconds ?? 120) * 1000,
    horizonMs: Number(engineConfig.appointmentHorizonHours ?? 48) * 3_600_000,
    organizerId: uid,
    requestedInvitees: msg.inviteeIds,
    friendIds,
    openToAlerts: msg.openToAlerts === true,
    activeCount: [...ctx.appointments.values()].filter((a) => a.organizerId === uid && !isAppointmentOver(a, now, graceMs)).length,
    maxActive: Number(engineConfig.appointmentMaxActivePerPlayer ?? 3),
    maxInvitees: Number(engineConfig.appointmentMaxInvitees ?? 10),
  });
  if (checked.ok === false) return refuse(refusalMessage(checked.reason));

  const presence = ctx.userPresences.get(uid);
  const clean = (raw: unknown, fallback: string, max: number) => (typeof raw === 'string' ? raw : fallback).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max) || fallback;
  const appointment: Appointment = {
    id: `apt_${randomBytes(6).toString('hex')}`,
    organizerId: uid,
    organizerName: clean(msg.playerName || presence?.displayName, 'Un joueur', 40),
    organizerAvatar: (msg.avatarSeed || presence?.avatarId || 'default').toString().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'default',
    mode,
    startsAt: checked.startsAt,
    createdAt: now,
    invitedIds: checked.invitedIds,
    openToAlerts: msg.openToAlerts === true,
    yes: [],
    no: [],
    preReminderSent: false,
    startReminderSent: false,
  };
  try {
    await ctx.getAppointmentsRuntime().save(appointment);
  } catch (err) {
    console.error('[RoomManager] Enregistrement du rendez-vous impossible:', err instanceof Error ? err.message : String(err));
    return refuse('Ton rendez-vous n\'a pas pu être enregistré. Réessaie.');
  }
  ctx.appointments.set(appointment.id, appointment);
  ctx.sendMessage(client.socket, { type: 'NOTIFICATION', notification: 'Rendez-vous proposé.' });
  await notifyAppointmentAudience(ctx, appointment);
  void sendAppointmentsTo(ctx, uid);
}

/** Prévient les amis invités (même hors ligne) et, si le rendez-vous est ouvert, les joueurs en ligne qui ont activé les alertes. */
async function notifyAppointmentAudience(ctx: SocialContext, a: Appointment): Promise<void> {
  try {
    const now = Date.now();
    const candidates = presenceCandidates(ctx, now).map((c) => (a.openToAlerts ? c : { ...c, searchAlerts: undefined }));
    const picked = selectRecipients({
      callerId: a.organizerId,
      friendIds: new Set(a.invitedIds),
      candidates,
      offlineFriendIds: a.invitedIds,
      max: Number(ctx.getEngineConfig().searchCallMaxRecipients ?? 20),
    });
    const myBlocked = await ctx.getBlockedIds(a.organizerId);
    await Promise.all(
      picked.map(async ({ userId: rid }) => {
        try {
          if (myBlocked.has(rid) || (await ctx.getBlockedIds(rid)).has(a.organizerId)) return;
          if (a.mode === 'CASH' && !(await mayUseCashSearch(ctx, rid))) return;
          void sendAppointmentsTo(ctx, rid);
          appointmentPush(rid, `📅 ${a.organizerName} propose une partie`, `${describeDelay(a.startsAt - now)}${a.mode === 'CASH' ? ' · Kora Cash, argent réel, 18 ans et plus' : ''}. Ouvre Social pour répondre.`, a, `apt-${a.id}`);
        } catch (err) {
          console.warn('[RoomManager] Invité de rendez-vous ignoré:', err instanceof Error ? err.message : String(err));
        }
      })
    );
  } catch (err) {
    console.error('[RoomManager] Notification des rendez-vous impossible:', err instanceof Error ? err.message : String(err));
  }
}

export async function handleRespondAppointment(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  const gone = () => ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Ce rendez-vous n\'est plus disponible.' });
  if (!(await validateAppointmentPlayer(ctx, client, msg))) return;
  const uid = client.playerId;
  const a = typeof msg.appointmentId === 'string' ? ctx.appointments.get(msg.appointmentId) : undefined;
  const answer = normalizeAnswer(msg.answer);
  if (!a || !answer || a.organizerId === uid || isAppointmentOver(a, Date.now(), appointmentGraceMs(ctx))) return gone();

  const visible = (await buildAppointmentViewsFor(ctx, uid)).some((v) => v.id === a.id);
  if (!visible) return gone();

  const presence = ctx.userPresences.get(uid);
  const participant = {
    userId: uid,
    displayName: (msg.playerName || presence?.displayName || 'Un joueur').toString().replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || 'Un joueur',
    avatarId: (msg.avatarSeed || presence?.avatarId || 'default').toString().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'default',
  };
  const next = applyAnswer(a, participant, answer);
  if (!next) {
    if (answer === 'YES' && !a.yes.some((p) => p.userId === uid)) {
      ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Ce rendez-vous est complet.' });
    } else {
      void sendAppointmentsTo(ctx, uid);
    }
    return;
  }
  try {
    await ctx.getAppointmentsRuntime().save(next);
  } catch (err) {
    console.error('[RoomManager] Enregistrement de la réponse impossible:', err instanceof Error ? err.message : String(err));
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Ta réponse n\'a pas pu être enregistrée. Réessaie.' });
    return;
  }
  ctx.appointments.set(next.id, next);
  void sendAppointmentsTo(ctx, uid);
  void sendAppointmentsTo(ctx, next.organizerId);
  if (answer === 'YES') {
    appointmentPush(next.organizerId, `📅 ${participant.displayName} sera là`, `${describeDelay(next.startsAt - Date.now())}. Ouvre Social pour voir qui vient.`, next, `apt-yes-${next.id}`);
  }
}

export async function handleCancelAppointment(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  if (!(await validateAppointmentPlayer(ctx, client, msg))) return;
  const a = typeof msg.appointmentId === 'string' ? ctx.appointments.get(msg.appointmentId) : undefined;
  if (!a || a.organizerId !== client.playerId) {
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Ce rendez-vous n\'est plus disponible.' });
    return;
  }
  try {
    await ctx.getAppointmentsRuntime().remove(a.id);
  } catch (err) {
    console.error('[RoomManager] Annulation du rendez-vous impossible:', err instanceof Error ? err.message : String(err));
    ctx.sendMessage(client.socket, { type: 'ERROR', errorCode: 'GENERIC', error: 'Le rendez-vous n\'a pas pu être annulé. Réessaie.' });
    return;
  }
  ctx.appointments.delete(a.id);
  const concerned = new Set<string>([a.organizerId, ...a.invitedIds, ...a.yes.map((p) => p.userId)]);
  concerned.forEach((id) => void sendAppointmentsTo(ctx, id));
  for (const p of a.yes) {
    appointmentPush(p.userId, `📅 Rendez-vous annulé`, `${a.organizerName} a annulé la partie prévue.`, a, `apt-cancel-${a.id}`);
  }
}

/** Une fois par minute : retire les rendez-vous finis, envoie les rappels dus (organisateur et joueurs ayant répondu oui). */
export async function runAppointmentTick(ctx: SocialContext, now: number): Promise<void> {
  if (!(await ensureAppointmentsLoaded(ctx))) return;
  const graceMs = appointmentGraceMs(ctx);
  const runtime = ctx.getAppointmentsRuntime();
  for (const [id, a] of ctx.appointments) {
    if (isAppointmentOver(a, now, graceMs)) {
      ctx.appointments.delete(id);
      void runtime.remove(id).catch((err) => console.warn('[RoomManager] Suppression d\'un rendez-vous fini impossible:', err instanceof Error ? err.message : String(err)));
    }
  }
  const leadMs = Number(ctx.getEngineConfig().appointmentReminderLeadMinutes ?? 10) * 60_000;
  for (const due of dueReminders(ctx.appointments.values(), now, leadMs)) {
    const a = ctx.appointments.get(due.id);
    if (!a) continue;
    const updated: Appointment = { ...a, preReminderSent: true, startReminderSent: a.startReminderSent || due.kind === 'START' };
    ctx.appointments.set(a.id, updated);
    void runtime.save(updated).catch((err) => console.warn('[RoomManager] Rappel de rendez-vous non enregistré:', err instanceof Error ? err.message : String(err)));
    const people = [a.organizerId, ...a.yes.map((p) => p.userId)];
    const isStart = due.kind === 'START';
    for (const uid of people) {
      const title = isStart ? '📅 C\'est l\'heure !' : `📅 Ta partie commence ${describeDelay(a.startsAt - now)}`;
      const body = isStart ? 'Ouvre Social pour retrouver tes joueurs et ouvrir la table.' : `Rendez-vous avec ${uid === a.organizerId ? 'tes amis' : a.organizerName}. Prépare-toi.`;
      const open = ctx.clients.get(uid);
      if (open && open.socket.readyState === WebSocket.OPEN) ctx.sendMessage(open.socket, { type: 'NOTIFICATION', notification: `${title} ${body}` });
      appointmentPush(uid, title, body, updated, `apt-${due.kind}-${a.id}`);
    }
  }
}
