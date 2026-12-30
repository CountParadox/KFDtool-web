// Runs the same jobs with the original KFDtool code and with the browser version's code,
// each against the real firmware and a simulated radio, and compares every byte sent to
// the adapter and every result. Needs mono and test/original/original.exe.
// KFD_ADAPTER=kfd100 does it all with the original KFD100 in place of a KFDshield.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { SimKfd100 } from './sim/kfd100.mjs';
import { SimShield } from './sim/shield.mjs';
import { SimRadio } from './sim/radio.mjs';
import { Rekey } from '../src/core/rekey.js';
import { findAdapter } from '../src/core/webserial.js';
import { fromHex, toHex } from '../src/core/bytes.js';

const isKfd100 = process.env.KFD_ADAPTER === 'kfd100'; // the original code reads this too
// The original's packet queue isn't thread safe, and it loses bytes when a KFD100 runs much faster than real.
const simulate = (radio) => (isKfd100 ? new SimKfd100(radio, { speed: 4 }) : new SimShield(radio, process.env.KFD_HEX ? { hexFile: process.env.KFD_HEX } : {})).start();

const LENGTH = { 0x84: 32, 0x81: 8, 0x9f: 8, 0xaa: 5 };
const key = (sln, algorithmId, extra = {}) => ({
  useActiveKeyset: true, keysetId: 2, sln, isKek: false, keyId: randomBytes(2).readUInt16BE(),
  algorithmId, key: new Uint8Array(randomBytes(LENGTH[algorithmId])), ...extra,
});
const text = (k) => [+k.useActiveKeyset, k.keysetId, k.sln, +k.isKek, k.keyId, k.algorithmId, toHex(k.key)].join(',');
const eraseText = (k) => [+k.useActiveKeyset, k.keysetId, k.sln, +k.isKek, 0, 0, ''].join(',');

const aes = key(1, 0x84);
const many = [
  ...Array.from({ length: 17 }, (_, i) => key(10 + i, 0x84)),
  ...Array.from({ length: 4 }, (_, i) => key(40 + i, 0x81, { useActiveKeyset: false, keysetId: 1 + (i % 2) })),
  key(50, 0xaa), key(51, 0x9f), key(61440, 0x84, { isKek: true }),
];
// Every byte of these needs escaping on the serial line: the longest messages there can be.
const awkward = Array.from({ length: 13 }, (_, i) =>
  key(0x6161 + i * 2, 0x84, { keyId: 0x6370, key: new Uint8Array(32).fill([0x61, 0x63, 0x70][i % 3]) }));
const kek = key(61441, 0x84, { isKek: true });
const underKek = [key(5, 0x84), key(6, 0x84), key(7, 0x81)];

/** [name, command for the original, the same thing here, radio options, does it fail?] */
const JOBS = [
  ['detect', 'detect', (r) => r.detect().then(() => 'ok')],
  ['load one AES key', `load ${text(aes)}`, (r) => r.loadKeys([aes]).then(() => 'ok')],
  ['load one KEK', `load ${text(kek)}`, (r) => r.loadKeys([kek]).then(() => 'ok')],
  ['load with active keyset 3', `load ${text(aes)}`, (r) => r.loadKeys([aes]).then(() => 'ok'), { keysetIds: [3, 1] }],
  ['load 24 mixed keys', `load ${many.map(text).join(' ')}`, (r) => r.loadKeys(many).then(() => 'ok')],
  ['load keys that need escaping', `load ${awkward.map(text).join(' ')}`, (r) => r.loadKeys(awkward).then(() => 'ok')],
  ['load to a key loader', `load ${many.map(text).join(' ')}`, (r) => r.loadKeys(many).then(() => 'ok'), { kvl: true }],
  ['load under a KEK', `loadkek ${[kek, ...underKek].map(text).join(' ')}`, (r) => r.loadKeys(underKek, kek).then(() => 'ok')],
  ['list keys', 'keys', (r) => r.listKeys().then((ks) => ks.map((k) => `${k.keysetId},${k.sln},${k.algorithmId},${k.keyId}`).join(';')), { filled: 100, pageSize: 40 }],
  ['erase a key', `erase ${eraseText(key(3, 0x84))}`, (r) => r.eraseKeys([key(3, 0x84)]).then(() => 'ok'), { filled: 5 }],
  ['erase a KEK in keyset 2', `erase ${eraseText({ ...kek, useActiveKeyset: false, sln: 2 })}`, (r) => r.eraseKeys([{ ...kek, useActiveKeyset: false, sln: 2 }]).then(() => 'ok'), { filled: 5, keyset: 2 }],
  ['erase all keys', 'eraseall', (r) => r.eraseAllKeys().then(() => 'ok'), { filled: 5 }],
  ['list RSIs', 'rsis', (r) => r.listRsis().then((l) => l.map((i) => `${i.rsi},${i.messageNumber}`).join(';'))],
  ['change an RSI', 'rsi 1234567 7654321 77', (r) => r.changeRsi(1234567, 7654321, 77).then(() => '0')],
  ['read KMF RSI', 'kmf', (r) => r.readKmfRsi().then(String)],
  ['read message number period', 'mnp', (r) => r.readMnp().then(String)],
  ['set KMF', 'config 424242 1234', (r) => r.loadKmfConfig(424242, 1234).then((c) => `${c.rsi},${c.messageNumber},0`)],
  ['list keysets', 'keysets', (r) => r.listKeysets().then((l) => l.map((k) => `${k.keysetId},${k.type},${k.name}`).join(';'))],
  ['change keyset', 'changeover 1 2', (r) => r.activateKeyset(1, 2).then((c) => `${c.superseded},${c.activated}`)],
  ['adapter self test', 'selftest', (r) => r.adapter.prepare().then(() => r.adapter.selfTest())],
  ['radio refuses the key', `load ${text(aes)}`, (r) => r.loadKeys([aes]), { refuseSln: 1 }, true],
  ['radio refuses the message', `load ${text(aes)}`, (r) => r.loadKeys([aes]), { refuse: 0x13 }, true],
  ['erase a key that is not there', `erase ${eraseText(key(3, 0x84))}`, (r) => r.eraseKeys([key(3, 0x84)]), {}, true],
  ['no radio', 'detect', (r) => r.detect(), { silent: true }, true],
];

function radioFor(options = {}) {
  const radio = new SimRadio(options);
  for (let i = 1; i <= (options.filled || 0); i++) {
    radio.keys.set(`${options.keyset || 1}/${i}`, { alg: 0x84, kid: i * 3, key: new Array(32).fill(i), kek: false });
  }
  return radio;
}
const stateOf = (r) => JSON.stringify([Array.from(r.keys), r.wrapped, r.rsis, r.kmf, r.mnp, r.activeKeyset, r.sessions, r.messages]);

async function withOriginal(command, radio) {
  const shield = simulate(radio);
  const sent = [];
  let socket = null;
  shield.onByte = (b) => { if (socket) socket.write(Uint8Array.of(b)); };
  while (!isKfd100 && !shield.usart.rxEnable) await new Promise((r) => { setTimeout(r, 20); }); // the firmware is starting
  const server = net.createServer((s) => { socket = s; s.setNoDelay(true); s.on('data', (d) => { sent.push(...d); shield.write(d); }); s.on('error', () => {}); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const child = spawn('mono', [new URL('original/original.exe', import.meta.url).pathname, 'session', String(server.address().port)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.end(`${command}\n`);
  const { value } = await lines.next();
  child.kill(); server.close(); if (socket) socket.destroy(); shield.stop();
  return { sent: toHex(sent), result: value };
}

async function withOurs(run, radio) {
  const shield = simulate(radio);
  const sent = [];
  const link = { write: async (b) => { sent.push(...b); shield.write(b); } };
  shield.onByte = (b) => link.onData([b]);
  const adapter = await findAdapter(link, { isKfd100 });
  sent.length = 0;
  let result;
  try { result = `= ${await run(new Rekey(adapter))}`; } catch (error) { result = `! ${error.message}`; }
  shield.stop();
  return { sent: toHex(sent), result };
}

// KFD_HEX runs another build of the firmware, such as one that reports an older protocol.
const only = process.argv[2] ? process.argv[2].split('/').map(Number) : [0, 1]; // e.g. 0/3 runs a third of the jobs
let failed = 0;
for (const [i, [name, command, run, options, fails]] of JOBS.entries()) {
  if (i % only[1] !== only[0]) continue;
  const radios = [radioFor(options), radioFor(options)];
  const [theirs, ours] = await Promise.all([withOriginal(command, radios[0]), withOurs(run, radios[1])]);
  try {
    assert.equal(ours.sent, theirs.sent, 'bytes sent to the adapter');
    assert.equal(stateOf(radios[1]), stateOf(radios[0]), 'what the radio received');
    if (fails) { assert.match(theirs.result, /^!/); assert.match(ours.result, /^!/); } else assert.equal(ours.result, theirs.result);
    console.log(`same  ${name}: ${ours.sent.length / 2} bytes, ${radios[1].messages.length} messages${fails ? `\n        original: ${theirs.result.slice(2)}\n        here:     ${ours.result.slice(2)}` : ''}`);
  } catch (error) { failed++; console.log(`DIFF  ${name}: ${error.message.slice(0, 600)}\n  theirs ${theirs.result}\n  ours ${ours.result}`); }
}
process.exit(failed ? 1 : 0);
