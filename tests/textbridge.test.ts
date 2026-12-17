import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadTextBridge() {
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
    encodeURIComponent,
    decodeURIComponent,
    escape,
    unescape,
    crypto: globalThis.crypto,
    localStorage: mockLocalStorage,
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
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(match[1], sandbox, { filename: 'index.html#script' });
  if (!exported) throw new Error('Failed to export Text Bridge API');
  return { api: exported, store, mockLocalStorage };
}

test('parseModeFromSearch selects PC or phone mode from URLSearchParams', () => {
  const { api } = loadTextBridge();
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(clone(api.parseModeFromSearch('')), { mode: 'pc', room: '' });
  assert.deepEqual(clone(api.parseModeFromSearch('?room=abc123&phone=1')), {
    mode: 'phone',
    room: 'abc123',
  });
  assert.deepEqual(clone(api.parseModeFromSearch('?room=abc123')), {
    mode: 'pc',
    room: 'abc123',
  });
});

test('generateRoomId creates >= 16 lowercase a-z0-9 characters', () => {
  const { api } = loadTextBridge();
  const r1 = api.generateRoomId();
  const r2 = api.generateRoomId();
  assert.ok(r1.length >= 16);
  assert.notEqual(r1, r2);
  assert.match(r1, /^[a-z0-9]{16,}$/);
});

test('accounts use textbridge_accounts_v3 and textbridge_session_v3, reuse room on sign-in, and enforce validation', () => {
  const { api, store } = loadTextBridge();

  assert.equal(api.createAccount('bad-email', 'alice_1').ok, false);
  assert.equal(api.createAccount('alice@example.com', 'ab').ok, false);
  assert.equal(api.createAccount('alice@example.com', 'alice-1').ok, false);

  const created = api.createAccount('Alice@Example.com', 'Alice_1');
  assert.equal(created.ok, true);
  assert.equal(created.account.username, 'Alice_1');
  assert.equal(created.account.email, 'alice@example.com');
  assert.match(created.account.room, /^[a-z0-9]{16,}$/);

  const storedAccounts = JSON.parse(store.get('textbridge_accounts_v3')!);
  assert.ok(storedAccounts.alice_1);
  assert.equal(storedAccounts.alice_1.room, created.account.room);

  const storedSession = JSON.parse(store.get('textbridge_session_v3')!);
  assert.equal(storedSession.username, 'Alice_1');

  // Duplicate username & duplicate email
  const dupUser = api.createAccount('other@example.com', 'ALICE_1');
  assert.equal(dupUser.ok, false);
  const dupEmail = api.createAccount('ALICE@example.com', 'bob_2');
  assert.equal(dupEmail.ok, false);

  // Sign in mismatch
  const badSignIn = api.signInAccount('wrong@example.com', 'alice_1');
  assert.equal(badSignIn.ok, false);
  assert.equal(badSignIn.error, 'No account matches that username and email.');

  // Sign in success reuses existing room ID
  api.clearSession();
  assert.equal(api.restoreSavedAccount(), null);

  const goodSignIn = api.signInAccount('alice@example.com', 'ALICE_1');
  assert.equal(goodSignIn.ok, true);
  assert.equal(goodSignIn.account.room, created.account.room);

  const restored = api.restoreSavedAccount();
  assert.ok(restored);
  assert.equal(restored.username, 'Alice_1');
  assert.equal(restored.room, created.account.room);
});

test('sendTextToRelay enforces 3800-byte body limit', async () => {
  const { api } = loadTextBridge();
  const tooLong = 'a'.repeat(3800);
  await assert.rejects(
    () => api.sendTextToRelay('room123456789012', tooLong),
    /Text is too long\. Please shorten it\./
  );
});

test('QR encoder generates valid V1-V10 matrices with finder, timing, dark module, and format info', () => {
  const { api } = loadTextBridge();
  const url = 'https://example.com/index.html?room=abcdefghijklmnop1234&phone=1';
  const qr = api.QR.encodeMatrix(url);
  assert.ok(qr.version >= 1 && qr.version <= 10);
  assert.equal(qr.size, 17 + 4 * qr.version);

  // Dark module at (size - 8, 8)
  assert.equal(qr.matrix[qr.size - 8][8], 1);
  // Top-left finder corners
  assert.equal(qr.matrix[0][0], 1);
  assert.equal(qr.matrix[6][6], 1);
  assert.equal(qr.matrix[1][1], 0);
  // Format MSB check
  const fmt = api.QR.formatBits(qr.mask);
  assert.equal(qr.matrix[8][0], (fmt >> 14) & 1);
  assert.equal(qr.matrix[qr.size - 1][8], (fmt >> 14) & 1);
});
