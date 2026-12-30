// Compares the page's code with results from the desktop build, then clicks through the page.
import * as kmm from '../web-source/src/core/kmm.js';
import { crc16 } from '../web-source/src/core/crc16.js';
import { wrapKey } from '../web-source/src/core/keywrap.js';
import { partitionKeys } from '../web-source/src/core/partition.js';
import { ALGORITHMS, fixDesParity, generateKey, validateKey } from '../web-source/src/core/validate.js';
import { readKeyFile, writeKeyFile } from '../web-source/src/core/container.js';
import { ThreeWire } from '../web-source/src/core/threewire.js';
import { Adapter } from '../web-source/src/core/adapter.js';
import { Rekey } from '../web-source/src/core/rekey.js';
import { fromHex, toHex } from '../web-source/src/core/bytes.js';
import { parseHex } from '../web-source/src/core/intelhex.js';
import { BootBoard, Kfd100, Shield } from './shield.js';

const v = await (await fetch('vectors.json')).json();
const log = document.querySelector('#log');
let passed = 0;
const failures = [];
const base64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));
const unbase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

function same(got, want, what = '') {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}\n    got  ${a?.slice(0, 400)}\n    want ${b?.slice(0, 400)}`);
}
async function throws(promise, pattern) {
  try { await promise; } catch (e) {
    if (!pattern.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return;
  }
  throw new Error('should have failed');
}
async function test(name, fn) {
  try { await fn(); passed++; log.append(`ok   ${name}\n`); } catch (e) {
    failures.push(name);
    log.append(`FAIL ${name}: ${e.message}\n`);
  }
}

const [aes, des, adp] = [v.aes, v.des, v.adp].map(fromHex);
const kek = { algorithmId: 0x84, keyId: 0xf00d, key: fromHex(v.kek) };
const key = (extra = {}) => ({
  useActiveKeyset: true, keysetId: 1, sln: 101, isKek: false, keyId: 0x1234, algorithmId: 0x84, key: aes, ...extra,
});
/** The bytes that a message puts on the line. */
async function wire(message) {
  let sent;
  await new ThreeWire({ sendData: async (d) => { sent = d; } }).sendKmm(message);
  return toHex(sent);
}
const load = (keysetId, algorithmId, keys, withKek) => kmm.modifyKeyCommand({
  keysetId, algorithmId, kek: withKek, keys: keys.map((k) => ({ isKek: false, erase: false, ...k })),
});

await test('checksums match desktop', () => { for (const c of v.crc) same(toHex(crc16(fromHex(c.data || ''))), c.crc); });
await test('inventory and erase-all frames match desktop', async () => {
  same(await wire(kmm.inventoryCommand(kmm.INVENTORY.ACTIVE_KEYSET_IDS)), v.frames.keysets);
  same(await wire(kmm.listActiveKeysCommand(0x012345, 78)), v.frames.keys);
  same(await wire(kmm.zeroizeCommand()), v.frames.zeroize);
});
await test('key load and erase frames match desktop', async () => {
  same(await wire(load(1, 0x84, [{ sln: 101, keyId: 0x1234, key: aes }, { sln: 102, keyId: 0x6163, key: aes }])), v.frames.aes);
  same(await wire(load(2, 0x81, [{ sln: 5, keyId: 7, key: des }])), v.frames.des);
  same(await wire(load(255, 0xaa, [{ sln: 61440, keyId: 7, key: adp, isKek: true }])), v.frames.adp);
  same(await wire(load(1, 0x81, [{ sln: 101, keyId: 65535, key: fromHex('FF'.repeat(8)), erase: true }])), v.frames.erase);
});
await test('KEK-encrypted frames match desktop', async () => {
  for (const [k, alg, want] of [[aes, 0x84, v.frames.aesKek], [des, 0x81, v.frames.desKek]]) {
    same(await wire(load(1, alg, [{ sln: 101, keyId: 0x1234, key: await wrapKey(k, kek.key) }], kek)), want);
  }
  await throws(wrapKey(adp, kek.key), /can't be sent encrypted/);
});
await test('keyset, RSI and KMF frames match desktop', async () => {
  const I = kmm.INVENTORY;
  same(await wire(kmm.inventoryCommand(I.KEYSET_TAGGING)), v.config.tagging);
  same(await wire(kmm.inventoryCommand(I.RSI_ITEMS)), v.config.rsis);
  same(await wire(kmm.inventoryCommand(I.KMF_RSI)), v.config.kmfRsi);
  same(await wire(kmm.inventoryCommand(I.MNP)), v.config.mnp);
  same(await wire(kmm.changeRsiCommand(1234567, 0xabcdef, 0x6163)), v.config.changeRsi);
  same(await wire(kmm.changeoverCommand(1, 254)), v.config.changeover);
  same(await wire(kmm.loadConfigCommand(9999999, 65535)), v.config.loadConfig);
});
await test("the radio's answers read the same as on desktop", () => {
  const read = (name) => kmm.parseKmm(fromHex(v.replies[name].kmm));
  same(read('rsis').items.map((i) => [i.rsi, i.messageNumber]), v.replies.rsis.want, 'rsis');
  same(read('kmfRsi').kmfRsi, v.replies.kmfRsi.want, 'kmfRsi');
  same(read('mnp').mnp, v.replies.mnp.want, 'mnp');
  let r = read('changeRsi'); same([r.oldRsi, r.newRsi, r.status], v.replies.changeRsi.want, 'changeRsi');
  r = read('changeover').changes[0]; same([r.superseded, r.activated], v.replies.changeover.want, 'changeover');
  r = read('loadConfig'); same([r.rsi, r.messageNumber, r.status], v.replies.loadConfig.want, 'loadConfig');
  same(read('tagging').keysets.map((k) => [k.keysetId, k.type, k.name]), v.replies.tagging.want, 'tagging');
});
await test('DES parity matches desktop', () => { for (const p of v.parity) same(toHex(fixDesParity(fromHex(p.data))), p.fixed); });
await test('key grouping matches desktop', () => {
  const list = v.partitionKeys.map((k) => ({ ...k, key: new Uint8Array(k.length) }));
  for (const p of v.partitions) same(partitionKeys(list, p.max).map((g) => g.map((k) => k.sln).join(',')), p.groups);
});
await test(`validation matches desktop (${v.validation.length} cases)`, () => {
  for (const c of v.validation) same(validateKey({ ...c, key: fromHex(c.key) }).level, c.level, JSON.stringify(c));
});
await test('generated keys are valid', () => {
  for (const a of ALGORITHMS) same(validateKey(key({ algorithmId: a.id, key: generateKey(a.id) })).level, 'ok', a.name);
});
await test('opens a desktop container', async () => {
  const { contents: c } = await readKeyFile(unbase64(v.container.file), v.container.password);
  same(c.keys.map((k) => [k.name, k.activeKeyset, k.keysetId, k.sln, k.type, k.keyId, k.algorithmId, k.key]), [
    ['Dispatch & <Ops> "A"', true, 1, 101, 'auto', 4660, 0x84, v.aes],
    ['Café 2', false, 3, 61440, 'kek', 7, 0x81, v.des],
    ['Low', false, 2, 9, 'tek', 65535, 0xaa, v.adp],
  ]);
  same(c.groups, [{ id: 1, name: 'Patrol', keys: [1, 3] }]);
  same([c.nextKeyNumber, c.nextGroupNumber], [4, 2]);
});
await test('desktop code opens a container saved here', async () => {
  const { lock, contents } = await readKeyFile(unbase64(v.container.file), v.container.password);
  const saved = await writeKeyFile(lock, contents);
  same((await readKeyFile(saved, v.container.password)).contents, contents);
  const answer = await (await fetch('check-saved', {
    method: 'POST', body: JSON.stringify({ file: base64(saved), password: base64(new TextEncoder().encode(v.container.password)) }),
  })).text();
  same(new TextDecoder().decode(unbase64(answer.trim())), v.container.innerXml);
});
await test('a wrong password and a damaged file are refused', async () => {
  await throws(readKeyFile(unbase64(v.container.file), 'nope'), /password is wrong/);
  await throws(readKeyFile(new Uint8Array(40), 'x'), /isn't a KFDtool key file/);
});

for (const protocol of [[2, 0, 0], [2, 1, 0], [2, 2, 0]]) {
  await test(`load, list and erase on protocol ${protocol.join('.')}`, async () => {
    const shield = new Shield({ protocol });
    const rekey = new Rekey(new Adapter(shield), { timeoutMs: 1000 });
    await rekey.loadKeys([key(), key({ sln: 102, algorithmId: 0x81, key: des }), key({ sln: 61440, isKek: true })]);
    same(toHex(shield.radio.keys.get('1/101').key), v.aes);
    same(toHex(shield.radio.keys.get('1/102').key), v.des);
    same(toHex(shield.radio.keys.get('255/61440').key), v.aes);
    same((await rekey.listKeys()).map((k) => k.sln), [101, 102, 61440]);
    await rekey.eraseKeys([key()]);
    same((await rekey.listKeys()).map((k) => k.sln), [102, 61440]);
    await rekey.eraseAllKeys();
    same(await rekey.listKeys(), []);
  });
}
await test('refusals and damaged answers are reported, and the session closes', async () => {
  for (const [options, pattern] of [[{ refuseSln: 101 }, /didn't accept/], [{ badCrc: true }, /damaged/]]) {
    const shield = new Shield(options);
    await throws(new Rekey(new Adapter(shield), { timeoutMs: 500 }).loadKeys([key()]), pattern);
    same(shield.wire.slice(-2), [0xc1, 0x92], 'closing bytes');
  }
});

/* ---- the published page itself ---- */

const blocked = [];
const frame = document.querySelector('iframe');
await new Promise((r) => { frame.onload = r; frame.src = '../web/index.html'; });
const w = frame.contentWindow;
const d = frame.contentDocument;
d.addEventListener('securitypolicyviolation', (e) => blocked.push(e.violatedDirective));
const shield = new Shield();
let ports = []; // picked in turn; the shield once there are none left
Object.defineProperty(w.navigator, 'serial', { value: { requestPort: async () => ports.shift() || shield.port() } });
const until = async (check, what) => {
  for (let i = 0; i < 160; i++) { const got = check(); if (got) return got; await pause(50); }
  throw new Error(`waited for ${what}; page shows: ${d.querySelector('#screen').innerText.slice(-250)}`);
};
const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent === text);
const go = (title) => button(d.querySelector('#nav'), title).click();
const press = async (text) => (await until(() => { const b = button(d.querySelector('#screen'), text); return b && !b.disabled && b; }, `button ${text}`)).click();
const dialog = async (text) => (await until(() => d.querySelector('dialog') && button(d.querySelector('dialog'), text), `dialog ${text}`)).click();
const says = (text) => until(() => d.querySelector('#screen .outcome')?.textContent.includes(text), text);
const box = (label, n = 0) => Array.from(d.querySelectorAll('#screen .field'))
  .find((f) => f.querySelector('label').textContent === label).querySelectorAll('input[type=text]')[n];
const fill = (input, text) => { input.value = text; input.dispatchEvent(new w.Event('input', { bubbles: true })); };

await test('page: runs under its own security policy, and connects', async () => {
  button(d.querySelector('#shield-slot'), 'Connect').click();
  await until(() => d.querySelector('#shield-slot').textContent.includes('Firmware 1.8.8'), 'connection');
  await press('Detect radio'); await says('The radio answered');
  await press('Self test'); await dialog("It's unplugged"); await says('passed its self test');
});
await test('page: load, list and erase a key', async () => {
  go('Load a key');
  fill(box('SLN / CKR'), '101'); fill(box('Key ID'), '4660'); fill(box('Key'), v.aes);
  await press('Load key'); await says('accepted the key');
  same(toHex(shield.radio.keys.get('1/101').key), v.aes);
  go('Keys in the radio'); await press('Read key list'); await says('The radio has 1 key');
  go('Erase a key'); fill(box('SLN / CKR'), '101'); await press('Erase key'); await says('erased the key');
  same(shield.radio.keys.size, 0);
});
await test('page: keysets, RSI and KMF', async () => {
  go('Keysets'); await press('Read keysets'); await says('1 keyset');
  fill(box('Retire keyset'), '1'); fill(box('Activate keyset'), '2'); await press('Change keyset'); await says('Keyset 2 is active');
  same(shield.radio.activeKeyset, 2);
  go('RSI configuration'); await press('Read RSIs'); await until(() => d.querySelectorAll('#screen tbody tr').length === 2, 'RSIs');
  go('KMF configuration'); fill(box('KMF RSI'), '424242'); fill(box('Message number period'), '1234');
  await press('Write to radio'); await says('accepted the settings');
  same([shield.radio.kmf, shield.radio.mnp], [424242, 1234]);
});
await test('page: opens a desktop container and loads its group', async () => {
  w.showOpenFilePicker = async () => [{ name: 'desktop.ekc', getFile: async () => new File([unbase64(v.container.file)], 'desktop.ekc') }];
  go('Load from key file'); await press('Open key file');
  (await until(() => d.querySelector('dialog input'), 'password')).value = v.container.password;
  await dialog('Open');
  (await until(() => d.querySelector('#screen fieldset input'), 'groups')).click();
  shield.radio.keys.clear();
  await press('Load 2 keys'); await says('accepted 2 keys');
  same(toHex(shield.radio.keys.get('2/9').key), v.adp);
});
const included = async (id) => parseHex(await (await fetch(`../web-source/src/firmware/${id}.hex`)).text(), 32768);
const pick = (select, value) => { select.value = value; select.dispatchEvent(new w.Event('change')); };
await test('page: writes the included firmware to an Uno, then connects again', async () => {
  const board = new BootBoard();
  ports = [board];
  go('Put firmware on an Arduino');
  await press('Write firmware'); await dialog('Pick the port'); await says('The firmware is on the board');
  const image = await included('uno');
  same(toHex(board.flash.slice(0, image.length)), toHex(image));
  button(d.querySelector('#shield-slot'), 'Connect').click();
  await until(() => d.querySelector('#shield-slot').textContent.includes('Firmware 1.8.8'), 'connection');
});
await test('page: restarts a Leonardo and writes to its new port', async () => {
  const running = new BootBoard({ productId: 0x8036 });
  const board = new BootBoard({ avr109: true, productId: 0x0036 });
  ports = [running, board];
  go('Help'); go('Put firmware on an Arduino');
  pick(d.querySelector('#screen select'), 'leonardo');
  await press('Write firmware'); await dialog('Pick the port');
  await until(() => d.querySelector('dialog')?.textContent.includes('Pick the port again'), 'the second question');
  await dialog('Pick the port'); await says('The firmware is on the board');
  same([running.opened, board.opened], [[1200], [57600]]);
  const image = await included('leonardo');
  same(toHex(board.flash.slice(0, image.length)), toHex(image));
});
await test('page: refuses the wrong board, and a bad file', async () => {
  const board = new BootBoard({ avr109: true, productId: 0x0036 });
  board.caterina = function other() { if (this.input[0] === 0x73) { this.input = []; return this.say(1, 2, 3); } return BootBoard.prototype.caterina.call(this); };
  ports = [board];
  await press('Write firmware'); await dialog('Pick the port'); await says('Nothing was written');
  same(board.flash.every((b) => b === 0xff), true);
  pick(d.querySelectorAll('#screen select')[1], 'own');
  await press('Write firmware'); await says('Choose a .hex file');
  const files = new w.DataTransfer();
  files.items.add(new w.File(['not a program'], 'x.hex'));
  d.querySelector('#screen input[type=file]').files = files.files;
  await press('Write firmware'); await says("isn't a valid .hex file");
});
await test('page: finds a KFD100 that lost its place, then loads, lists and erases a key', async () => {
  const kfd100 = new Kfd100();
  await kfd100.write([0x61, 0x11]);
  ports = [kfd100.port()];
  button(d.querySelector('#shield-slot'), 'Connect').click();
  await until(() => d.querySelector('#shield-slot').textContent.includes('Firmware 1.3.0, KFD100'), 'connection');
  go('Check adapter and radio');
  await press('Detect radio'); await says('The radio answered');
  await press('Self test'); await dialog("It's unplugged"); await says('passed its self test');
  const awkward = '6162636470716100'.repeat(4); // bytes with a meaning of their own in its packets
  go('Load a key');
  fill(box('SLN / CKR'), '101'); fill(box('Key ID'), '4660'); fill(box('Key'), awkward);
  await press('Load key'); await says('accepted the key');
  same(toHex(kfd100.radio.keys.get('1/101').key), awkward);
  go('Keys in the radio'); await press('Read key list'); await says('The radio has 1 key');
  go('Erase a key'); fill(box('SLN / CKR'), '101'); await press('Erase key'); await says('erased the key');
  same(kfd100.radio.keys.size, 0);
  go('Put firmware on an Arduino');
  ports = [kfd100.port()];
  await press('Write firmware'); await dialog('Pick the port'); await says('Nothing was written');
});
await test('page: its log never shows a key', async () => {
  go('Log');
  const text = d.querySelector('.log').textContent.replace(/\s/g, '');
  if (!text.includes('modifykeycommand')) throw new Error('nothing logged');
  for (const k of [v.aes, v.des, v.adp]) if (text.includes(k)) throw new Error('key in the log');
});
await test('page: network requests are blocked', async () => {
  same(blocked, [], 'blocked during normal use');
  await throws(w.fetch('/web/index.html'), /fetch/i);
});

document.querySelector('#summary').textContent = `${passed} passed, ${failures.length} failed`;
