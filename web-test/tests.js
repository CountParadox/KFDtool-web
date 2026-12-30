import * as kmm from '../web/js/kmm.js';
import * as rekey from '../web/js/rekey.js';
import * as box from '../web/js/container.js';
import * as keys from '../web/js/keys.js';
import { FRAMING, PacketDecoder, connect, encodePacket } from '../web/js/adapter.js';
import { SimulatedRadio } from '../web/js/simulator.js';
import { fromBase64, fromHex, hex, toBase64 } from '../web/js/bytes.js';

const v = await (await fetch('vectors.json')).json();
const log = document.querySelector('#log');
let passed = 0;
const failures = [];

function same(got, want, what = '') {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}\n    got  ${a?.slice(0, 400)}\n    want ${b?.slice(0, 400)}`);
}

async function throws(promise, pattern) {
  try {
    await promise;
  } catch (e) {
    if (!pattern.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return;
  }
  throw new Error('should have failed');
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    log.append(`ok   ${name}\n`);
  } catch (e) {
    failures.push(name);
    log.append(`FAIL ${name}: ${e.message}\n`);
  }
}

const aes = fromHex(v.aes);
const des = fromHex(v.des);
const adp = fromHex(v.adp);
const kek = { algorithmId: 0x84, keyId: 0xf00d, key: fromHex(v.kek) };
const key = (extra = {}) => ({
  useActiveKeyset: true, keysetId: 1, sln: 101, isKek: false, keyId: 0x1234, algorithmId: 0x84, key: aes, ...extra,
});
const wire = (frame) => hex(kmm.threeWireFrame(frame));
const open = async (options) => {
  const radio = new SimulatedRadio(options);
  const { adapter, info } = await connect(radio, [radio.framing], 0);
  return { radio, adapter, info };
};

await test('checksums match desktop', () => {
  for (const c of v.crc) same(hex(kmm.crc16(c.data ? fromHex(c.data) : [])), c.crc);
});
await test('inventory and erase-all frames match desktop', () => {
  same(wire(kmm.listActiveKeysets()), v.frames.keysets);
  same(wire(kmm.listActiveKeys(0x012345, 78)), v.frames.keys);
  same(wire(kmm.zeroize()), v.frames.zeroize);
});
await test('key load frames match desktop', () => {
  const item = (sln, keyId, k, isKek = false, erase = false) => ({ sln, keyId, key: k, isKek, erase });
  same(wire(kmm.modifyKey({ keysetId: 1, algorithmId: 0x84, items: [item(101, 0x1234, aes), item(102, 0x6163, aes)] })), v.frames.aes);
  same(wire(kmm.modifyKey({ keysetId: 2, algorithmId: 0x81, items: [item(5, 7, des)] })), v.frames.des);
  same(wire(kmm.modifyKey({ keysetId: 255, algorithmId: 0xaa, items: [item(61440, 7, adp, true)] })), v.frames.adp);
  same(wire(kmm.modifyKey({ keysetId: 1, algorithmId: 0x81, items: [item(101, 65535, fromHex('FF'.repeat(8)), false, true)] })), v.frames.erase);
});
await test('KEK-encrypted frames match desktop', async () => {
  for (const [k, alg, want] of [[aes, 0x84, v.frames.aesKek], [des, 0x81, v.frames.desKek]]) {
    const wrapped = await kmm.wrapKey(k, kek.key);
    same(wire(kmm.modifyKey({ keysetId: 1, algorithmId: alg, kek, items: [{ sln: 101, keyId: 0x1234, key: wrapped }] })), want);
  }
  await throws(kmm.wrapKey(adp, kek.key), /cannot be encrypted/);
});
await test('DES parity matches desktop', () => {
  for (const p of v.parity) same(hex(keys.fixParity(fromHex(p.data))), p.fixed);
});
await test('key grouping matches desktop', () => {
  const list = v.partitionKeys.map((k) => ({ ...k, key: new Uint8Array(k.length) }));
  for (const p of v.partitions) {
    same(rekey.partition(list, p.max).map((g) => g.map((k) => k.sln).join(',')), p.groups);
  }
});
await test(`validation matches desktop (${v.validation.length} cases)`, () => {
  for (const c of v.validation) same(keys.validateKey({ ...c, key: fromHex(c.key) }).level, c.level, JSON.stringify(c));
});
await test('generated keys are valid', () => {
  for (const a of keys.ALGORITHMS) {
    same(keys.validateKey(key({ algorithmId: a.id, key: keys.generateKey(a.id) })).level, 'ok', a.name);
  }
});
await test('opens a desktop container', async () => {
  const c = await box.openContainer(fromBase64(v.container.file), v.container.password);
  same(c.keys.map((k) => [k.name, k.activeKeyset, k.keysetId, k.sln, k.type, k.keyId, k.algorithmId, k.key]), [
    ['Dispatch & <Ops> "A"', true, 1, 101, 'auto', 4660, 0x84, v.aes],
    ['Café 2', false, 3, 61440, 'kek', 7, 0x81, v.des],
    ['Low', false, 2, 9, 'tek', 65535, 0xaa, v.adp],
  ]);
  same(c.groups, [{ id: 1, name: 'Patrol', keys: [1, 3] }]);
  same([c.nextKeyNumber, c.nextGroupNumber], [4, 2]);
  same(box.innerXml(c).replace(/&quot;/g, '"'), v.container.innerXml.replace(/&quot;/g, '"'), 'inner XML');
  const saved = await box.saveContainer(c, v.container.password);
  same(await box.openContainer(saved, v.container.password), c);
});
await test("desktop code opens a container saved here", async () => {
  const c = await box.openContainer(fromBase64(v.container.file), v.container.password);
  const saved = await box.saveContainer(c, v.container.password);
  const body = JSON.stringify({
    file: toBase64(saved), password: toBase64(new TextEncoder().encode(v.container.password)),
  });
  const reply = await (await fetch("check-saved", { method: "POST", body })).text();
  same(new TextDecoder().decode(fromBase64(reply)), v.container.innerXml);
});
await test('bad containers fail safely', async () => {
  const file = fromBase64(v.container.file);
  await throws(box.openContainer(file, 'wrong'), /password/);
  await throws(box.openContainer(new Uint8Array(100), 'x'), /not a KFDtool key container/);
  await throws(box.openContainer(file.slice(0, 200), 'x'), /not a KFDtool key container/);
  const empty = await box.saveContainer(box.emptyContainer(), 'p');
  same(await box.openContainer(empty, 'p'), box.emptyContainer());
});
await test('packets survive escaping, splitting and noise', () => {
  for (const framing of Object.values(FRAMING)) {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const got = [];
    const d = new PacketDecoder(framing, (p) => got.push(hex(p)));
    d.push([1, 2, 3]);
    const stream = [...encodePacket(all, framing), ...encodePacket([0x31, 0, 0x61], framing)];
    for (const b of stream) d.push([b]);
    same(got, [hex(all), '310061']);
  }
});
for (const [name, options] of Object.entries({
  'current firmware': {},
  'protocol 2.1': { protocol: [2, 1, 0] },
  'protocol 1.0': { protocol: [1, 0, 0] },
  'original KFDtool': { framing: FRAMING.kfdtool, protocol: [1, 0, 0] },
})) {
  await test(`load, view, erase: ${name}`, async () => {
    const { radio, adapter, info } = await open(options);
    same(info.model, 'KFDshield');
    same(await adapter.selfTest(), null);
    same(await rekey.detectRadio(adapter), 'radio');
    radio.activeKeyset = 2;
    radio.wire = [];
    await rekey.loadKeys(adapter, [key(), key({ sln: 5, algorithmId: 0x81, key: des, useActiveKeyset: false, keysetId: 3 })]);
    same(hex([...radio.keys.values()][0].key), v.aes);
    same((await rekey.viewKeys(adapter)).map((k) => [k.keysetId, k.sln, k.algorithmId, k.keyId]), [[2, 101, 0x84, 0x1234], [3, 5, 0x81, 0x1234]]);
    await rekey.eraseKeys(adapter, [{ useActiveKeyset: true, keysetId: 1, sln: 101, isKek: false }]);
    same((await rekey.viewKeys(adapter)).map((k) => k.sln), [5]);
    await rekey.eraseAllKeys(adapter);
    same(await rekey.viewKeys(adapter), []);
  });
}
await test('exact bytes of a whole key load', async () => {
  const { radio, adapter } = await open();
  radio.wire = [];
  await rekey.loadKeys(adapter, [key(), key({ sln: 102, keyId: 0x6163 })]);
  same(hex(radio.wire), `C0${v.frames.keysets}${v.frames.aes}C192`);
});
await test('KEK keyload and key type KEK', async () => {
  const { radio, adapter } = await open();
  radio.wire = [];
  await rekey.loadKeys(adapter, [key()], kek);
  same(hex(radio.wire), `C0${v.frames.keysets}${v.frames.aesKek}C192`);
  await rekey.loadKeys(adapter, [key({ sln: 61440, isKek: true })]);
  same(radio.keys.has('255/61440'), true);
});
await test('large loads split and page', async () => {
  const { adapter } = await open({ pageSize: 20 });
  const many = Array.from({ length: 60 }, (_, i) => key({ sln: i + 1, keyId: i }));
  await rekey.loadKeys(adapter, many, kek);
  same((await rekey.viewKeys(adapter)).length, 60);
});
await test('loads into another keyloader', async () => {
  const { radio, adapter } = await open({ device: 0xd1 });
  await rekey.loadKeys(adapter, [key()]);
  same(radio.keys.size, 1);
});
await test('failures are reported, and the session recovers', async () => {
  const { radio, adapter } = await open();
  radio.rejectWith = 0x05;
  radio.wire = [];
  await throws(rekey.loadKeys(adapter, [key()]), /Out of Memory/);
  same(radio.wire.slice(-2), [0xc1, 0x92], 'session was closed');
  radio.rejectWith = 0;
  radio.corrupt = true;
  await throws(rekey.viewKeys(adapter), /checksum/);
  radio.corrupt = false;
  await rekey.loadKeys(adapter, [key()]);
  await throws(rekey.loadKeys(adapter, []), /No keys/);
  await throws(rekey.loadKeys(adapter, [key(), key({ key: des })]), /same length/);
  const waiting = rekey.viewKeys(adapter);
  await adapter.close();
  await throws(waiting, /disconnected/);
});
await test('silent radio times out', async () => {
  const { radio, adapter } = await open();
  radio.unplugged = true;
  await throws(rekey.detectRadio(adapter), /did not answer/);
});

window.testResult = { passed, failures };
document.querySelector('#summary').textContent = failures.length
  ? `${failures.length} failed, ${passed} passed` : `All ${passed} tests passed`;
