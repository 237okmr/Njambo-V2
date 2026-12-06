import { WebSocket } from 'ws';
import type { GameInvitation } from '../../src/types';
import type { ClientMessage } from '../types';
import { pushService, buildGameUrl, buildCashGameUrl } from '../pushService';
import { checkInviteQuota, isGoogleUserId, mayReceiveInvite } from './onlinePlayersRules';
import type { SocialClient, SocialContext } from './socialContext';

export async function handleSendDirectInvite(ctx: SocialContext, client: SocialClient, msg: ClientMessage): Promise<void> {
  if (msg.isGuest || !ctx.isVerifiedGooglePlayer(client)) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'JOIN_REFUSED',
      error: "Connexion Google requise : connecte-toi pour inviter un joueur.",
    });
    return;
  }

  if (!msg.targetPlayerId || !msg.roomCode) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'GENERIC',
      error: 'L\'invitation n\'a pas pu être envoyée. Réessaie.',
    });
    return;
  }

  // 1. Protection Auto-invitation (SELF_INVITE)
  if (msg.targetPlayerId === client.playerId) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'SELF_INVITE',
      error: 'Tu ne peux pas t\'inviter toi-même.',
    });
    return;
  }

  // 2. Protection Sanction Fair-Play sur l'expéditeur (BANNED)
  const serverSanction = ctx.getActivePlayerSanction(client.playerId);
  const effectiveSanction = serverSanction ? {
    type: serverSanction.sanctionType || (serverSanction.status === 'BANNED' ? 'TEMP_BAN' : undefined),
    reason: serverSanction.bannedReason || 'Sanction Fair-Play active',
    expiresAt: serverSanction.banExpiresAt,
    active: true,
  } : (msg.fairPlaySanction && msg.fairPlaySanction.active ? msg.fairPlaySanction : null);

  if (effectiveSanction && effectiveSanction.active) {
    if (effectiveSanction.type === 'TEMP_BAN' || effectiveSanction.type === 'PERM_BAN') {
      const isStillActive = !effectiveSanction.expiresAt || Date.now() < effectiveSanction.expiresAt;
      if (isStillActive) {
        const remainingMinutes = effectiveSanction.expiresAt ? Math.ceil((effectiveSanction.expiresAt - Date.now()) / 60000) : 0;
        ctx.sendMessage(client.socket, {
          type: 'ERROR',
          errorCode: 'BANNED',
          error: `🚫 Accès refusé par le Fair-Play (${effectiveSanction.type}) : ${effectiveSanction.reason}${
            remainingMinutes > 0 ? ` (expire dans ${remainingMinutes} min)` : ''
          }`,
        });
        return;
      }
    }
  }

  const room = ctx.rooms.get(msg.roomCode);
  if (!room) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'ROOM_NOT_FOUND',
      error: 'Salon introuvable pour envoyer l\'invitation.',
    });
    return;
  }

  if (client.roomCode !== msg.roomCode || !(room.players || []).some((p) => p.id === client.playerId)) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'FORBIDDEN',
      error: 'Tu ne peux inviter que dans une table où tu es assis.',
    });
    return;
  }

  if (room.status !== 'LOBBY') {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'GENERIC',
      error: 'Cette partie a déjà commencé : on ne peut plus y inviter.',
    });
    return;
  }

  // 3. Protection Liste de blocage bi-directionnelle (BLOCKED)
  let isBlocked = false;
  try {
    const [senderBlocked, targetBlocked] = await Promise.all([
      ctx.getBlockedIds(client.playerId),
      ctx.getBlockedIds(msg.targetPlayerId),
    ]);
    isBlocked = senderBlocked.has(msg.targetPlayerId) || targetBlocked.has(client.playerId);
  } catch (err) {
    console.error('[RoomManager] Erreur lors de la vérification des blocages:', err);
  }

  if (isBlocked) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'BLOCKED',
      error: 'Impossible d\'envoyer l\'invitation à ce joueur.',
    });
    return;
  }

  // 3 bis. Le destinataire accepte-t-il cette invitation ? Un seul message de refus, quelle qu'en soit la raison :
  // on ne révèle ni un réglage de visibilité, ni une pause ou une exclusion Kora Cash.
  const unavailable = () =>
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'GENERIC',
      error: 'Ce joueur ne peut pas recevoir ton invitation pour le moment.',
    });

  if (!isGoogleUserId(msg.targetPlayerId)) {
    unavailable();
    return;
  }
  const targetSettings = await ctx.loadPresenceSettings(msg.targetPlayerId);
  if (!targetSettings) {
    unavailable();
    return;
  }
  if (targetSettings.hidden || targetSettings.friendsOnlyInvites) {
    const targetFriends = await ctx.getConfirmedFriendIds(msg.targetPlayerId);
    if (!mayReceiveInvite(targetSettings, targetFriends.has(client.playerId))) {
      unavailable();
      return;
    }
  }
  if (room.cash) {
    // Table d'argent réel : l'hôte doit y être assis, et l'invité doit pouvoir s'y asseoir (18 ans confirmés, ni pause ni exclusion).
    try {
      const runtime = ctx.getCashRuntime();
      const access = await runtime.getAccess();
      const targetOk = access.open && room.cash.seats[client.playerId]?.open === true && (await runtime.hasConsent(msg.targetPlayerId)) && (await runtime.checkEntry(msg.targetPlayerId)) === null;
      if (!targetOk) {
        unavailable();
        return;
      }
    } catch (err) {
      console.warn('[RoomManager] Contrôle de l\'invitation Kora Cash impossible:', err instanceof Error ? err.message : String(err));
      unavailable();
      return;
    }
  }

  // 4. Protection Limitation de fréquence / Anti-Spam (RATE_LIMITED)
  const now = Date.now();
  let existingPendingInvite = false;
  for (const invite of ctx.pendingInvitations.values()) {
    if (
      invite.fromUserId === client.playerId &&
      invite.toUserId === msg.targetPlayerId &&
      invite.status === 'PENDING' &&
      invite.expiresAt > now
    ) {
      existingPendingInvite = true;
      break;
    }
  }

  if (existingPendingInvite) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'RATE_LIMITED',
      error: 'Une invitation est déjà en cours avec ce joueur.',
    });
    return;
  }

  const engineConfig = ctx.getEngineConfig();
  const inviteCooldownSeconds = Number(engineConfig.directInviteCooldownSeconds ?? 30);
  const invitePairKey = `${client.playerId}_${msg.targetPlayerId}`;
  const lastInviteTime = ctx.lastDirectInviteTimestamps.get(invitePairKey) || 0;
  const elapsedSeconds = (now - lastInviteTime) / 1000;
  if (elapsedSeconds < inviteCooldownSeconds) {
    const remainingSeconds = Math.ceil(inviteCooldownSeconds - elapsedSeconds);
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'RATE_LIMITED',
      error: `Patiente ${remainingSeconds} seconde${remainingSeconds > 1 ? 's' : ''} avant de réinviter ce joueur.`,
    });
    return;
  }

  const quotaMax = Number(engineConfig.directInviteMaxPerHour ?? 10);
  // delay-ok: fenêtre de l'unité « par heure » du plafond d'invitations (le plafond lui-même est réglable dans katika)
  const quota = checkInviteQuota(ctx.directInviteSendLog.get(client.playerId) || [], now, quotaMax, 3600000);
  if (!quota.allowed) {
    const minutes = Math.max(1, Math.ceil(quota.retryAfterMs / 60000));
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'RATE_LIMITED',
      error: `Tu as déjà envoyé ${quotaMax} invitations cette heure. Réessaie dans ${minutes} minute${minutes > 1 ? 's' : ''}.`,
    });
    return;
  }

  const targetClient = ctx.clients.get(msg.targetPlayerId);
  const inviteId = 'inv_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36);
  const fromName = msg.playerName || room.hostName || 'Un joueur';
  const invitation: GameInvitation = {
    id: inviteId,
    fromUserId: client.playerId,
    fromUserName: fromName,
    fromUserAvatar: msg.avatarSeed || 'host',
    toUserId: msg.targetPlayerId,
    roomCode: msg.roomCode,
    baseBet: room.baseBet,
    ...(room.cash ? { cash: true, rakePercent: room.cash.rakePercent } : { initialCapital: room.initialCapital }),
    status: 'PENDING',
    createdAt: now,
    expiresAt: now + Number(engineConfig.directInviteLifetimeSeconds ?? 120) * 1000,
  };

  ctx.pendingInvitations.set(inviteId, invitation);
  ctx.lastDirectInviteTimestamps.set(invitePairKey, now);
  ctx.directInviteSendLog.set(client.playerId, [...quota.kept, now]);

  let deliveredViaWs = false;
  // 1. Forward invitation via active WebSocket if online
  if (targetClient && targetClient.socket.readyState === WebSocket.OPEN) {
    ctx.sendMessage(targetClient.socket, {
      type: 'DIRECT_INVITE_RECEIVED',
      invitation,
      timestamp: Date.now(),
    });
    deliveredViaWs = true;
  }

  // 2. Dispatch Web Push Notification (PWA / Mobile / Background)
  pushService.sendNotificationToUser(msg.targetPlayerId, {
    title: room.cash ? `🃏 ${fromName} t'invite à une table Kora Cash` : `🃏 ${fromName} te lance un défi !`,
    body: room.cash
      ? `Table #${msg.roomCode} · Mise ${room.baseBet} FCFA · argent réel, 18 ans et plus.`
      : `Table #${msg.roomCode} · ${room.baseBet} jetons · ça part dans 2 min.`,
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    tag: `invite-${inviteId}`,
    data: {
      type: 'INVITATION',
      roomCode: msg.roomCode,
      inviteId,
      fromUserId: client.playerId,
      fromUserName: fromName,
      expiresAt: invitation.expiresAt,
      url: room.cash ? buildCashGameUrl(msg.roomCode) : buildGameUrl(msg.roomCode),
    },
  }).catch((err) => {
    console.warn('[RoomManager] Web Push dispatch notice:', err);
  });

  // Acknowledge to sender
  ctx.sendMessage(client.socket, {
    type: 'NOTIFICATION',
    notification: deliveredViaWs
      ? `Invitation transmise à ton contact pour le salon ${msg.roomCode}.`
      : `Invitation envoyée par notification pour le salon ${msg.roomCode}.`,
  });
}

export function handleRespondDirectInvite(ctx: SocialContext, client: SocialClient, msg: ClientMessage): void {
  if (!msg.inviteId) return;
  const invite = ctx.pendingInvitations.get(msg.inviteId);
  if (!invite) {
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'INVITE_EXPIRED',
      error: 'Cette invitation a expiré ou n\'existe plus.',
    });
    return;
  }

  // Seul le destinataire répond, et seulement tant que l'invitation est valable.
  if (invite.toUserId !== client.playerId) return;
  if (invite.expiresAt <= Date.now()) {
    ctx.pendingInvitations.delete(msg.inviteId);
    ctx.sendMessage(client.socket, {
      type: 'ERROR',
      errorCode: 'INVITE_EXPIRED',
      error: 'Cette invitation a expiré ou n\'existe plus.',
    });
    return;
  }

  invite.status = msg.agree ? 'ACCEPTED' : 'DECLINED';
  ctx.pendingInvitations.delete(msg.inviteId);

  // Notify sender of response
  const senderClient = ctx.clients.get(invite.fromUserId);
  if (senderClient && senderClient.socket.readyState === WebSocket.OPEN) {
    ctx.sendMessage(senderClient.socket, {
      type: 'INVITE_FEEDBACK',
      inviteFeedback: {
        inviteId: invite.id,
        agree: !!msg.agree,
        responderName: msg.playerName || 'Ton invité',
        roomCode: invite.roomCode,
      },
      timestamp: Date.now(),
    });
  }

  // Table Kora Cash : pas d'entrée automatique. L'invité passe par la page d'invitation Cash (mise, commission, 18 ans,
  // choix de son entrée) et le serveur reste seul juge de son siège.
  if (msg.agree && !invite.cash) {
    ctx.handleJoinRoom(client, {
      type: 'JOIN_ROOM',
      playerId: client.playerId,
      playerName: msg.playerName,
      avatarSeed: msg.avatarSeed,
      roomCode: invite.roomCode,
      confirmLeaveCurrent: msg.confirmLeaveCurrent,
    });
  }
}
