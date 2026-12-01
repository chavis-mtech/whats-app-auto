import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WhatsAppProvider } from '../src/provider.mjs';

test('uses the current WhatsApp Web version and preserves disconnect code', async () => {
  let options;
  const socket = { ev: new EventEmitter(), end() {} };
  const store = { state: { settings: { mode: 'live', expectedPhone: '66812345678' } }, async save() {} };
  const provider = new WhatsAppProvider(store, '.', { loadBaileys: async () => ({
    default: value => { options = value; return socket; },
    useMultiFileAuthState: async () => ({ state: { creds: {} }, saveCreds: async () => {} }),
    fetchLatestWaWebVersion: async () => ({ isLatest: true, version: [2, 3000, 12345] }),
    DisconnectReason: { loggedOut: 401 },
  }) });
  await provider.connect();
  assert.deepEqual(options.version, [2, 3000, 12345]);
  provider.retries = 6;
  socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 405 } } } });
  assert.match(provider.info().lastError, /code 405/);
  provider.disconnect();
});

test('falls back to the bundled version if version lookup fails', async () => {
  let options;
  const store = { state: { settings: { mode: 'live', expectedPhone: '66812345678' } }, async save() {} };
  const provider = new WhatsAppProvider(store, '.', { loadBaileys: async () => ({
    default: value => { options = value; return { ev: new EventEmitter(), end() {} }; },
    useMultiFileAuthState: async () => ({ state: { creds: {} }, saveCreds: async () => {} }),
    fetchLatestWaWebVersion: async () => { throw new Error('unavailable'); },
    DisconnectReason: { loggedOut: 401 },
  }) });
  await provider.connect();
  assert.equal(options.version, undefined);
  provider.disconnect();
});
