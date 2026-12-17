import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadTextBridge(extraGlobals: Record<string, any> = {}, dbUrlOverride?: string) {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected inline <script> in index.html');

  let scriptCode = match[1];
  if (dbUrlOverride !== undefined) {
    scriptCode = scriptCode.replace('PASTE_YOUR_DATABASE_URL_HERE', dbUrlOverride);
  }

  const store = new Map<string, string>();
  const mockLocalStorage = {
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
    removeItem(k: string) {
      store.delete(k);
    },
  };

  let exported: Record<string, any> | undefined;
  const sandbox: Record<string, any> = {
    console,
    Math,
    Date,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Promise,
    Error,
    TextEncoder,
    URLSearchParams,
    AbortController: globalThis.AbortController,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    encodeURIComponent,
    decodeURIComponent,
    escape,
    unescape,
    crypto: globalThis.crypto,
    localStorage: mockLocalStorage,
    navigator: { onLine: true },
    window: {
      localStorage: mockLocalStorage,
      location: { origin: 'https://textbridge.example', pathname: '/', search: '' },
    },
    document: {
      readyState: 'complete',
      addEventListener() {},
    },
    __TB_EXPORT__(api: Record<string, any>) {
      exported = api;
    },
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(scriptCode, sandbox, { filename: 'index.html#script' });
  if (!exported) throw new Error('Failed to export Text Bridge API');
  return { api: exported, store, html };
}

test('index.html has zero ntfy.sh references and includes Firebase REST DB_URL config', () => {
  const { api, html } = loadTextBridge();
  assert.equal(/ntfy\.sh/i.test(html), false, 'Must not reference ntfy.sh anywhere');
  assert.match(html, /const DB_URL = "PASTE_YOUR_DATABASE_URL_HERE";/);
  assert.equal(api.getConfiguredDbUrl(), null);
  assert.equal(
    api.getConfiguredDbUrl('https://demo-default-rtdb.firebaseio.com///'),
    'https://demo-default-rtdb.firebaseio.com'
  );
  assert.equal(
    api.buildMessagesUrl('abcd1234efgh5678', 'https://demo-default-rtdb.firebaseio.com/'),
    'https://demo-default-rtdb.firebaseio.com/rooms/abcd1234efgh5678/messages.json'
  );
  assert.equal(
    api.buildPresenceUrl('abcd1234efgh5678', 'https://demo-default-rtdb.firebaseio.com/'),
    'https://demo-default-rtdb.firebaseio.com/rooms/abcd1234efgh5678/presence.json'
  );
  assert.equal(
    api.buildMessagesPollUrl('abcd1234efgh5678', 'https://demo-default-rtdb.firebaseio.com/'),
    'https://demo-default-rtdb.firebaseio.com/rooms/abcd1234efgh5678/messages.json?orderBy=%22%24key%22&limitToLast=200'
  );
});

test('parseModeFromSearch selects PC or phone mode', () => {
  const { api } = loadTextBridge();
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(clone(api.parseModeFromSearch('')), { mode: 'pc', room: '' });
  assert.deepEqual(clone(api.parseModeFromSearch('?room=abcd1234efgh5678&phone=1')), {
    mode: 'phone',
    room: 'abcd1234efgh5678',
  });
});

test('generateRoomId generates 16 lowercase a-z0-9 characters', () => {
  const { api } = loadTextBridge();
  const r1 = api.generateRoomId();
  const r2 = api.generateRoomId();
  assert.equal(r1.length, 16);
  assert.notEqual(r1, r2);
  assert.match(r1, /^[a-z0-9]{16}$/);
});

test('accounts use tb_accounts and tb_session, reuse room on sign-in, and validate duplicates', () => {
  const { api, store } = loadTextBridge();

  const badEmail = api.createAccount('invalid', 'alex_1');
  assert.equal(badEmail.ok, false);
  assert.equal(api.createAccount('a@b.com', 'ab').ok, false);

  const created = api.createAccount('Alex@Example.com', 'Alex_1');
  assert.equal(created.ok, true);
  assert.match(created.account.room, /^[a-z0-9]{16}$/);

  const accountsObj = JSON.parse(store.get('tb_accounts')!);
  assert.ok(accountsObj.alex_1);
  assert.equal(accountsObj.alex_1.email, 'alex@example.com');

  const sessionObj = JSON.parse(store.get('tb_session')!);
  assert.equal(sessionObj.username, 'Alex_1');

  assert.equal(api.createAccount('other@example.com', 'ALEX_1').ok, false);
  assert.equal(api.createAccount('alex@example.com', 'bob_2').ok, false);

  const mismatch = api.signInAccount('wrong@example.com', 'alex_1');
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'No account matches that username and email.');

  api.clearSession();
  assert.equal(api.restoreSavedAccount().account, null);

  const signedIn = api.signInAccount('alex@example.com', 'ALEX_1');
  assert.equal(signedIn.ok, true);
  assert.equal(signedIn.account.room, created.account.room);
  assert.equal(api.restoreSavedAccount().account.username, 'Alex_1');
});

test('parseFirebaseMessagesPayload and parseFirebasePresenceEvent handle put, patch, null data, and push-ID dedupe', () => {
  const { api } = loadTextBridge();
  const seen = new Set<string>();

  assert.deepEqual(
    JSON.parse(JSON.stringify(api.parseFirebaseMessagesPayload('put', JSON.stringify({ path: '/', data: null }), seen))),
    []
  );

  const initialPut = JSON.stringify({
    path: '/',
    data: {
      '-O1': { type: 'text', text: 'first', id: 'c1', sentAt: 1000 },
      '-O2': { type: 'text', text: 'second', id: 'c2', sentAt: 2000 },
      '-O3': null,
    },
  });
  const firstBatch = api.parseFirebaseMessagesPayload('put', initialPut, seen);
  assert.equal(firstBatch.length, 2);
  assert.equal(firstBatch[0].id, '-O1');
  assert.equal(firstBatch[1].id, '-O2');
  assert.equal(seen.has('-O1'), true);
  assert.equal(seen.has('-O2'), true);

  // Duplicate put for /-O2 should be skipped
  const dupSingle = api.parseFirebaseMessagesPayload(
    'put',
    JSON.stringify({ path: '/-O2', data: { type: 'text', text: 'second', id: 'c2', sentAt: 2000 } }),
    seen
  );
  assert.equal(dupSingle.length, 0);

  // New patch at /-O4 should be accepted
  const patchSingle = api.parseFirebaseMessagesPayload(
    'patch',
    JSON.stringify({ path: '/-O4', data: { type: 'text', text: 'third', id: 'c3', sentAt: 3000 } }),
    seen
  );
  assert.equal(patchSingle.length, 1);
  assert.equal(patchSingle[0].id, '-O4');
  assert.equal(patchSingle[0].text, 'third');

  // Presence put & patch parsing
  assert.equal(api.parseFirebasePresenceEvent(JSON.stringify({ path: '/', data: null })), null);
  assert.equal(api.parseFirebasePresenceEvent(JSON.stringify({ path: '/', data: { sentAt: 4500 } })), 4500);
  assert.equal(api.parseFirebasePresenceEvent(JSON.stringify({ path: '/sentAt', data: 6700 })), 6700);
});

test('postFirebaseMessage, putFirebasePresence, and fetchPcRefresh use Firebase REST endpoints and JSON headers', async () => {
  const calls: Array<{ url: string; method: string; contentType: string; body: string | undefined }> = [];
  const { api } = loadTextBridge(
    {
      fetch: async (url: string, opts: any) => {
        calls.push({
          url,
          method: opts.method,
          contentType: opts.headers && opts.headers['Content-Type'],
          body: opts.body,
        });
        if (url.includes('/messages.json?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              '-O10': { type: 'text', text: 'from refresh', id: 'c10', sentAt: 9000 },
            }),
          };
        }
        if (url.endsWith('/presence.json') && opts.method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ sentAt: 9500 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ name: '-O99' }),
        };
      },
    },
    'https://tb-test-default-rtdb.firebaseio.com/'
  );

  const postRes = await api.postFirebaseMessage('abcd1234efgh5678', { id: 'msg1', text: 'hello firebase', sentAt: 1234 });
  assert.equal(postRes.ok, true);
  assert.equal(postRes.pushId, '-O99');
  assert.equal(calls[0].url, 'https://tb-test-default-rtdb.firebaseio.com/rooms/abcd1234efgh5678/messages.json');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body!), {
    type: 'text',
    text: 'hello firebase',
    id: 'msg1',
    sentAt: 1234,
  });

  const presRes = await api.putFirebasePresence('abcd1234efgh5678', 5678);
  assert.equal(presRes.ok, true);
  assert.equal(calls[1].url, 'https://tb-test-default-rtdb.firebaseio.com/rooms/abcd1234efgh5678/presence.json');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls[1].body!), { sentAt: 5678 });

  const seen = new Set<string>();
  const refreshRes = await api.fetchPcRefresh('abcd1234efgh5678', seen);
  assert.equal(refreshRes.items.length, 1);
  assert.equal(refreshRes.items[0].id, '-O10');
  assert.equal(refreshRes.latestPresenceAt, 9500);
  assert.equal(refreshRes.latestActivityAt, 9500);
});

test('formatSendFailureText and CONFIG match specification', () => {
  const { api } = loadTextBridge();
  assert.equal(api.CONFIG.SEND_TIMEOUT_MS, 20000);
  assert.deepEqual(JSON.parse(JSON.stringify(api.CONFIG.RETRY_DELAYS_MS)), [2000, 4000, 8000, 16000, 32000]);
  assert.equal(api.CONFIG.PRESENCE_INTERVAL_MS, 30000);
  assert.equal(api.CONFIG.PHONE_ONLINE_WINDOW_MS, 90000);
  assert.equal(api.CONFIG.PHONE_PILL_REFRESH_MS, 15000);

  assert.equal(
    api.formatSendFailureText(new TypeError('Failed to fetch')),
    'Send failed: TypeError - Failed to fetch. Your text is saved and will retry.'
  );
});

test('outbox, history (last 100), and received (last 200) localStorage helpers cap and persist', () => {
  const { api } = loadTextBridge();
  const manyHistory = Array.from({ length: 120 }, (_, i) => ({ id: 'h' + i, text: 't' + i, sentAt: i, status: 'Sent', error: '' }));
  api.writeHistory(manyHistory);
  assert.equal(api.readHistory().length, 100);

  const manyReceived = Array.from({ length: 220 }, (_, i) => ({ id: 'r' + i, room: 'room1', text: 'm' + i, sentAt: i }));
  api.writeReceived('room1', manyReceived);
  assert.equal(api.readReceived('room1').length, 200);

  api.writeOutbox([{ id: 'o1', room: 'room1', text: 'queued', sentAt: 1, attempts: 0, status: 'Pending' }]);
  assert.equal(api.readOutbox().length, 1);
});

test('QR encoder generates valid V1-V10 matrices', () => {
  const { api } = loadTextBridge();
  const url = 'https://example.com/index.html?room=abcd1234efgh5678&phone=1';
  const qr = api.QR.encodeMatrix(url);
  assert.ok(qr.version >= 1 && qr.version <= 10);
  assert.equal(qr.matrix[qr.size - 8][8], 1);
});
