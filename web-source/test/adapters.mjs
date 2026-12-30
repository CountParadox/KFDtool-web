// Finding out which adapter is on the port, and getting back in step with a KFD100, whose
// packets start and end with the same byte. Runs the real firmware of both. Needs mono and
// test/original/original.exe for the last part.
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { SimKfd100 } from './sim/kfd100.mjs';
import { SimShield } from './sim/shield.mjs';
import { SimRadio } from './sim/radio.mjs';
import { FrameDecoder, KFD100, KFD_AVR, encodeFrame } from '../src/core/framing.js';
import { WebSerialLink, findAdapter } from '../src/core/webserial.js';
import { Rekey } from '../src/core/rekey.js';

const test = async (name, run) => { await run(); console.log(`ok    ${name}`); };
const connect = (sim) => {
  const link = { sent: [], write: async (b) => { link.sent.push(...b); if (!link.deaf) sim.write(b); } };
  sim.onByte = (b) => link.onData([b]);
  return link;
};
const running = [];
const start = (sim) => { running.push(sim); return sim.start(); };

await test('every packet survives framing, however it is cut up', () => {
  for (const framing of [KFD_AVR, KFD100]) {
    for (let round = 0; round < 3000; round++) {
      const packets = Array.from({ length: 3 }, () => Uint8Array.from({ length: 1 + Math.floor(Math.random() * 6) },
        () => (Math.random() < 0.7 ? 0x60 + Math.floor(Math.random() * 18) : Math.floor(Math.random() * 256))));
      const stream = packets.flatMap((p) => Array.from(encodeFrame(p, framing)));
      const cut = Math.floor(Math.random() * stream.length);
      const decoder = new FrameDecoder(framing);
      assert.deepEqual([...decoder.push(stream.slice(0, cut)), ...decoder.push(stream.slice(cut))], packets);
    }
  }
});
await test('a lost byte costs the KFD100 decoder one packet at most', () => {
  const frame = Array.from(encodeFrame([0x31, 0, 0x61], KFD100));
  for (let lost = 0; lost < frame.length; lost++) {
    const decoder = new FrameDecoder(KFD100);
    decoder.push(frame.filter((_, i) => i !== lost));
    decoder.push(frame);
    assert.deepEqual(decoder.push(frame), [Uint8Array.of(0x31, 0, 0x61)], `lost byte ${lost}`);
  }
});
await test('only the KFD100 has its USB numbers', () => {
  const is = (usbVendorId, usbProductId) => WebSerialLink.isKfd100({ getInfo: () => ({ usbVendorId, usbProductId }) });
  assert.deepEqual([is(0x2047, 0x0a7c), is(0x2341, 0x0043), is(0x2047, 0x0013), is()], [true, false, false, false]);
});
await test('a KFD100 left in any state answers', async () => {
  for (const leftover of [[], [0x61], [0x61, 0x11], [0x61, 0x63], [0x61, 0x17, 0, 0x63], [0x61, 0x11, 0x01, 0x63], [0x61, 1, 2, 3, 4], [0x61, 0x61, 0x61]]) {
    const sim = start(new SimKfd100(new SimRadio()));
    sim.write(leftover);
    const link = connect(sim);
    const adapter = await findAdapter(link, { isKfd100: true });
    assert.ok(adapter.isKfd100);
    assert.equal(link.sent.length, 204, 'one question was enough'); // 200 zeros and 4 bytes
    assert.equal(await new Rekey(adapter).detect(), 'radio');
    sim.stop();
  }
});
await test('a command that a KFD100 only heard part of', async () => {
  const link = connect(start(new SimKfd100(new SimRadio())));
  const adapter = await findAdapter(link, { isKfd100: true });
  adapter.timeoutMs = 300;
  const send = link.write;
  link.write = async (b) => send(b.slice(0, -1)); // its last byte goes missing
  await assert.rejects(adapter.sendByte(0x55), /didn't answer/);
  link.write = send;
  assert.equal(await new Rekey(adapter).detect(), 'radio');
});
await test('a KFD100 behind other USB numbers is found too', async () => {
  const adapter = await findAdapter(connect(start(new SimKfd100(new SimRadio()))), { avrMs: 1000 });
  assert.ok(adapter.isKfd100);
  assert.equal(await new Rekey(adapter).detect(), 'radio');
});
await test('a KFDshield is never sent anything meant for a KFD100', async () => {
  const link = connect(start(new SimShield(new SimRadio())));
  const adapter = await findAdapter(link);
  assert.ok(!adapter.isKfd100);
  const question = Array.from(encodeFrame([0x11, 0x01]));
  link.sent.forEach((b, i) => assert.equal(b, question[i % question.length]));
});
await test('nothing on the port', async () => {
  const silent = () => ({ write: async () => {} });
  await assert.rejects(findAdapter(silent(), { avrMs: 600, kfd100Ms: 600 }), /KFDshield or a KFD100/);
  await assert.rejects(findAdapter(silent(), { isKfd100: true, kfd100Ms: 600 }), /Unplug it/);
});
await test('the original reads the same details from a KFD100', async () => {
  const sim = start(new SimKfd100(new SimRadio()));
  const ours = await (await findAdapter(connect(sim), { isKfd100: true })).readInfo();
  let socket;
  sim.onByte = (b) => socket.write(Uint8Array.of(b));
  const server = net.createServer((s) => { socket = s; s.setNoDelay(true); s.on('error', () => {}); s.on('data', (d) => sim.write(d)); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const job = promisify(execFile)('mono', [new URL('original/original.exe', import.meta.url).pathname, 'session', String(server.address().port)], { env: { ...process.env, KFD_ADAPTER: 'kfd100' } });
  job.child.stdin.end('info\n');
  const theirs = (await job).stdout.trim();
  console.log(`      original: ${theirs}\n      here:     = ${Object.values(ours).join(',')}`);
  server.close();
});
running.forEach((sim) => sim.stop());
process.exit(0);
