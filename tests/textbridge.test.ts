import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadTextBridge(extraGlobals: Record<string, any> = {}) {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected inline <script> in index.html');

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

  vm.runInNewContext(match[1], sandbox, { filename: 'index.html#script' });
  if (!exported) throw new Error('Failed to export Text Bridge API');
  return { api: exported, store };
}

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

test('parseNdjsonResponse parses text and presence lines, counts checked messages, and dedupes by id', () => {
  const { api } = loadTextBridge();
  const seen = new Set<string>();
  const ndjson = [
    JSON.stringify({ id: '1', event: 'open', topic: 'textbridge-abc' }),
    JSON.stringify({ id: '2', event: 'message', message: JSON.stringify({ type: 'text', id: 'msg-a', text: 'hello', sentAt: 1000 }) }),
    JSON.stringify({ id: '2b', event: 'message', message: JSON.stringify({ type: 'text', id: 'msg-a', text: 'hello', sentAt: 1000 }) }),
    JSON.stringify({ id: '3', event: 'message', message: JSON.stringify({ type: 'other', text: 'skip' }) }),
    JSON.stringify({ id: '4', event: 'message', message: JSON.stringify({ type: 'text', id: 'msg-b', text: 'world', sentAt: 2000 }) }),
    JSON.stringify({ id: '5', event: 'message', message: JSON.stringify({ type: 'presence', id: 'pres-1', sentAt: 5000 }) }),
    '{broken-json',
  ].join('\n');

  const result = api.parseNdjsonResponse(ndjson, seen);
  assert.equal(result.checkedCount, 5);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].id, 'msg-a');
  assert.equal(result.items[0].text, 'hello');
  assert.equal(result.items[1].id, 'msg-b');
  assert.equal(result.items[1].text, 'world');
  assert.equal(result.latestPresenceAt, 5000);
  assert.equal(result.latestActivityAt, 5000);
  assert.equal(seen.has('msg-a'), true);
  assert.equal(seen.has('pres-1'), true);
});

test('postRelayPayload enforces 3800-byte cap and uses CORS POST without no-cors fallback', async () => {
  const calls: Array<{ mode: string; contentType: string; body: string }> = [];
  const { api } = loadTextBridge({
    fetch: async (_url: string, opts: any) => {
      calls.push({
        mode: opts.mode,
        contentType: opts.headers && opts.headers['Content-Type'],
        body: opts.body,
      });
      return { ok: true, status: 200 };
    },
  });

  await assert.rejects(
    () => api.postRelayPayload('abcd1234efgh5678', { type: 'text', id: 'id1', text: 'x'.repeat(3800), sentAt: 1000 }),
    /Text is too long\. Please shorten it\./
  );

  const res = await api.postRelayPayload('abcd1234efgh5678', { type: 'text', id: 'id2', text: 'hello', sentAt: 1234 });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'cors');
  assert.equal(calls[0].contentType, 'text/plain');
  assert.equal(JSON.parse(calls[0].body).id, 'id2');

  const { api: apiFail } = loadTextBridge({
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  await assert.rejects(
    () => apiFail.postRelayPayload('abcd1234efgh5678', { type: 'text', id: 'id3', text: 'hi', sentAt: 1234 }),
    (err: any) => err && err.name === 'TypeError' && err.message === 'Failed to fetch'
  );
});

test('formatSendErrorMessage and CONFIG timeouts/backoffs match specification', () => {
  const { api } = loadTextBridge();
  assert.equal(api.CONFIG.SEND_TIMEOUT_MS, 20000);
  assert.deepEqual(JSON.parse(JSON.stringify(api.CONFIG.RETRY_DELAYS_MS)), [2000, 4000, 8000, 16000, 32000]);
  assert.equal(api.CONFIG.PRESENCE_INTERVAL_MS, 30000);
  assert.equal(api.CONFIG.PHONE_ONLINE_WINDOW_MS, 90000);

  const abortErr = new Error('signal is aborted without reason');
  abortErr.name = 'AbortError';
  assert.equal(
    api.formatSendErrorMessage(abortErr),
    'Timed out waiting for the network. Your text is saved and will retry.'
  );
  assert.equal(api.formatSendErrorMessage(new TypeError('Failed to fetch')), 'TypeError - Failed to fetch');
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
