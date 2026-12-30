// Two adapters with their real firmware, wired together: one loads keys, the other acts as
// the radio. Each side runs the browser version's code or the original's.
// Two Unos, or two of the original KFD100 with KFD_ADAPTER=kfd100.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { SimKfd100 } from './sim/kfd100.mjs';
import { SimShield } from './sim/shield.mjs';
import { Adapter } from '../src/core/adapter.js';
import { KFD100, KFD_AVR } from '../src/core/framing.js';
import { Rekey } from '../src/core/rekey.js';
import { runEmulator } from '../src/core/emulator.js';
import { toHex } from '../src/core/bytes.js';

const isKfd100 = process.env.KFD_ADAPTER === 'kfd100'; // the original code reads this too

/** Each KFD100 keeps its own time, so what one puts on its line is put on the other's as it finishes. */
function wiredKfd100s() {
  const ends = [{ reset() {} }, { reset() {} }];
  ends.forEach((end, i) => { end.receive = (b) => ends[1 - i].send([b]); });
  const pair = ends.map((end) => new SimKfd100(end, { speed: 4 }).start());
  return { pair, stop: () => pair.forEach((adapter) => adapter.stop()) };
}

function wiredPair() {
  if (isKfd100) return wiredKfd100s();
  const pair = [new SimShield(null), new SimShield(null)];
  pair.forEach((shield, i) => {
    const other = pair[1 - i];
    // The other Uno's output pin, PD5, pulls this line low too.
    shield.modem = { get busy() { return other.portD.pinState(5) === 1; }, lineChanged() {} };
    shield.portD.addListener(() => other.updateLine());
  });
  let running = true;
  const loop = () => {
    if (!running) return;
    for (let i = 0; i < 400; i++) { pair[0].run(200); pair[1].run(200); }
    setImmediate(loop);
  };
  loop();
  return { pair, stop: () => { running = false; } };
}

const started = async (shield) => {
  while (!isKfd100 && !shield.usart.rxEnable) await new Promise((r) => { setTimeout(r, 20); });
};

async function serve(shield, sent) {
  let socket = null;
  shield.onByte = (b) => { if (socket) socket.write(Uint8Array.of(b)); };
  const server = net.createServer((s) => { socket = s; s.setNoDelay(true); s.on('error', () => {}); s.on('data', (d) => { sent.push(...d); shield.write(d); }); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { port: String(server.address().port), close: () => { server.close(); if (socket) socket.destroy(); } };
}
const original = (...args) => spawn('mono', [new URL('original/original.exe', import.meta.url).pathname, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
const linkTo = (shield, sent) => {
  const link = { write: async (b) => { sent.push(...b); shield.write(b); } };
  shield.onByte = (b) => link.onData([b]);
  return new Adapter(link, isKfd100 ? KFD100 : KFD_AVR);
};

const keys = [
  { useActiveKeyset: true, keysetId: 2, sln: 1, isKek: false, keyId: 258, algorithmId: 0x84, key: new Uint8Array(randomBytes(32)) },
  { useActiveKeyset: false, keysetId: 3, sln: 2, isKek: false, keyId: 772, algorithmId: 0xaa, key: new Uint8Array(randomBytes(5)) },
];
const text = (k) => [+k.useActiveKeyset, k.keysetId, k.sln, +k.isKek, k.keyId, k.algorithmId, toHex(k.key)].join(',');
const expected = keys.map((k) => `${k.useActiveKeyset ? 1 : k.keysetId}/${k.sln}/${k.keyId}/${k.algorithmId}/${toHex(k.key)}`);

async function run(loader, emulator) {
  const { pair, stop } = wiredPair();
  await Promise.all(pair.map(started));
  const sent = [];
  const got = [];
  const cleanup = [stop];
  let finish;
  if (emulator === 'ours') {
    const abort = new AbortController();
    const done = runEmulator(linkTo(pair[1], sent), { signal: abort.signal, onKey: (k) => got.push(`${k.keysetId}/${k.sln}/${k.keyId}/${k.algorithmId}/${toHex(k.key)}`) });
    finish = async () => { abort.abort(); await done; };
    await new Promise((r) => { setTimeout(r, 1500); });
  } else {
    const server = await serve(pair[1], sent);
    const child = original('emulate', server.port);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    await lines.next();
    finish = async () => {
      child.stdin.end('stop\n');
      const { value } = await lines.next();
      for (const m of value.matchAll(/Keyset ID: (\d+).*?SLN\/CKR: (\d+).*?Key ID: (\d+).*?Algorithm: (\d+).*?Key: ([0-9A-F]+)/g)) got.push(m.slice(1).join('/'));
    };
    cleanup.push(() => { child.kill(); server.close(); });
  }
  if (loader === 'ours') {
    const rekey = new Rekey(linkTo(pair[0], []));
    await rekey.loadKeys(keys);
    assert.equal((await rekey.listRsis()).length, 1);
    await assert.rejects(rekey.listKeys(), /Invalid message ID/);
  } else {
    const server = await serve(pair[0], []);
    const child = original('session', server.port);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.end(`load ${keys.map(text).join(' ')}\n`);
    assert.equal((await lines.next()).value, '= ok');
    cleanup.push(() => { child.kill(); server.close(); });
  }
  await finish();
  cleanup.forEach((f) => f());
  assert.deepEqual(got, expected);
  console.log(`${loader} loading, ${emulator} acting as the radio: ${got.length} keys arrived`);
  // Ours starts with zeros that make sure a KFD100 waits for the start of a packet.
  return toHex(sent).replace(/^(00)+/, '');
}

const [a, b] = await Promise.all([run('ours', 'ours'), run('ours', 'original')]);
assert.equal(a, b);
console.log('Both emulators sent the same bytes');
await run('original', 'ours');
process.exit(0);
