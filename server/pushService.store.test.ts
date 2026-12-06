import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SERVER_PUSH_PREFERENCES,
  getSubscriptionId,
  pushService,
  type PushSubscriptionData,
  type PushSubscriptionStore,
  type ServerPushPreferences,
  type UserSubscriptionRecord,
} from './pushService';

const sub = (endpoint: string): PushSubscriptionData => ({
  endpoint,
  keys: { p256dh: 'key-p256dh', auth: 'key-auth' },
});

function createMemoryStore(initial: Array<[string, UserSubscriptionRecord]> = []) {
  const docs = new Map<string, UserSubscriptionRecord>(initial);
  const store: PushSubscriptionStore = {
    async save(docId, record) {
      docs.set(docId, structuredClone(record));
    },
    async mergePreferences(docId, preferences) {
      const existing = docs.get(docId);
      if (existing) {
        docs.set(docId, { ...existing, preferences: { ...preferences } });
      } else {
        docs.set(docId, {
          userId: docId.split('_')[0] || '',
          subscription: sub('https://placeholder'),
          createdAt: Date.now(),
          preferences: { ...preferences },
        });
      }
    },
    async remove(docId) {
      docs.delete(docId);
    },
    async listByUser(userId) {
      return Array.from(docs.values()).filter((r) => r.userId === userId).map((r) => structuredClone(r));
    },
    async listAll() {
      return Array.from(docs.values()).map((r) => structuredClone(r));
    },
  };
  return { docs, store };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

beforeEach(() => {
  pushService.clearMemoryForTest();
});

afterEach(() => {
  pushService.setStoreForTest(null);
  pushService.setSenderForTest(null);
  pushService.clearMemoryForTest();
});

describe('PushService — persistance via store Admin et repli mémoire', () => {
  it('registerSubscription enregistre dans le store sous getSubscriptionId et met à jour le miroir mémoire', async () => {
    const { docs, store } = createMemoryStore();
    pushService.setStoreForTest(store);

    const endpoint = 'https://push.example/device-1';
    const ok = pushService.registerSubscription('u1', 'Awa', sub(endpoint), 'Mozilla/5.0', { turnReminders: false });
    assert.equal(ok, true);
    await flush();

    const docId = getSubscriptionId('u1', endpoint);
    const saved = docs.get(docId);
    assert.ok(saved);
    assert.equal(saved.userId, 'u1');
    assert.equal(saved.userName, 'Awa');
    assert.equal(saved.subscription.endpoint, endpoint);
    assert.equal(saved.preferences?.turnReminders, false);
    assert.equal(pushService.getSubscribersCount(), 1);
  });

  it('updatePreferences fusionne les préférences dans le store et en mémoire', async () => {
    const { docs, store } = createMemoryStore();
    pushService.setStoreForTest(store);

    const endpoint = 'https://push.example/device-2';
    pushService.registerSubscription('u1', 'Awa', sub(endpoint));
    await flush();

    const updated = pushService.updatePreferences('u1', endpoint, {
      directInvites: false,
      quietHoursEnabled: true,
    } as Partial<ServerPushPreferences>);
    assert.equal(updated, true);
    await flush();

    const docId = getSubscriptionId('u1', endpoint);
    const saved = docs.get(docId);
    assert.equal(saved?.preferences?.directInvites, false);
    assert.equal(saved?.preferences?.quietHoursEnabled, true);
    assert.equal(saved?.preferences?.turnReminders, DEFAULT_SERVER_PUSH_PREFERENCES.turnReminders);
  });

  it('removeSubscription supprime dans le store et en mémoire', async () => {
    const { docs, store } = createMemoryStore();
    pushService.setStoreForTest(store);

    const endpoint = 'https://push.example/device-3';
    pushService.registerSubscription('u1', 'Awa', sub(endpoint));
    await flush();

    const docId = getSubscriptionId('u1', endpoint);
    assert.equal(docs.has(docId), true);
    assert.equal(pushService.removeSubscription('u1', endpoint), true);
    await flush();

    assert.equal(docs.has(docId), false);
    assert.equal(pushService.getSubscribersCount(), 0);
  });

  it('sendNotificationToUser lit le store et bascule sur le miroir mémoire en cas de panne du store', async () => {
    const { store } = createMemoryStore();
    const sentTo: string[] = [];
    pushService.setSenderForTest(async (s) => {
      sentTo.push(s.endpoint);
    });

    // 1. Lecture normale depuis le store
    const epStore = 'https://push.example/store-only';
    await store.save(getSubscriptionId('u2', epStore), {
      userId: 'u2',
      subscription: sub(epStore),
      createdAt: Date.now(),
      preferences: DEFAULT_SERVER_PUSH_PREFERENCES,
    });
    pushService.setStoreForTest(store);

    const resStore = await pushService.sendNotificationToUser('u2', { title: 'Test', body: 'Hello' });
    assert.equal(resStore.success, 1);
    assert.deepEqual(sentTo, [epStore]);

    // 2. Panne du store : repli automatique sur le miroir mémoire
    const epMem = 'https://push.example/memory-fallback';
    pushService.registerSubscription('u3', 'Ben', sub(epMem));
    pushService.setStoreForTest({
      ...store,
      async listByUser() {
        throw new Error('Firestore indisponible');
      },
    });

    const resMem = await pushService.sendNotificationToUser('u3', { title: 'Test', body: 'Fallback' });
    assert.equal(resMem.success, 1);
    assert.deepEqual(sentTo, [epStore, epMem]);
  });

  it('sendNotificationToUser purge les abonnements expirés (410 / 404) dans le store et en mémoire', async () => {
    const { docs, store } = createMemoryStore();
    pushService.setStoreForTest(store);

    const ep410 = 'https://push.example/gone-410';
    const ep404 = 'https://push.example/missing-404';
    const epOk = 'https://push.example/ok-200';
    pushService.registerSubscription('u1', 'Awa', sub(ep410));
    pushService.registerSubscription('u1', 'Awa', sub(ep404));
    pushService.registerSubscription('u1', 'Awa', sub(epOk));
    await flush();

    pushService.setSenderForTest(async (s) => {
      if (s.endpoint === ep410) throw Object.assign(new Error('Gone'), { statusCode: 410 });
      if (s.endpoint === ep404) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
    });

    const res = await pushService.sendNotificationToUser('u1', { title: 'Test', body: 'Cleanup' });
    await flush();

    assert.equal(res.success, 1);
    assert.equal(res.failed, 2);
    assert.equal(docs.has(getSubscriptionId('u1', ep410)), false);
    assert.equal(docs.has(getSubscriptionId('u1', ep404)), false);
    assert.equal(docs.has(getSubscriptionId('u1', epOk)), true);
    assert.equal(pushService.getSubscribersCount(), 1);
  });

  it('broadcastToAll envoie à chaque utilisateur distinct du store et bascule en mémoire si listAll échoue', async () => {
    const { store } = createMemoryStore();
    const sentTo: string[] = [];
    pushService.setSenderForTest(async (s) => {
      sentTo.push(s.endpoint);
    });

    await store.save(getSubscriptionId('u1', 'https://push.example/u1-a'), {
      userId: 'u1',
      subscription: sub('https://push.example/u1-a'),
      createdAt: Date.now(),
    });
    await store.save(getSubscriptionId('u1', 'https://push.example/u1-b'), {
      userId: 'u1',
      subscription: sub('https://push.example/u1-b'),
      createdAt: Date.now(),
    });
    await store.save(getSubscriptionId('u2', 'https://push.example/u2-a'), {
      userId: 'u2',
      subscription: sub('https://push.example/u2-a'),
      createdAt: Date.now(),
    });
    pushService.setStoreForTest(store);

    const res1 = await pushService.broadcastToAll({ title: 'Info', body: 'Tous' });
    assert.equal(res1.success, 3);
    assert.equal(res1.failed, 0);
    assert.equal(sentTo.length, 3);

    // Panne de listAll + listByUser => repli mémoire
    sentTo.length = 0;
    pushService.registerSubscription('u9', 'Zoé', sub('https://push.example/u9-mem'));
    pushService.setStoreForTest({
      ...store,
      async listAll() {
        throw new Error('listAll KO');
      },
      async listByUser() {
        throw new Error('listByUser KO');
      },
    });

    const res2 = await pushService.broadcastToAll({ title: 'Info', body: 'Mémoire' });
    assert.equal(res2.success, 1);
    assert.deepEqual(sentTo, ['https://push.example/u9-mem']);
  });
});
