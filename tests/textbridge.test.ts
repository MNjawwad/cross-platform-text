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

test('parseNdjsonResponse parses NDJSON lines, counts checked messages, and dedupes by id', () => {
  const { api } = loadTextBridge();
  const seen = new Set<string>();
  const ndjson = [
    JSON.stringify({ id: '1', event: 'open', topic: 'textbridge-abc' }),
    JSON.stringify({ id: '2', event: 'message', message: JSON.stringify({ type: 'text', text: 'hello', sentAt: 100 }) }),
    JSON.stringify({ id: '2', event: 'message', message: JSON.stringify({ type: 'text', text: 'hello', sentAt: 100 }) }),
    JSON.stringify({ id: '3', event: 'message', message: JSON.stringify({ type: 'other', text: 'skip' }) }),
    JSON.stringify({ id: '4', event: 'message', message: JSON.stringify({ type: 'text', text: 'world', sentAt: 200 }) }),
    '{broken-json',
  ].join('\n');

  const result = api.parseNdjsonResponse(ndjson, seen);
  assert.equal(result.checkedCount, 4);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].text, 'hello');
  assert.equal(result.items[1].text, 'world');
  assert.equal(seen.has('2'), true);
  assert.equal(seen.has('4'), true);
});

test('sendTextWithRetry checks 3800-byte cap, retries CORS with 1s/2s delays, and uses no-cors fallback', async () => {
  const seenCalls: Array<{ mode: string; hasHeaders: boolean }> = [];
  const delays: number[] = [];
  let attempt = 0;

  const mockFetchCorsRecover = async (_url: string, opts: any) => {
    seenCalls.push({ mode: opts.mode, hasHeaders: Boolean(opts.headers && opts.headers['Content-Type'] === 'text/plain') });
    attempt++;
    if (attempt < 3) {
      throw new TypeError('Failed to fetch');
    }
    return { ok: true, status: 200 };
  };

  const fastSetTimeout = ((fn: () => void, ms: number) => {
    if (ms === 1000 || ms === 2000) delays.push(ms);
    fn();
    return 1;
  }) as any;

  const { api } = loadTextBridge({
    fetch: mockFetchCorsRecover,
    setTimeout: fastSetTimeout,
    clearTimeout: () => {},
  });

  await assert.rejects(
    () => api.sendTextWithRetry('abcd1234efgh5678', 'x'.repeat(3800)),
    /Text is too long\. Please shorten it\./
  );

  const corsRes = await api.sendTextWithRetry('abcd1234efgh5678', 'hello bridge');
  assert.equal(corsRes.fallback, false);
  assert.equal(corsRes.mode, 'cors');
  assert.equal(seenCalls.length, 3);
  assert.equal(seenCalls.every((c) => c.mode === 'cors' && c.hasHeaders), true);
  assert.deepEqual(delays, [1000, 2000]);

  // Now test fallback to no-cors when all 3 CORS attempts throw
  const fallbackCalls: Array<{ mode: string; headers: any }> = [];
  const { api: apiFallback } = loadTextBridge({
    fetch: async (_url: string, opts: any) => {
      fallbackCalls.push({ mode: opts.mode, headers: opts.headers });
      if (opts.mode === 'cors') {
        throw new TypeError('Failed to fetch');
      }
      return { type: 'opaque', status: 0, ok: false };
    },
    setTimeout: fastSetTimeout,
    clearTimeout: () => {},
  });

  const fbRes = await apiFallback.sendTextWithRetry('abcd1234efgh5678', 'fallback test');
  assert.equal(fbRes.fallback, true);
  assert.equal(fbRes.mode, 'no-cors');
  assert.equal(fallbackCalls.length, 4);
  assert.equal(fallbackCalls[3].mode, 'no-cors');
  assert.equal(fallbackCalls[3].headers, undefined);

  // Now test both CORS and no-cors throwing preserves real error name and message
  const { api: apiTotalFail } = loadTextBridge({
    fetch: async () => {
      throw new TypeError('NetworkError when attempting to fetch resource.');
    },
    setTimeout: fastSetTimeout,
    clearTimeout: () => {},
  });

  await assert.rejects(
    () => apiTotalFail.sendTextWithRetry('abcd1234efgh5678', 'fail test'),
    (err: any) => err && err.name === 'TypeError' && err.message.includes('NetworkError')
  );
});

test('formatRealError outputs real error name and message', () => {
  const { api } = loadTextBridge();
  assert.equal(api.formatRealError(new TypeError('Failed to fetch')), 'TypeError - Failed to fetch');
  const abortErr = new Error('The operation was aborted.');
  abortErr.name = 'AbortError';
  assert.equal(api.formatRealError(abortErr), 'AbortError - The operation was aborted.');
});

test('QR encoder generates valid V1-V10 matrices', () => {
  const { api } = loadTextBridge();
  const url = 'https://example.com/index.html?room=abcd1234efgh5678&phone=1';
  const qr = api.QR.encodeMatrix(url);
  assert.ok(qr.version >= 1 && qr.version <= 10);
  assert.equal(qr.matrix[qr.size - 8][8], 1);
});
