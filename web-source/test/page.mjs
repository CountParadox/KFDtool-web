// Uses the finished page in a real browser, with its serial port wired to the real
// firmware on a simulated Uno and a simulated radio, or with KFD_ADAPTER=kfd100 to the
// original KFD100's.
// Usage: node test/page.mjs BROWSER_PATH [SCREENSHOT_FOLDER]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { SimKfd100 } from './sim/kfd100.mjs';
import { SimShield } from './sim/shield.mjs';
import { SimRadio } from './sim/radio.mjs';

const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright');
const [, , executablePath, shots] = process.argv;
const PAGE = new URL('../dist/KFDtool in the browser.html', import.meta.url).href;
const ORIGINAL = new URL('original/original.exe', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'kfd-'));

const radio = new SimRadio({ datedKeyset: true });
const isKfd100 = process.env.KFD_ADAPTER === 'kfd100';
const firmware = isKfd100 ? 'Firmware 1.3.0, KFD100' : 'Firmware 1.8.8';
const shield = (isKfd100 ? new SimKfd100(radio) : new SimShield(radio)).start();
const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--headless=new'], ignoreDefaultArgs: ['--headless'] });
const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, colorScheme: 'light' });
const page = await context.newPage();
page.setDefaultTimeout(8000);
const problems = [];
const requests = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
page.on('request', (r) => { if (!/^(file|blob|data):/.test(r.url())) requests.push(r.url()); });

/* the serial port, and a disk that only exists in this test */
const disk = new Map();
let queue = [];
let opened = 0; // a read left over from an earlier connection must not take the new one's bytes
await page.exposeBinding('simOpen', () => { shield.reset(); shield.updateLine(); queue = []; return ++opened; });
await page.exposeBinding('simWrite', (_, bytes) => shield.write(bytes));
await page.exposeBinding('simRead', async (_, connection) => {
  while (!queue.length && connection === opened) await new Promise((r) => { setTimeout(r, 2); });
  return connection === opened ? queue.splice(0) : [];
});
await page.exposeBinding('diskWrite', (_, name, bytes) => { disk.set(name, Buffer.from(bytes)); });
await page.exposeBinding('diskRead', (_, name) => Array.from(disk.get(name)));
shield.onByte = (b) => queue.push(b);
await page.addInitScript((usb) => {
  let open = false;
  let failure = null;
  class Port {
    getInfo() { return usb; }
    async open(options) {
      if (options.baudRate !== 115200) throw new Error('wrong speed');
      if (window.portBusy) throw new DOMException('Failed to open serial port.', 'NetworkError');
      const connection = await window.simOpen();
      open = true;
      this.readable = new ReadableStream({
        start: (c) => { failure = (e) => { this.readable = null; c.error(e); }; },
        async pull(c) { const bytes = await window.simRead(connection); if (open) c.enqueue(Uint8Array.from(bytes)); },
      }, { highWaterMark: 0 });
      this.writable = new WritableStream({ write: (bytes) => window.simWrite(Array.from(bytes)) });
    }
    async close() { if (this.readable && this.readable.locked) throw new TypeError('locked'); open = false; }
  }
  window.unplug = () => failure(new DOMException('The device has been lost.', 'NetworkError'));
  Object.defineProperty(navigator, 'serial', { value: { requestPort: async () => new Port(), getPorts: async () => [] } });
  const handle = (name) => ({
    name,
    getFile: async () => new File([Uint8Array.from(await window.diskRead(name))], name),
    createWritable: async () => { let data; return { write: async (d) => { data = d; }, close: () => window.diskWrite(name, Array.from(data)) }; },
  });
  window.showSaveFilePicker = async () => handle(window.pickName);
  window.showOpenFilePicker = async () => [handle(window.pickName)];
}, isKfd100 ? { usbVendorId: 0x2047, usbProductId: 0x0a7c } : { usbVendorId: 0x2341, usbProductId: 0x0043 });

const only = process.env.ONLY && new RegExp(process.env.ONLY);
const step = async (name, run) => {
  if (only && !only.test(name)) return;
  try { await run(); console.log(`ok    ${name}`); } catch (error) {
    console.log(`FAIL  ${name}: ${error.message.slice(0, 900)}\n${await page.locator('#screen').innerText()}`.slice(0, 1500));
    if (shots) await page.screenshot({ path: `${shots}/fail.png` });
    process.exit(1);
  }
};
const go = (title) => page.locator('#nav button', { hasText: new RegExp(`^${title}$`) }).click();
const press = (name) => page.locator('#screen').getByRole('button', { name, exact: true }).click();
const says = (text, kind = 'good') => page.locator(`#screen .note.${kind}`, { hasText: text }).waitFor({ timeout: 15000 });
const box = (label) => page.locator('#screen .field', { has: page.locator('label', { hasText: new RegExp(`^${label}$`) }) }).locator('input[type=text]').first();
const dialog = (name) => page.locator('dialog').getByRole('button', { name, exact: true }).click();
const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
const KEY = '0F1E2D3C4B5A69788796A5B4C3D2E1F0616370616370AABBCCDDEEFF00112233'; // made up
const hexOf = (key) => Buffer.from(key).toString('hex').toUpperCase();

await page.goto(PAGE);
await step('buttons wait for the adapter', async () => {
  await assert.doesNotReject(page.locator('#screen button', { hasText: 'Detect radio' }).waitFor());
  assert.ok(await page.locator('#screen button', { hasText: 'Detect radio' }).isDisabled());
});
await step('a port that is in use', async () => {
  await page.evaluate(() => { window.portBusy = true; });
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('dialog', { hasText: "Couldn't open that port" }).waitFor();
  await dialog('OK');
  await page.evaluate(() => { window.portBusy = false; });
});
await step('connect', async () => {
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('#shield-slot', { hasText: firmware }).waitFor({ timeout: 15000 });
});
await step('detect the radio', async () => { await press('Detect radio'); await says('The radio answered'); await shot('check'); });
await step('self test passes', async () => { await press('Self test'); await dialog("It's unplugged"); await says('passed its self test'); });
await step('self test finds a short', async () => {
  shield.fault = 0x02; shield.updateLine();
  await press('Self test'); await dialog("It's unplugged"); await says('Sense is shorted to ground', 'bad');
  shield.fault = null; shield.updateLine();
});
await step('adapter details', async () => { await press('Adapter details'); await page.locator('dd', { hasText: isKfd100 ? '1.0.0' : '2.2.0' }).waitFor(); });

await step('load a key', async () => {
  await go('Load a key');
  await box('SLN / CKR').fill('1');
  assert.equal(await page.locator('#screen .field', { hasText: 'SLN / CKR' }).locator('input').nth(1).inputValue(), '0001');
  await box('Key ID').fill('258');
  await box('Key').fill(KEY);
  await shot('load');
  await press('Load key');
  await says('SLN 1 (0x0001), key ID 258 (0x0102), AES-256');
  assert.equal(hexOf(radio.keys.get('1/1').key), KEY);
});
await step('a key that is too short is not sent', async () => {
  const before = radio.sessions;
  await box('Key').fill('0011');
  await press('Load key'); await says('needs 32 bytes', 'bad');
  await box('Key').fill('XYZ'); await press('Load key'); await says('hex digits', 'bad');
  assert.equal(radio.sessions, before);
});
await step('a questionable key asks first', async () => {
  await box('Key').fill('00'.repeat(32));
  await press('Load key'); await dialog('Go back');
  assert.equal(hexOf(radio.keys.get('1/1').key), KEY);
  await press('Load key'); await dialog('Use it anyway'); await says('accepted the key');
});
await step('a generated ADP key in keyset 3', async () => {
  await page.locator('#screen select').nth(1).selectOption({ label: 'ADP/RC4' });
  await page.getByLabel('Active keyset').uncheck();
  await box('Keyset ID').fill('3');
  await press('Generate'); await press('Load key'); await says('ADP/RC4');
  const shown = await box('Key').inputValue();
  assert.equal(shown.length, 10);
  assert.equal(hexOf(radio.keys.get('3/1').key), shown);
});
await step('the radio refuses a key', async () => {
  radio.options.refuseSln = 1;
  await press('Load key'); await says('Out of memory', 'bad');
  delete radio.options.refuseSln;
});
await step('the radio is switched off', async () => {
  radio.options.silent = true;
  await press('Load key'); await says("The radio didn't answer", 'bad');
  delete radio.options.silent;
});
await step('a damaged answer', async () => {
  radio.options.badCrc = true;
  await press('Load key'); await says('arrived damaged', 'bad');
  delete radio.options.badCrc;
});

await step('make a key file', async () => {
  await go('Edit key file');
  await press('New key file');
  const boxes = page.locator('dialog input[type=text]');
  await boxes.nth(0).fill('short'); await boxes.nth(1).fill('short');
  await dialog('Create'); await page.locator('dialog', { hasText: 'shorter than 16' }).waitFor();
  await boxes.nth(0).fill('made-up test password'); await boxes.nth(1).fill('made-up test password');
  await dialog('Create');
  for (const [name, sln, type] of [['Ops <1> & "co"', '10', ''], ['Zoë 日本', '11', ''], ['UKEK', '61440', '']]) {
    await press('Add a key');
    await box('Name').fill(name); await box('SLN / CKR').fill(sln);
    if (type) await page.locator('#screen select').first().selectOption(type);
    await press('Apply'); await says('Changed');
  }
  await press('Add a group');
  await box('Name').fill('Both'); await page.getByLabel('Ops <1> & "co"').check(); await page.getByLabel('Zoë 日本').check();
  await press('Apply'); await says('Changed');
  await shot('file');
  await page.evaluate(() => { window.pickName = 'test.ekc'; });
  await press('Save');
  await page.locator('#file-slot', { hasText: /^Key filetest\.ekcSave$/ }).waitFor();
});
await step('the original KFDtool opens it', async () => {
  writeFileSync(join(work, 'ours.ekc'), disk.get('test.ekc'));
  const xml = execFileSync('mono', [ORIGINAL, 'read', join(work, 'ours.ekc'), 'made-up test password'], { encoding: 'utf8' });
  assert.match(xml, /<Name>Ops &lt;1&gt; &amp; "co"<\/Name>.*<Name>Zoë 日本<\/Name>.*<Name>UKEK<\/Name>.*<Name>Both<\/Name><Keys><int>1<\/int><int>2<\/int><\/Keys>/s);
});
await step('load a group from the key file', async () => {
  await go('Load from key file');
  await page.locator('label', { hasText: 'Both' }).locator('input').check();
  await page.locator('label', { hasText: 'UKEK' }).locator('input').check();
  await shot('load-file');
  await press('Load 3 keys'); await says('accepted 3 keys');
  assert.ok(radio.keys.has('1/10') && radio.keys.has('1/11') && radio.keys.has('255/61440'));
});
await step('load a group under a KEK', async () => {
  await page.locator('label', { hasText: 'UKEK' }).locator('input').uncheck();
  await page.locator('#screen select').selectOption({ label: 'UKEK' });
  await press('Load 2 keys'); await says('accepted 2 keys');
  assert.equal(radio.wrapped.length, 2);
  assert.ok(radio.wrapped.every((w) => w.key.length === 40 && w.kekAlg === 0x84));
});
await step("open the original's key file", async () => {
  const written = execFileSync('mono', [ORIGINAL, 'write', join(work, 'theirs.ekc'), 'another test pass'], { encoding: 'utf8' });
  disk.set('theirs.ekc', readFileSync(join(work, 'theirs.ekc')));
  await page.evaluate(() => { window.pickName = 'theirs.ekc'; });
  await go('Edit key file'); await press('Close'); await press('Open key file');
  await page.locator('dialog input[type=text]').fill('wrong one'); await dialog('Open');
  await page.locator('dialog', { hasText: 'password is wrong' }).waitFor();
  await page.locator('dialog input[type=text]').fill('another test pass'); await page.keyboard.press('Enter');
  await page.locator('.item', { hasText: 'Zoë 日本' }).click();
  assert.equal(await box('Key').inputValue(), written.match(/日本.*?<Key>([0-9A-F]+)</)[1]);
  // Changing nothing but the password must leave the contents the same for the original.
  await press('Change password');
  const boxes = page.locator('dialog input[type=text]');
  await boxes.nth(0).fill('a third test password'); await boxes.nth(1).fill('a third test password'); await dialog('Change');
  await page.locator('#file-slot', { hasText: 'theirs.ekc (not saved)' }).waitFor();
  await press('Save'); await page.locator('#file-slot', { hasText: /^Key filetheirs\.ekcSave$/ }).waitFor();
  writeFileSync(join(work, 'back.ekc'), disk.get('theirs.ekc'));
  assert.equal(execFileSync('mono', [ORIGINAL, 'read', join(work, 'back.ekc'), 'a third test password'], { encoding: 'utf8' }), written);
});
await step('deleting a key asks, and takes it out of groups', async () => {
  await page.locator('.item', { hasText: 'Key <1>' }).click(); await press('Delete'); await dialog('Delete');
  await page.locator('.item', { hasText: 'Group 1' }).filter({ hasText: '1 key' }).waitFor();
  await press('Close'); await page.locator('dialog', { hasText: "aren't saved" }).waitFor(); await dialog("Don't save");
  await page.locator('#file-slot', { hasText: 'None open' }).waitFor();
});

await step('list the keys in the radio', async () => {
  for (let i = 0; i < 90; i++) radio.keys.set(`2/${200 + i}`, { alg: 0x84, kid: i, key: [], kek: false });
  await go('Keys in the radio'); await press('Read key list'); await says(`The radio has ${radio.keys.size} keys`);
  assert.equal(await page.locator('#screen tbody tr').count(), radio.keys.size);
  await shot('keys');
});
await step('keysets', async () => {
  await go('Keysets'); await press('Read keysets'); await says('2 keysets');
  await page.locator('td', { hasText: '2026-12-30 17:45:58' }).waitFor();
  await box('Retire keyset').fill('1'); await box('Activate keyset').fill('2'); await press('Change keyset');
  await says('Keyset 2 is active'); assert.equal(radio.activeKeyset, 2);
});
await step('RSIs: read, change, add, delete', async () => {
  await go('RSI configuration'); await press('Read RSIs');
  await page.locator('tr', { hasText: '1234567' }).getByRole('button', { name: 'Change' }).click();
  await page.locator('dialog input').first().fill('10000005'); await dialog('Change');
  await page.locator('dialog', { hasText: "can't become a group" }).waitFor();
  await page.locator('dialog input').first().fill('7654321'); await dialog('Change'); await says('accepted RSI 7654321');
  await press('Add an RSI'); await page.locator('dialog input').first().fill('42'); await dialog('Add'); await says('accepted RSI 42');
  await page.locator('tr', { hasText: '42 (0x00002A)' }).getByRole('button', { name: 'Delete' }).click(); await dialog('Delete'); await says('deleted RSI 42');
  assert.deepEqual(radio.rsis.map((r) => r.rsi).sort((a, b) => a - b), [7654321, 10000001]);
  await shot('rsi');
});
await step('KMF settings', async () => {
  await go('KMF configuration'); await press('Read from radio'); await says('settings in the radio');
  assert.equal(await box('KMF RSI').inputValue(), '9999998');
  await box('KMF RSI').fill('424242'); await box('Message number period').fill('1234'); await press('Write to radio'); await says('accepted the settings');
  assert.deepEqual([radio.kmf, radio.mnp], [424242, 1234]);
});
await step('erase a key, then one that is not there', async () => {
  await go('Erase a key'); await box('SLN / CKR').fill('10'); await press('Erase key'); await says('erased the key at SLN 10');
  assert.ok(!radio.keys.has('1/10'));
  await press('Erase key'); await says('Item does not exist', 'bad');
});
await step('erase all keys asks first', async () => {
  await go('Erase all keys'); await press('Erase all keys'); await dialog('Cancel'); assert.ok(radio.keys.size > 0);
  await press('Erase all keys'); await shot('erase-all'); await dialog('Erase all keys'); await says('erased all its keys'); assert.equal(radio.keys.size, 0);
});
await step('fix DES parity', async () => {
  await go('Fix DES parity'); await box('Key').fill('0022446688AACCEE'); await press('Fix parity'); await says('Fixed');
  assert.equal(await box('Key').inputValue(), '0123456789ABCDEF');
});
await step('act as a radio: start, blocked elsewhere, stop', async () => {
  await go('Act as a radio'); await press('Start'); await says('Waiting for a key loader', 'busy');
  await go('Log'); await page.locator('dialog', { hasText: 'Stop that first' }).waitFor(); await dialog('OK');
  await press('Stop'); await says('0 keys arrived');
});
await step('the log hides keys', async () => {
  await go('Log');
  const text = await page.locator('.log').innerText();
  assert.match(text, /modify key command: 13 00 35 .* ·· ··/);
  const plain = text.replace(/[^0-9A-F]/g, '');
  assert.ok(!plain.includes(KEY.slice(0, 16)) && !plain.includes('00'.repeat(20)));
  await shot('log');
});
await step('unplugging', async () => {
  await page.evaluate(() => window.unplug());
  await page.locator('#shield-slot', { hasText: 'Not connected' }).waitFor();
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('#shield-slot', { hasText: firmware }).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.locator('#shield-slot', { hasText: 'Not connected' }).waitFor();
});
await step('wrong port: nothing answers', async () => {
  shield.running = false;
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('dialog', { hasText: isKfd100 ? "The KFD100 didn't answer" : 'nothing on it answered like a KFDshield' }).waitFor({ timeout: 15000 });
  await dialog('OK');
  await go('Log');
  assert.match(await page.locator('.log').innerText(), isKfd100 ? /Connecting to USB 2047:0A7C in .*It sent nothing\./s : /Connecting to USB 2341:0043 in .*It sent nothing\./s);
});
if (isKfd100) await step('no Arduino firmware for a KFD100', async () => {
  await go('Put firmware on an Arduino'); await press('Write firmware'); await dialog('Pick the port'); await says('Nothing was written', 'bad');
});
await step('nothing left the computer, and nothing can', async () => {
  await go('Help'); await shot('help');
  assert.deepEqual(problems, []);
  assert.deepEqual(requests, []);
  // A web server on this computer that would notice anything getting through.
  let hits = 0;
  const server = createServer((_, res) => { hits++; res.end(); }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const blocked = await page.evaluate(async (host) => {
    const tries = [() => fetch(`http://${host}/`, { mode: 'no-cors' }), () => new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = no; i.src = `http://${host}/x.png`; }),
      () => new Promise((ok, no) => { const s = new WebSocket(`ws://${host}/`); s.onopen = ok; s.onerror = no; })];
    let count = 0;
    for (const t of tries) { try { await t(); } catch { count++; } }
    navigator.sendBeacon(`http://${host}/beacon`, 'x');
    return count;
  }, `127.0.0.1:${server.address().port}`);
  await page.waitForTimeout(500);
  assert.equal(blocked, 3);
  assert.equal(hits, 0);
  server.close();
});
if (shots) {
  await page.emulateMedia({ colorScheme: 'dark' }); await go('Load a key'); await shot('dark');
  await page.emulateMedia({ colorScheme: 'light' }); await page.setViewportSize({ width: 420, height: 800 }); await shot('narrow');
}
console.log(`All passed in ${browser.browserType().name()} ${browser.version()}`);
await browser.close();
process.exit(0);
