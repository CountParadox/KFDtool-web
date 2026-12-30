// The screens. Each one is a function that builds its content.

import { hex, toHex, fromHex } from '../core/bytes.js';
import { algorithmName, fixDesParity, generateKey } from '../core/validate.js';
import { runEmulator } from '../core/emulator.js';
import { ask, confirmBox, field, h, numberPair, secretBox, table } from './dom.js';
import { keyFields, resolveType, slotFields, toLoad } from './keyform.js';
import { firmwareScreen } from './firmware.js';
import { log, logLines, onLog, state, withShield } from './state.js';
import { changePassword, closeFile, createFile, markDirty, openFile, saveFile } from './files.js';

const both = (n, width) => `${n} (0x${hex(n, width)})`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const heading = (title, text) => [h('h2', {}, title), text ? h('p', { class: 'lead' }, text) : null];

/** A place under the buttons that says how the last job went. */
function outcome() {
  const element = h('div', { class: 'outcome', role: 'status' });
  const show = (kind, text, extra = []) => element.replaceChildren(h('div', { class: `note ${kind}` }, h('p', {}, text), ...extra.map((t) => h('p', {}, t))));
  return {
    element,
    clear: () => element.replaceChildren(),
    busy: (text) => show('busy', text),
    good: (text, warnings) => show(warnings && warnings.length ? 'warn' : 'good', text, warnings),
    bad: (error) => show('bad', error.message || String(error)),
  };
}

/** Runs a job on the adapter, with its progress and result shown in `out`. */
async function run(out, what, job, done) {
  out.busy(`${what}…`);
  try {
    const { value, warnings } = await withShield(what, job, {
      progress: (n, total) => out.busy(total > 1 ? `${what}: ${n} of ${total} done…` : `${what}…`),
    });
    const text = done(value);
    if (text) out.good(text, warnings);
    else out.clear();
    return true;
  } catch (error) {
    out.bad(error);
    return false;
  }
}

const shieldButton = (label, onclick, kind = 'main') =>
  h('button', { type: 'button', class: kind, 'data-shield': true, onclick }, label);

/* ---- loading ---- */

function loadKey() {
  const fields = keyFields();
  const out = outcome();
  const load = async () => {
    let key;
    try { key = await fields.read(); } catch (error) { out.bad(error); return; }
    if (!key) return;
    await run(out, 'Loading the key', (r) => r.loadKeys([toLoad(key)]),
      () => `The radio accepted the key: SLN ${both(key.sln, 4)}, key ID ${both(key.keyId, 4)}, ${algorithmName(key.algorithmId)}.`);
  };
  return [...heading('Load a key', 'Sends one key to the radio. The key stays in this box until you leave the screen.'),
    ...fields.elements, h('div', { class: 'actions' }, shieldButton('Load key', load)), out.element];
}

function loadMany() {
  const start = heading('Load from key file', 'Sends the keys and groups you tick to the radio.');
  if (!state.file) return [...start, ...noFile()];
  const { keys, groups } = state.file.contents;
  if (!keys.length) return [...start, h('p', { class: 'empty' }, 'This key file has no keys yet. Add some under "Edit key file".')];
  const out = outcome();
  const boxes = new Map();
  const tick = (item, name, detail) => {
    const box = h('input', { type: 'checkbox', onchange: count });
    boxes.set(item, box);
    return h('label', { class: 'pick' }, box, h('span', {}, name), h('span', { class: 'hint' }, detail));
  };
  const chosen = () => {
    const ids = new Set(keys.filter((k) => boxes.get(k).checked).map((k) => k.id));
    groups.filter((g) => boxes.get(g).checked).forEach((g) => g.keys.forEach((id) => ids.add(id)));
    return keys.filter((k) => ids.has(k.id));
  };
  const keks = keys.filter((k) => resolveType(k.type, k.sln) && k.algorithmId === 0x84);
  const kek = h('select', {}, h('option', { value: '' }, 'None: send the keys as they are'),
    keks.map((k) => h('option', { value: k.id }, k.name)));
  const button = shieldButton('Load keys', async () => {
    const picked = chosen();
    const wrapping = keks.find((k) => String(k.id) === kek.value);
    let list;
    try {
      if (!picked.length) throw new Error('Tick at least one key or group');
      list = picked.map(toLoad);
    } catch (error) { out.bad(error); return; }
    await run(out, 'Loading keys', (r) => r.loadKeys(list, wrapping ? toLoad(wrapping) : null),
      (n) => `The radio accepted ${plural(n, 'key')}.`);
  });
  function count() { button.textContent = chosen().length ? `Load ${plural(chosen().length, 'key')}` : 'Load keys'; }
  return [...start,
    groups.length ? h('fieldset', {}, h('legend', {}, 'Groups'), groups.map((g) => tick(g, g.name, plural(g.keys.length, 'key')))) : null,
    h('fieldset', {}, h('legend', {}, 'Keys'), keys.map((k) => tick(k, k.name, `SLN ${k.sln}, ${algorithmName(k.algorithmId)}`))),
    field('Encrypt with KEK', kek, 'The radio must already hold this KEK. AES-256 KEKs from the key file are listed here.'),
    h('div', { class: 'actions' }, button), out.element];
}

/* ---- erasing ---- */

function eraseKey() {
  const fields = slotFields();
  const out = outcome();
  const erase = async () => {
    let slot;
    try { slot = fields.read(); } catch (error) { out.bad(error); return; }
    await run(out, 'Erasing the key', (r) => r.eraseKeys([{
      useActiveKeyset: slot.activeKeyset, keysetId: slot.keysetId, sln: slot.sln, isKek: resolveType(slot.type, slot.sln),
    }]), () => `The radio erased the key at SLN ${both(slot.sln, 4)}.`);
  };
  return [...heading('Erase a key', 'Removes one key from the radio.'), ...fields.elements,
    h('div', { class: 'actions' }, shieldButton('Erase key', erase, 'danger')), out.element];
}

function eraseAll() {
  const out = outcome();
  const erase = async () => {
    if (!(await confirmBox('Erase all keys?', "This removes every key from the radio. It can't be undone.", 'Erase all keys', 'danger'))) return;
    await run(out, 'Erasing all keys', (r) => r.eraseAllKeys(), () => 'The radio erased all its keys.');
  };
  return [...heading('Erase all keys', 'Removes every key from the radio at once.'),
    h('div', { class: 'actions' }, shieldButton('Erase all keys', erase, 'danger')), out.element];
}

/* ---- looking at the radio ---- */

function listKeys() {
  const out = outcome();
  const list = h('div');
  const read = () => {
    list.replaceChildren();
    return run(out, 'Reading the key list', (r) => r.listKeys(), (keys) => {
      list.replaceChildren(table(['Keyset', 'SLN / CKR', 'Key ID', 'Algorithm'],
        keys.map((k) => [String(k.keysetId), both(k.sln, 4), both(k.keyId, 4), `${algorithmName(k.algorithmId)} (0x${hex(k.algorithmId)})`]),
        'The radio has no keys.'));
      return keys.length ? `The radio has ${plural(keys.length, 'key')}.` : '';
    });
  };
  return [...heading('Keys in the radio', 'Shows which keys the radio holds. A radio never gives the keys themselves back.'),
    h('div', { class: 'actions' }, shieldButton('Read key list', read)), out.element, list];
}

function keysets() {
  const out = outcome();
  const list = h('div');
  const read = () => {
    list.replaceChildren();
    return run(out, 'Reading the keysets', (r) => r.listKeysets(), (sets) => {
      list.replaceChildren(table(['Keyset', 'Name', 'Type', 'Activation time'],
        sets.map((k) => [String(k.keysetId), k.name, k.type, k.activation || 'None']), 'The radio listed no keysets.'));
      return sets.length ? `The radio has ${plural(sets.length, 'keyset')}.` : '';
    });
  };
  const from = numberPair({ digits: 2 });
  const to = numberPair({ digits: 2 });
  const change = () => run(out, 'Changing the active keyset', (r) => r.activateKeyset(from.get(), to.get()),
    (c) => `Keyset ${c.activated} is active, and keyset ${c.superseded} is retired.`);
  return [...heading('Keysets', 'Shows the keysets in the radio, and changes which one is active.'),
    h('div', { class: 'actions' }, shieldButton('Read keysets', read)), list,
    h('h3', {}, 'Change the active keyset'), field('Retire keyset', from.element), field('Activate keyset', to.element),
    h('div', { class: 'actions' }, shieldButton('Change keyset', change)), out.element];
}

const GROUP_RSI = 9999999;
const MAX_RSI = 16777214;

function rsis() {
  const out = outcome();
  const list = h('div');
  const show = (items) => list.replaceChildren(table(['RSI', 'Kind', 'Message number', ''], items.map((i) => [
    both(i.rsi, 6), i.rsi > GROUP_RSI ? 'Group' : 'Individual', both(i.messageNumber, 4),
    h('div', { class: 'row-actions' }, shieldButton('Change', () => edit(i), 'plain'), shieldButton('Delete', () => remove(i), 'plain')),
  ]), 'The radio listed no RSIs.'));
  const read = () => run(out, 'Reading the RSIs', (r) => r.listRsis(), (items) => { show(items); return ''; });
  const apply = (what, oldRsi, newRsi, mn, text) => run(out, what, async (r) => {
    await r.changeRsi(oldRsi, newRsi, mn);
    return r.listRsis();
  }, (items) => { show(items); return text; });

  async function edit(item) {
    const rsi = numberPair({ value: item ? item.rsi : null, digits: 6 });
    const mn = numberPair({ value: item ? item.messageNumber : 0 });
    const ok = await ask({
      title: item ? `Change RSI ${item.rsi}` : 'Add an RSI',
      body: [field('New RSI', rsi.element, `1 to ${GROUP_RSI - 1} for a single radio, ${GROUP_RSI + 1} to ${MAX_RSI} for a group`), field('Message number', mn.element)],
      buttons: [['Cancel', null, 'plain'], [item ? 'Change' : 'Add', true, 'main']],
      check() {
        const v = rsi.get();
        if (!(v >= 1 && v <= MAX_RSI) || v === GROUP_RSI) return `RSI must be from 1 to ${MAX_RSI}, and not ${GROUP_RSI}`;
        if (item && (item.rsi > GROUP_RSI) !== (v > GROUP_RSI)) return "An individual RSI can't become a group RSI, or the other way round";
        if (!(mn.get() >= 0 && mn.get() <= 65535)) return 'Message number must be from 0 to 65535';
        return '';
      },
    });
    if (ok) await apply(item ? 'Changing the RSI' : 'Adding the RSI', item ? item.rsi : 0, rsi.get(), mn.get(), `The radio accepted RSI ${rsi.get()}.`);
  }
  async function remove(item) {
    if (await confirmBox(`Delete RSI ${item.rsi}?`, 'The radio will no longer answer to it for over-the-air rekeying.', 'Delete', 'danger')) {
      await apply('Deleting the RSI', item.rsi, 0, item.messageNumber, `The radio deleted RSI ${item.rsi}.`);
    }
  }
  return [...heading('RSI configuration', "The radio's addresses for over-the-air rekeying."),
    h('div', { class: 'actions' }, shieldButton('Read RSIs', read), shieldButton('Add an RSI', () => edit(null), 'plain')), out.element, list];
}

function kmf() {
  const out = outcome();
  const rsi = numberPair({ digits: 6 });
  const mnp = numberPair();
  const read = () => run(out, 'Reading the KMF settings', async (r) => [await r.readKmfRsi(), await r.readMnp()],
    ([a, b]) => { rsi.set(a); mnp.set(b); return 'These are the settings in the radio.'; });
  const save = async () => {
    if (!(rsi.get() >= 1 && rsi.get() <= 9999999)) { out.bad('KMF RSI must be from 1 to 9999999'); return; }
    if (!(mnp.get() >= 0 && mnp.get() <= 65535)) { out.bad('Message number period must be from 0 to 65535'); return; }
    await run(out, 'Setting the KMF', (r) => r.loadKmfConfig(rsi.get(), mnp.get()),
      (c) => `The radio accepted the settings (RSI ${c.rsi}, message number ${c.messageNumber}).`);
  };
  return [...heading('KMF configuration', 'The key management facility that the radio takes over-the-air rekeying from.'),
    field('KMF RSI', rsi.element), field('Message number period', mnp.element),
    h('div', { class: 'actions' }, shieldButton('Read from radio', read, 'plain'), shieldButton('Write to radio', save)), out.element];
}

/* ---- key file ---- */

const noFile = () => [h('p', { class: 'empty' }, 'No key file is open.'),
  h('div', { class: 'actions' }, h('button', { type: 'button', class: 'main', onclick: () => attempt(openFile) }, 'Open key file'),
    h('button', { type: 'button', class: 'plain', onclick: () => attempt(createFile) }, 'New key file'))];

export async function attempt(action) {
  try { return await action(); } catch (error) {
    log(error.message);
    await ask({ title: "That didn't work", body: h('p', {}, error.message), buttons: [['OK', true, 'main']] });
    return false;
  }
}

function uniqueName(items, item, name) {
  if (!name) throw new Error('Enter a name');
  if (items.some((other) => other !== item && other.name === name)) throw new Error('Another one already has that name');
  return name;
}

function editFile() {
  const start = heading('Edit key file', 'Key files (.ekc) are encrypted, and the Windows KFDtool can open them too.');
  if (!state.file) return [...start, ...noFile()];
  const { contents } = state.file;
  const editor = h('section', { class: 'editor' });
  const list = h('div', { class: 'items' });
  let selected = null;

  const row = (item, detail) => h('button', {
    type: 'button', class: `item${item === selected ? ' on' : ''}`, 'aria-pressed': String(item === selected),
    onclick: () => { selected = item; draw(); },
  }, h('span', {}, item.name), h('span', { class: 'hint' }, detail));

  function draw() {
    list.replaceChildren(
      h('h3', {}, 'Keys'), ...contents.keys.map((k) => row(k, `SLN ${k.sln}, ${algorithmName(k.algorithmId)}`)),
      h('button', { type: 'button', class: 'plain', onclick: addKey }, 'Add a key'),
      h('h3', {}, 'Groups'), ...contents.groups.map((g) => row(g, plural(g.keys.length, 'key'))),
      h('button', { type: 'button', class: 'plain', onclick: addGroup }, 'Add a group'));
    editor.replaceChildren(...(selected ? editItem(selected) : [h('p', { class: 'empty' }, 'Pick a key or group to change it.')]).filter(Boolean));
  }
  function addKey() {
    const n = contents.nextKeyNumber++;
    selected = { id: n, name: `Key ${n}`, activeKeyset: true, keysetId: 1, sln: 1, type: 'auto', keyId: 1, algorithmId: 0x84, key: toHex(generateKey(0x84)) };
    contents.keys.push(selected);
    markDirty(); draw();
  }
  function addGroup() {
    const n = contents.nextGroupNumber++;
    selected = { id: n, name: `Group ${n}`, keys: [] };
    contents.groups.push(selected);
    markDirty(); draw();
  }
  function move(items, item, by) {
    const at = items.indexOf(item);
    if (at + by < 0 || at + by >= items.length) return;
    items.splice(at, 1);
    items.splice(at + by, 0, item);
    markDirty(); draw();
  }
  async function remove(items, item) {
    if (!(await confirmBox(`Delete ${item.name}?`, "It's gone from the file for good once you save.", 'Delete', 'danger'))) return;
    items.splice(items.indexOf(item), 1);
    if (items === contents.keys) contents.groups.forEach((g) => { g.keys = g.keys.filter((id) => id !== item.id); });
    selected = null;
    markDirty(); draw();
  }
  function editItem(item) {
    const isKey = contents.keys.includes(item);
    const items = isKey ? contents.keys : contents.groups;
    const out = outcome();
    const name = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', value: item.name });
    let body;
    let read;
    if (isKey) {
      const fields = keyFields();
      fields.set(item);
      body = fields.elements;
      read = () => fields.read();
    } else {
      const boxes = contents.keys.map((k) => [k.id, h('input', { type: 'checkbox', checked: item.keys.includes(k.id) }), k.name]);
      body = [h('fieldset', {}, h('legend', {}, 'Keys in this group'), boxes.length
        ? boxes.map(([, box, label]) => h('label', { class: 'pick' }, box, h('span', {}, label))) : h('p', { class: 'empty' }, 'The file has no keys yet.'))];
      read = async () => ({ keys: boxes.filter(([, box]) => box.checked).map(([id]) => id) });
    }
    const apply = async () => {
      try {
        const newName = uniqueName(items, item, name.value.trim());
        const values = await read();
        if (!values) return;
        Object.assign(item, values, { name: newName });
        markDirty(); draw();
        editor.querySelector('.outcome').replaceChildren(h('div', { class: 'note good' }, h('p', {}, 'Changed. Save the key file to keep it.')));
      } catch (error) { out.bad(error); }
    };
    return [field('Name', name), ...body,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'main', onclick: apply }, 'Apply'),
        h('button', { type: 'button', class: 'plain', onclick: () => move(items, item, -1) }, 'Move up'),
        h('button', { type: 'button', class: 'plain', onclick: () => move(items, item, 1) }, 'Move down'),
        h('button', { type: 'button', class: 'danger', onclick: () => remove(items, item) }, 'Delete')), out.element];
  }
  draw();
  const fileButton = (label, action, kind = 'plain') => h('button', { type: 'button', class: kind, onclick: () => attempt(action) }, label);
  return [...start, h('div', { class: 'actions' }, fileButton('Save', saveFile, 'main'), fileButton('Save as', () => saveFile({ asNew: true })),
    fileButton('Change password', changePassword), fileButton('Close', closeFile)), h('div', { class: 'split' }, list, editor)];
}

/* ---- tools ---- */

function checkShield() {
  const out = outcome();
  const details = h('div');
  const detect = () => run(out, 'Looking for a radio', (r) => r.detect(),
    (kind) => (kind === 'kvl' ? 'A key loader answered.' : 'The radio answered. You can load keys.'));
  const test = async () => {
    if (!(await confirmBox('Unplug the radio first', 'The self test needs the adapter on its own, with no radio attached.', "It's unplugged"))) return;
    await run(out, 'Testing the adapter', async (_, adapter) => {
      await adapter.prepare();
      const fault = await adapter.selfTest();
      if (fault) throw new Error(`The self test found a fault: ${fault}`);
    }, () => 'The adapter passed its self test.');
  };
  const info = () => run(out, 'Reading the adapter', async (_, adapter) => { await adapter.prepare(); return adapter.readInfo(); }, (i) => {
    details.replaceChildren(h('dl', {}, [['Firmware', i.firmware], ['Protocol', i.protocol], ['Model', i.model],
      ['Hardware revision', i.hardware], ['Serial number', i.serial], ['Unique ID', i.uniqueId]].map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
    return '';
  });
  return [...heading('Check adapter and radio', 'Start here with new hardware: detect the radio before you load a key.'),
    h('div', { class: 'actions' }, shieldButton('Detect radio', detect), shieldButton('Self test', test, 'plain'), shieldButton('Adapter details', info, 'plain')),
    out.element, details];
}

let emulator = null;
export const emulatorRunning = () => emulator !== null;

function actAsRadio() {
  const out = outcome();
  const keys = [];
  const showKeys = h('input', { type: 'checkbox', onchange: () => draw() });
  const list = h('div');
  const stop = h('button', { type: 'button', class: 'plain', disabled: true, onclick: () => emulator.abort() }, 'Stop');
  const draw = () => list.replaceChildren(table(['Keyset', 'SLN / CKR', 'Key ID', 'Algorithm', 'Key'], keys.map((k) => [
    String(k.keysetId), both(k.sln, 4), both(k.keyId, 4), algorithmName(k.algorithmId),
    h('code', {}, k.erase ? 'Erase' : showKeys.checked ? toHex(k.key) : '•'.repeat(12))]), 'No keys have arrived yet.'));
  const start = async () => {
    keys.length = 0; draw();
    emulator = new AbortController();
    stop.disabled = false;
    out.busy('Waiting for a key loader. Connect it to the adapter and load keys as if this were a radio.');
    try {
      await withShield('Acting as a radio', (_, adapter) => runEmulator(adapter, { signal: emulator.signal, log, onKey: (k) => { keys.push(k); draw(); } }));
      out.good(`Stopped. ${plural(keys.length, 'key')} arrived.`);
    } catch (error) { out.bad(error); } finally { emulator = null; stop.disabled = true; }
  };
  draw();
  return [...heading('Act as a radio', 'Receives keys from another key loader, such as a KVL, and shows them.'),
    h('div', { class: 'actions' }, shieldButton('Start', start), stop, h('label', { class: 'check' }, showKeys, 'Show keys')), out.element, list];
}

function desParity() {
  const secret = secretBox({ placeholder: '16 hex digits' });
  const out = outcome();
  const fix = () => {
    try {
      const key = fromHex(secret.input.value);
      if (!key.length || key.length % 8) throw new Error('A DES key has 8 bytes, which is 16 hex digits');
      const fixed = toHex(fixDesParity(key));
      const same = fixed === toHex(key);
      secret.input.value = fixed;
      out.good(same ? 'The parity was already right.' : 'Fixed. Copy the key from the box.');
    } catch (error) { out.bad(error); }
  };
  return [...heading('Fix DES parity', 'Corrects the parity bit in each byte of a DES key.'),
    field('Key', h('div', { class: 'inline' }, secret.input, secret.toggle)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'main', onclick: fix }, 'Fix parity')), out.element];
}

function showLog() {
  const text = h('pre', { class: 'log', tabindex: '0', 'aria-label': 'Log' });
  const draw = () => { text.textContent = logLines.join('\n') || 'Nothing yet.'; text.scrollTop = text.scrollHeight; };
  const stop = onLog(() => (text.isConnected ? draw() : stop()));
  const copied = h('span', { class: 'hint', role: 'status' });
  const copy = async () => {
    try { await navigator.clipboard.writeText(logLines.join('\n')); copied.textContent = 'Copied'; } catch { copied.textContent = "Couldn't copy. Select the text instead."; }
  };
  draw();
  requestAnimationFrame(draw);
  return [...heading('Log', 'Every message to and from the radio, for finding faults. Key bytes are always hidden, but key IDs, SLNs and RSIs are not.'),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'main', onclick: copy }, 'Copy log'),
      h('button', { type: 'button', class: 'plain', onclick: () => { logLines.length = 0; draw(); } }, 'Clear'), copied), text];
}

function about() {
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noreferrer noopener' }, text);
  return [...heading('Help'),
    h('h3', {}, 'First test'),
    h('p', {}, 'For a KFDshield or an original KFD100. Steps 1 to 5 load and change nothing in the radio.'),
    h('ol', {}, h('li', {}, 'Close the Windows KFDtool if it\'s open. Plug in the adapter with no radio attached. A KFD100 works as it is. An Arduino with no KFD-AVR firmware yet needs "Put firmware on an Arduino" first.'),
      h('li', {}, 'Press Connect at the top and pick the adapter\'s port. An Arduino restarts, so give it a few seconds.'),
      h('li', {}, 'Open "Check adapter and radio". Press Adapter details, then Self test. A KFD100 should show firmware 1.3.0.'),
      h('li', {}, 'Attach the radio with its keyload cable, switch it on and press Detect radio.'),
      h('li', {}, 'Open "Keys in the radio" and press Read key list.'),
      h('li', {}, 'Only on a radio you can afford to have erased: open "Load a key", choose an SLN that isn\'t in the list, press Generate, then Load key. Read the key list again to see it there, then erase it with "Erase a key".')),
    h('h3', {}, 'If a step fails'),
    h('p', {}, 'Stop there. Open the Log screen, press Copy log and send all of it to whoever is helping you, with the step you were on, the radio model and what the page said. Do this before you close or reload the page, because that empties the log. It never holds key bytes, but it does show key IDs, SLNs and RSIs.'),
    h('h3', {}, "If the radio doesn't answer"),
    h('p', {}, "Check that it's switched on and that the keyload adapter is firmly attached. On a KFDshield's 3.5 mm jack the tip is data, the ring is sense and the sleeve is ground. The Log screen shows how far it got."),
    h('h3', {}, 'Your keys'),
    h('p', {}, "This page is one file that runs on your computer. It tells the browser to block everything it could send over the network. Keys are only kept in the key file you save. Closing the page forgets everything else."),
    h('h3', {}, 'What the Windows app has and this doesn\'t'),
    h('ul', {}, h('li', {}, 'Loading over IP (DLI), because browsers can\'t send UDP'),
      h('li', {}, 'Firmware updates for the KFD100. Use the Windows app if yours is older than 1.3.0'),
      h('li', {}, 'Exports to Elite (7-Zip) and Harris DKF files')),
    h('h3', {}, 'Where it comes from'),
    h('p', {}, 'A browser version of ', link('https://github.com/omahacommsys/KFDtool', 'KFD-AVR'), ', the KFDtool fork for Arduino, version 1.8.8. It isn\'t made or endorsed by the KFDtool authors.'),
    h('details', {}, h('summary', {}, 'Licence'), h('pre', { class: 'licence' }, __LICENCE__))];
}

export const SCREENS = [
  { group: 'Load', id: 'load', title: 'Load a key', build: loadKey },
  { group: 'Load', id: 'load-file', title: 'Load from key file', build: loadMany, usesFile: true },
  { group: 'Radio', id: 'keys', title: 'Keys in the radio', build: listKeys },
  { group: 'Radio', id: 'keysets', title: 'Keysets', build: keysets },
  { group: 'Radio', id: 'rsi', title: 'RSI configuration', build: rsis },
  { group: 'Radio', id: 'kmf', title: 'KMF configuration', build: kmf },
  { group: 'Erase', id: 'erase', title: 'Erase a key', build: eraseKey },
  { group: 'Erase', id: 'erase-all', title: 'Erase all keys', build: eraseAll },
  { group: 'Tools', id: 'check', title: 'Check adapter and radio', build: checkShield },
  { group: 'Tools', id: 'firmware', title: 'Put firmware on an Arduino', build: () => firmwareScreen(outcome) },
  { group: 'Tools', id: 'file', title: 'Edit key file', build: editFile, usesFile: true },
  { group: 'Tools', id: 'emulator', title: 'Act as a radio', build: actAsRadio },
  { group: 'Tools', id: 'parity', title: 'Fix DES parity', build: desParity },
  { group: 'Tools', id: 'log', title: 'Log', build: showLog },
  { group: 'Tools', id: 'help', title: 'Help', build: about },
];
