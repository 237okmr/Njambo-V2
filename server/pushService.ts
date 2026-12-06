import webpush from 'web-push';
import crypto from 'crypto';
import { recordPushOutcome } from './rooms/connectionMetrics';
import { getFirebaseAdminAppDb } from './firebaseAdmin';
import { recordServerReads } from './katika/readBudget';

export interface PushSubscriptionData {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export type PushType =
  | 'INVITATION'
  | 'GAME_START'
  | 'YOUR_TURN'
  | 'DISCONNECTED'
  | 'FORFEIT_WARNING'
  | 'FORFEIT_DECLARED'
  | 'PLAYER_JOINED'
  | 'RANK_CHANGE'
  | 'SEARCH_CALL'
  | 'APPOINTMENT'
  | 'SYSTEM';

/** Alertes « table en danger » : jamais coupées par le mode nuit quand le joueur est assis à une table. */
const CRITICAL_TYPES: PushType[] = ['DISCONNECTED', 'FORFEIT_WARNING', 'FORFEIT_DECLARED'];

/** Préférences choisies par le joueur dans l'app, synchronisées avec l'abonnement. */
export interface ServerPushPreferences {
  turnReminders: boolean;
  directInvites: boolean;
  rematches: boolean;
  gameStartAlerts: boolean;
  tableAlerts: boolean; // déconnexion / avertissements de forfait
  hostJoinAlerts?: boolean; // notification quand un joueur rejoint la table de l'hôte
  rankChanges?: boolean; // perte de rang ou nouveau meilleur rang
  searchCalls?: boolean; // quelqu'un cherche une partie
  appointments?: boolean; // rendez-vous proposés, réponses, rappels
  quietHoursEnabled: boolean;
  quietHoursStart: number; // 0-23, heure locale du joueur
  quietHoursEnd: number; // 0-23, heure locale du joueur
  tzOffsetMinutes: number; // décalage local du joueur par rapport à UTC (ex. Cameroun = 60)
}

export const DEFAULT_SERVER_PUSH_PREFERENCES: ServerPushPreferences = {
  turnReminders: true,
  directInvites: true,
  rematches: true,
  gameStartAlerts: true,
  tableAlerts: true,
  hostJoinAlerts: true,
  rankChanges: true,
  searchCalls: true,
  appointments: true,
  quietHoursEnabled: false,
  quietHoursStart: 23,
  quietHoursEnd: 8,
  tzOffsetMinutes: 60,
};

export interface UserSubscriptionRecord {
  userId: string;
  userName?: string;
  subscription: PushSubscriptionData;
  createdAt: number;
  userAgent?: string;
  preferences?: ServerPushPreferences;
}

/**
 * Durée de vie et priorité par type : une alerte de tour n'a aucun sens 1 h plus tard
 * (le tour dure ~15 s), alors qu'une invitation reste valable 2 minutes côté serveur.
 */
const PUSH_POLICY: Record<PushType, { ttl: number; urgency: 'high' | 'normal' }> = {
  INVITATION: { ttl: 120, urgency: 'high' },
  GAME_START: { ttl: 300, urgency: 'high' },
  YOUR_TURN: { ttl: 30, urgency: 'high' },
  DISCONNECTED: { ttl: 180, urgency: 'high' },
  FORFEIT_WARNING: { ttl: 60, urgency: 'high' },
  FORFEIT_DECLARED: { ttl: 600, urgency: 'normal' },
  PLAYER_JOINED: { ttl: 120, urgency: 'high' },
  RANK_CHANGE: { ttl: 6 * 3600, urgency: 'normal' },
  SEARCH_CALL: { ttl: 600, urgency: 'normal' },
  APPOINTMENT: { ttl: 900, urgency: 'high' },
  SYSTEM: { ttl: 3600, urgency: 'normal' },
};

/**
 * URL de destination d'une notification. Elle DOIT rester dans le scope de la PWA ("/game/"),
 * sinon Chrome Android ouvre le navigateur au lieu de l'application installée.
 */
export function buildGameUrl(roomCode?: string): string {
  return roomCode ? `/game/?join=${encodeURIComponent(roomCode)}` : '/game/';
}

/** Destination d'une invitation à une table Kora Cash : la page d'invitation Cash, jamais le salon gratuit. */
export function buildCashGameUrl(roomCode: string): string {
  return `/game/?cash=${encodeURIComponent(roomCode)}`;
}

function sanitizeTopic(tag?: string): string | undefined {
  if (!tag) return undefined;
  const cleaned = tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  return cleaned || undefined;
}

export function isTypeAllowed(type: PushType | undefined, prefs: ServerPushPreferences): boolean {
  switch (type) {
    case 'YOUR_TURN':
      return prefs.turnReminders;
    case 'INVITATION':
      return prefs.directInvites;
    case 'GAME_START':
      return prefs.gameStartAlerts;
    case 'DISCONNECTED':
    case 'FORFEIT_WARNING':
    case 'FORFEIT_DECLARED':
      return prefs.tableAlerts;
    case 'PLAYER_JOINED':
      return prefs.hostJoinAlerts ?? true;
    case 'RANK_CHANGE':
      return prefs.rankChanges ?? true;
    case 'SEARCH_CALL':
      return prefs.searchCalls ?? true;
    case 'APPOINTMENT':
      return prefs.appointments ?? true;
    default:
      return true; // SYSTEM (test, messages admin) : toujours livré
  }
}

export function isQuietNow(prefs: ServerPushPreferences, nowMs: number = Date.now()): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const localHour = new Date(nowMs + (prefs.tzOffsetMinutes || 0) * 60_000).getUTCHours();
  const { quietHoursStart: start, quietHoursEnd: end } = prefs;
  return start > end ? localHour >= start || localHour < end : localHour >= start && localHour < end;
}

/** Vrai si l'heure locale du joueur tombe dans la plage, y compris si elle traverse minuit. */
export function isInNightWindow(tzOffsetMinutes: number, startHour: number, endHour: number, nowMs: number = Date.now()): boolean {
  const localHour = new Date(nowMs + (tzOffsetMinutes || 0) * 60_000).getUTCHours();
  return startHour > endHour ? localHour >= startHour || localHour < endHour : localHour >= startHour && localHour < endHour;
}

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  tag?: string;
  data?: {
    type?: PushType;
    app?: 'game' | 'copilot';
    sentAt?: number;
    roomCode?: string;
    inviteId?: string;
    fromUserId?: string;
    fromUserName?: string;
    url?: string;
    [key: string]: any;
  };
}

export function getSubscriptionId(userId: string, endpoint: string): string {
  const hash = crypto.createHash('sha256').update(endpoint).digest('hex');
  return `${userId}_${hash.slice(0, 32)}`;
}

export interface PushSubscriptionStore {
  save(docId: string, record: UserSubscriptionRecord): Promise<void>;
  mergePreferences(docId: string, preferences: ServerPushPreferences): Promise<void>;
  remove(docId: string): Promise<void>;
  listByUser(userId: string): Promise<UserSubscriptionRecord[]>;
  listAll(): Promise<UserSubscriptionRecord[]>;
}

const PUSH_COLLECTION = 'push_subscriptions';

function toSubscriptionRecord(raw: unknown): UserSubscriptionRecord | null {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, any>) : null;
  if (!data || typeof data.userId !== 'string' || !data.subscription?.endpoint) return null;
  return {
    userId: data.userId,
    userName: data.userName,
    subscription: data.subscription,
    createdAt: data.createdAt,
    userAgent: data.userAgent,
    preferences: data.preferences,
  };
}

export const firestorePushStore: PushSubscriptionStore = {
  async save(docId, record) {
    await getFirebaseAdminAppDb().collection(PUSH_COLLECTION).doc(docId).set(record);
  },
  async mergePreferences(docId, preferences) {
    await getFirebaseAdminAppDb().collection(PUSH_COLLECTION).doc(docId).set({ preferences }, { merge: true });
  },
  async remove(docId) {
    await getFirebaseAdminAppDb().collection(PUSH_COLLECTION).doc(docId).delete();
  },
  async listByUser(userId) {
    const snapshot = await getFirebaseAdminAppDb()
      .collection(PUSH_COLLECTION)
      .where('userId', '==', userId)
      .get();
    recordServerReads(snapshot.size || 1);
    const out: UserSubscriptionRecord[] = [];
    snapshot.docs.forEach((d) => {
      const rec = toSubscriptionRecord(d.data());
      if (rec) out.push(rec);
    });
    return out;
  },
  async listAll() {
    const snapshot = await getFirebaseAdminAppDb().collection(PUSH_COLLECTION).get();
    recordServerReads(snapshot.size || 1);
    const out: UserSubscriptionRecord[] = [];
    snapshot.docs.forEach((d) => {
      const rec = toSubscriptionRecord(d.data());
      if (rec) out.push(rec);
    });
    return out;
  },
};

export type PushNotificationSender = (
  subscription: PushSubscriptionData,
  payload: string,
  options: webpush.RequestOptions
) => Promise<unknown>;

const defaultPushSender: PushNotificationSender = (subscription, payload, options) =>
  webpush.sendNotification(subscription as any, payload, options);

class PushService {
  private vapidPublicKey: string = '';
  private vapidPrivateKey: string = '';
  private vapidPersistent: boolean = false;
  private subscriptions: Map<string, UserSubscriptionRecord[]> = new Map(); // userId -> subscriptions (In-memory fallback cache)
  private store: PushSubscriptionStore = firestorePushStore;
  private sender: PushNotificationSender = defaultPushSender;
  private persistenceEnabled: boolean = false;

  constructor() {
    this.initVapidKeys();
  }

  public enableFirestorePersistence(): void {
    this.persistenceEnabled = true;
  }

  private isStoreActive(): boolean {
    return this.store !== firestorePushStore || this.persistenceEnabled;
  }

  public setStoreForTest(store: PushSubscriptionStore | null): void {
    this.store = store ?? firestorePushStore;
  }

  public setSenderForTest(sender: PushNotificationSender | null): void {
    this.sender = sender ?? defaultPushSender;
  }

  public clearMemoryForTest(): void {
    this.subscriptions.clear();
  }

  private initVapidKeys() {
    // Check if environment variables exist, otherwise generate a consistent key pair
    const envPublic = process.env.VAPID_PUBLIC_KEY;
    const envPrivate = process.env.VAPID_PRIVATE_KEY;

    if (envPublic && envPrivate) {
      this.vapidPublicKey = envPublic;
      this.vapidPrivateKey = envPrivate;
      this.vapidPersistent = true;
    } else {
      // Clés temporaires : valables uniquement jusqu'au prochain redémarrage du serveur.
      // Tous les abonnements créés avec elles deviendront invalides (erreurs 401/403 au prochain envoi).
      // => définir VAPID_PUBLIC_KEY et VAPID_PRIVATE_KEY dans les Secrets et ne plus jamais les régénérer.
      const generated = webpush.generateVAPIDKeys();
      this.vapidPublicKey = generated.publicKey;
      this.vapidPrivateKey = generated.privateKey;
      console.error(
        '[PushService] ⚠️ VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY absentes : clés TEMPORAIRES générées. ' +
        'Les notifications push cesseront de fonctionner à chaque redémarrage du serveur.'
      );
    }

    try {
      webpush.setVapidDetails(
        process.env.VAPID_SUBJECT || 'mailto:support@njambokora.com',
        this.vapidPublicKey,
        this.vapidPrivateKey
      );
      console.log('[PushService] Web Push VAPID configured successfully');
    } catch (err) {
      console.error('[PushService] Failed to set VAPID details:', err);
    }
  }

  public getPublicKey(): string {
    return this.vapidPublicKey;
  }

  public isVapidPersistent(): boolean {
    return this.vapidPersistent;
  }

  public registerSubscription(
    userId: string,
    userName: string | undefined,
    subscription: PushSubscriptionData,
    userAgent?: string,
    preferences?: Partial<ServerPushPreferences>
  ): boolean {
    if (!userId || !subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
      return false;
    }

    const prefs: ServerPushPreferences = { ...DEFAULT_SERVER_PUSH_PREFERENCES, ...(preferences || {}) };
    const now = Date.now();
    const record: UserSubscriptionRecord = {
      userId,
      userName: userName || 'Anonyme',
      subscription,
      createdAt: now,
      userAgent: userAgent || '',
      preferences: prefs,
    };

    const docId = getSubscriptionId(userId, subscription.endpoint);
    if (this.isStoreActive()) {
      this.store.save(docId, record).catch((err: any) => {
        console.error(`[PushService] Failed to save push subscription to Firestore for user ${userId}:`, err);
      });
    }

    // Miroir mémoire (repli si Firestore est indisponible)
    const existing = this.subscriptions.get(userId) || [];
    const filtered = existing.filter((s) => s.subscription.endpoint !== subscription.endpoint);
    filtered.push({ userId, userName, subscription, createdAt: now, userAgent, preferences: prefs });
    this.subscriptions.set(userId, filtered);
    return true;
  }

  /** Met à jour les préférences d'un appareil déjà abonné (changement dans l'écran Profil). */
  public updatePreferences(userId: string, endpoint: string, preferences: Partial<ServerPushPreferences>): boolean {
    if (!userId || !endpoint) return false;
    const list = this.subscriptions.get(userId) || [];
    const record = list.find((s) => s.subscription.endpoint === endpoint);
    const merged: ServerPushPreferences = {
      ...DEFAULT_SERVER_PUSH_PREFERENCES,
      ...(record?.preferences || {}),
      ...preferences,
    };
    if (record) record.preferences = merged;

    if (this.isStoreActive()) {
      const docId = getSubscriptionId(userId, endpoint);
      this.store.mergePreferences(docId, merged).catch((err: any) => {
        console.error('[PushService] Failed to update push preferences:', err);
      });
    }
    return true;
  }

  public removeSubscription(userId: string, endpoint: string): boolean {
    if (this.isStoreActive()) {
      const docId = getSubscriptionId(userId, endpoint);
      this.store
        .remove(docId)
        .then(() => {
          console.log(`[PushService] Deleted push subscription from Firestore for user ${userId}`);
        })
        .catch((err: any) => {
          console.error(`[PushService] Failed to delete push subscription from Firestore:`, err);
        });
    }

    const existing = this.subscriptions.get(userId);
    if (!existing) return false;

    const filtered = existing.filter((s) => s.subscription.endpoint !== endpoint);
    if (filtered.length === 0) {
      this.subscriptions.delete(userId);
    } else {
      this.subscriptions.set(userId, filtered);
    }
    return true;
  }

  public async sendNotificationToUser(
    userId: string,
    payload: PushPayload,
    options?: { onlyEndpoint?: string; nightWindow?: { startHour: number; endHour: number } }
  ): Promise<{ success: number; failed: number; deferred: number }> {
    let userSubs: UserSubscriptionRecord[] = [];

    if (this.isStoreActive()) {
      try {
        userSubs = await this.store.listByUser(userId);
      } catch (err) {
        console.error(`[PushService] Failed to load push subscriptions from Firestore for user ${userId}, falling back to memory:`, err);
        userSubs = this.subscriptions.get(userId) || [];
      }
    } else {
      userSubs = this.subscriptions.get(userId) || [];
    }

    if (options?.onlyEndpoint) {
      userSubs = userSubs.filter((r) => r.subscription.endpoint === options.onlyEndpoint);
    }

    const type = payload.data?.type;

    if (userSubs.length === 0) {
      recordPushOutcome(type, 'no_subscription');
      return { success: 0, failed: 0, deferred: 0 };
    }

    const policy = PUSH_POLICY[type || 'SYSTEM'] || PUSH_POLICY.SYSTEM;
    const payloadString = JSON.stringify({
      title: payload.title,
      body: payload.body,
      icon: payload.icon || '/icon-192.png',
      badge: payload.badge || '/badge-96.png',
      tag: payload.tag || 'njambo-kora-notification',
      data: { app: 'game', sentAt: Date.now(), ...(payload.data || {}) },
    });

    let successCount = 0;
    let failedCount = 0;
    let deferredCount = 0;
    const invalidEndpoints: string[] = [];

    const sendPromises = userSubs.map(async (record) => {
      // Respect des préférences du joueur (types d'alerte + mode nuit) côté serveur,
      // seul endroit où elles peuvent réellement empêcher l'envoi.
      const prefs: ServerPushPreferences = { ...DEFAULT_SERVER_PUSH_PREFERENCES, ...(record.preferences || {}) };
      if (!isTypeAllowed(type, prefs)) {
        recordPushOutcome(type, 'blocked_prefs');
        return;
      }
      // Annonce non urgente : elle attend le matin du joueur au lieu de le réveiller ou d'être perdue.
      if (options?.nightWindow && (isQuietNow(prefs) || isInNightWindow(prefs.tzOffsetMinutes, options.nightWindow.startHour, options.nightWindow.endHour))) {
        deferredCount++;
        recordPushOutcome(type, 'deferred');
        return;
      }
      if (type !== 'SYSTEM' && !CRITICAL_TYPES.includes(type as PushType) && isQuietNow(prefs)) {
        recordPushOutcome(type, 'quiet');
        return;
      }

      try {
        await this.sender(record.subscription, payloadString, {
          TTL: policy.ttl,
          urgency: policy.urgency,
          topic: sanitizeTopic(payload.tag),
        });
        successCount++;
        recordPushOutcome(type, 'ok');
      } catch (err: any) {
        failedCount++;
        const code = err?.statusCode;
        recordPushOutcome(type, 'failed', code);
        console.warn(`[PushService] Failed push to ${userId}:`, code || err?.message);
        // 404/410 : abonnement expiré. 401/403 : abonnement créé avec une autre clé VAPID
        // (ex. clés régénérées au redémarrage) : il est inutilisable, le client se réabonnera seul.
        if (code === 404 || code === 410 || code === 401 || code === 403) {
          invalidEndpoints.push(record.subscription.endpoint);
        }
      }
    });

    await Promise.all(sendPromises);

    // Clean up expired subscriptions
    if (invalidEndpoints.length > 0) {
      if (this.isStoreActive()) {
        for (const endpoint of invalidEndpoints) {
          const docId = getSubscriptionId(userId, endpoint);
          this.store.remove(docId).catch(() => {});
        }
      }

      // Sync memory fallback cache
      const memorySubs = this.subscriptions.get(userId);
      if (memorySubs) {
        const remaining = memorySubs.filter((s) => !invalidEndpoints.includes(s.subscription.endpoint));
        if (remaining.length === 0) {
          this.subscriptions.delete(userId);
        } else {
          this.subscriptions.set(userId, remaining);
        }
      }
    }

    return { success: successCount, failed: failedCount, deferred: deferredCount };
  }

  public async broadcastToAll(payload: PushPayload): Promise<{ success: number; failed: number }> {
    let totalSuccess = 0;
    let totalFailed = 0;

    if (this.isStoreActive()) {
      try {
        const allSubs = await this.store.listAll();
        const userIds = new Set(allSubs.map((r) => r.userId).filter(Boolean));
        for (const userId of userIds) {
          const res = await this.sendNotificationToUser(userId, payload);
          totalSuccess += res.success;
          totalFailed += res.failed;
        }
        return { success: totalSuccess, failed: totalFailed };
      } catch (err) {
        console.error('[PushService] Broadcast failed from Firestore, falling back to memory:', err);
      }
    }

    // Memory cache fallback
    for (const userId of this.subscriptions.keys()) {
      const res = await this.sendNotificationToUser(userId, payload);
      totalSuccess += res.success;
      totalFailed += res.failed;
    }
    return { success: totalSuccess, failed: totalFailed };
  }

  public getSubscribersCount(): number {
    let count = 0;
    for (const subs of this.subscriptions.values()) {
      count += subs.length;
    }
    return count;
  }
}

export const pushService = new PushService();
