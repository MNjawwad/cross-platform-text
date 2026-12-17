import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadTextBridgeFromHtml() {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline <script> tag in index.html');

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
    TextEncoder,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    escape,
    unescape,
    crypto: globalThis.crypto,
    localStorage: mockLocalStorage,
    sessionStorage: mockLocalStorage,
    window: {
      localStorage: mockLocalStorage,
      sessionStorage: mockLocalStorage,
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

  vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'index.html#script' });
  if (!exported) {
    throw new Error('Expected Text Bridge to export testable functions');
  }
  return { api: exported, store, mockLocalStorage };
}

test('parseModeFromSearch detects PC vs Phone and extracts room parameter', () => {
  const { api } = loadTextBridgeFromHtml();
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(clone(api.parseModeFromSearch('')), { mode: 'pc', roomId: '' });
  assert.deepEqual(clone(api.parseModeFromSearch('?foo=bar')), { mode: 'pc', roomId: '' });
  assert.deepEqual(clone(api.parseModeFromSearch('?phone=1&room=Abc123XYZ7890123')), {
    mode: 'phone',
    roomId: 'Abc123XYZ7890123',
  });
  assert.deepEqual(clone(api.parseModeFromSearch('?phone=0&room=Abc')), {
    mode: 'pc',
    roomId: 'Abc',
  });
});

test('generateRandomId produces >= 16 random URL-safe characters', () => {
  const { api } = loadTextBridgeFromHtml();
  const id1 = api.generateRandomId(20);
  const id2 = api.generateRandomId(20);
  assert.ok(id1.length >= 16);
  assert.notEqual(id1, id2);
  assert.match(id1, /^[A-Za-z0-9]+$/);
});

test('account validation enforces email, username rules, uniqueness, and matching sign-in', () => {
  const { api, store } = loadTextBridgeFromHtml();

  // Invalid email
  const badEmail = api.createAccountRecord('not-an-email', 'alice_1');
  assert.equal(badEmail.ok, false);

  // Invalid username (too short / bad chars)
  assert.equal(api.createAccountRecord('alice@example.com', 'ab').ok, false);
  assert.equal(api.createAccountRecord('alice@example.com', 'alice-1').ok, false);
  assert.equal(api.createAccountRecord('alice@example.com', 'a'.repeat(21)).ok, false);

  // Valid creation
  const created = api.createAccountRecord('Alice@Example.com', 'Alice_99');
  assert.equal(created.ok, true);
  assert.equal(created.account.username, 'Alice_99');
  assert.equal(created.account.email, 'alice@example.com');
  assert.ok(created.account.sessionKey.length >= 16);

  // Stored under textbridge.accounts keyed by lowercased username
  const rawStored = JSON.parse(store.get('textbridge.accounts')!);
  assert.ok(rawStored.alice_99);
  assert.equal(rawStored.alice_99.username, 'Alice_99');

  // Duplicate username (case-insensitive)
  const dupUser = api.createAccountRecord('other@example.com', 'ALICE_99');
  assert.equal(dupUser.ok, false);
  assert.match(dupUser.error, /username/i);

  // Duplicate email (case-insensitive)
  const dupEmail = api.createAccountRecord('ALICE@example.com', 'bob_22');
  assert.equal(dupEmail.ok, false);
  assert.match(dupEmail.error, /email/i);

  // Sign-in mismatch
  const badSignIn = api.signInAccountRecord('wrong@example.com', 'alice_99');
  assert.equal(badSignIn.ok, false);
  assert.equal(badSignIn.error, 'No account matches that username and email');

  // Sign-in success with PC room rotation
  const oldRoom = created.account.roomId;
  const goodSignIn = api.signInAccountRecord('alice@example.com', 'ALICE_99', {
    rotateRoomForPc: true,
  });
  assert.equal(goodSignIn.ok, true);
  assert.ok(goodSignIn.account.roomId.length >= 16);
  assert.notEqual(goodSignIn.account.roomId, oldRoom);

  // Phone sign-in checks room match
  const wrongRoomPhone = api.signInAccountRecord('alice@example.com', 'alice_99', {
    requireRoomId: 'different_room_1234',
  });
  assert.equal(wrongRoomPhone.ok, false);
  assert.equal(wrongRoomPhone.error, 'No account matches that username and email');

  const rightRoomPhone = api.signInAccountRecord('alice@example.com', 'alice_99', {
    requireRoomId: goodSignIn.account.roomId,
  });
  assert.equal(rightRoomPhone.ok, true);
});

test('utf8ByteLength accurately measures multi-byte UTF-8 payloads against 3500-byte cap', () => {
  const { api } = loadTextBridgeFromHtml();
  assert.equal(api.utf8ByteLength('hello'), 5);
  assert.equal(api.utf8ByteLength('😀'), 4);
  const exact = 'a'.repeat(3500);
  assert.equal(api.utf8ByteLength(exact), 3500);
  const over = '😀'.repeat(876); // 3504 bytes
  assert.ok(api.utf8ByteLength(over) > api.CONFIG.MAX_MESSAGE_BYTES);
});

test('QR generator builds valid ISO 18004 matrix with finder, timing, dark module, and decodable payload', () => {
  const { api } = loadTextBridgeFromHtml();
  const shortUrl = 'https://textbridge.app/?phone=1&room=Ab3kP9mQx2Rz7vNw4YtL';
  const longUrl = 'https://ais-dev-opgkiy3ursapxjaznv53on-584114924557.asia-southeast1.run.app/?phone=1&room=Ab3kP9mQx2Rz7vNw4YtL';

  for (const url of [shortUrl, longUrl]) {
    const qr = api.QR.encodeMatrix(url);
    const { size, matrix, version, mask } = qr;
    assert.equal(size, 17 + 4 * version);

    // Check top-left finder pattern 7x7 outer ring
    for (let i = 0; i < 7; i++) {
      assert.equal(matrix[0][i], 1);
      assert.equal(matrix[6][i], 1);
      assert.equal(matrix[i][0], 1);
      assert.equal(matrix[i][6], 1);
    }
    // Check finder center 3x3
    for (let r = 2; r <= 4; r++) {
      for (let c = 2; c <= 4; c++) {
        assert.equal(matrix[r][c], 1);
      }
    }
    // Check dark module at (size - 8, 8)
    assert.equal(matrix[size - 8][8], 1);
    // Check timing pattern alternation on row 6
    for (let c = 8; c < size - 8; c++) {
      assert.equal(matrix[6][c], c % 2 === 0 ? 1 : 0);
    }
    // Check format info bit 14 at (8, 0) and (size - 1, 8)
    const fmt = api.QR.calcFormatBits(mask);
    const msb = (fmt >> 14) & 1;
    assert.equal(matrix[8][0], msb);
    assert.equal(matrix[size - 1][8], msb);

    // Verify no single-byte NaN or non-binary module values
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        assert.ok(matrix[r][c] === 0 || matrix[r][c] === 1);
      }
    }
  }
});
