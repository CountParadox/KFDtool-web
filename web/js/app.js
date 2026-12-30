import { FRAMING, SerialStream, connect } from './adapter.js';
import { hex, hex2, fromHex } from './bytes.js';
import { emptyContainer, isKek, openContainer, saveContainer, toLoadable } from './container.js';
import { ALGORITHMS, algorithmName, generateKey, validateKey } from './keys.js';
import { detectRadio, eraseAllKeys, eraseKeys, loadKeys, viewKeys } from './rekey.js';

const $ = (id) => document.getElementById(id);
const demo = new URLSearchParams(location.search).has('demo');

let container = emptyContainer();
let isOpen = false;
let fileName = '';
let dirty = false;
let selected = new Set();
let adapter = null;
let busy = false;

// ---- messages and dialogs ----

function say(text, kind = '') {
  $('message').textContent = text;
  $('message').className = kind;
  $('message').hidden = !text;
}

// Shows a dialog. submit() runs on OK; it returns the result, or throws to show
// an error and keep the dialog open. Resolves to null on cancel.
function ask(dialog, submit) {
  return new Promise((resolve) => {
    const form = dialog.querySelector('form');
    const error = dialog.querySelector('.error');
    let result = null;
    let working = false;
    const showError = (text) => {
      if (!error) return;
      error.textContent = text;
      error.hidden = !text;
    };
    showError('');
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (working) return;
      working = true;
      try {
        result = await submit();
        dialog.close();
      } catch (e) {
        showError(e.message);
      } finally {
        working = false;
      }
    };
    dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
    dialog.onclose = () => {
      for (const input of dialog.querySelectorAll('input')) input.value = '';
      resolve(result);
    };
    dialog.showModal();
  });
}

async function confirmAction(title, text, ok, danger = false) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = ok;
  $('confirm-ok').className = danger ? 'danger' : 'primary';
  return (await ask($('confirm-dialog'), () => true)) === true;
}

function askPassword({ title, text, ok, again, use }) {
  $('password-title').textContent = title;
  $('password-text').textContent = text;
  $('password-ok').textContent = ok;
  $('password-again-label').hidden = !again;
  return ask($('password-dialog'), () => {
    const password = $('password').value;
    if (!password) throw new Error('Enter a password');
    if (again && password !== $('password-again').value) throw new Error('The passwords do not match');
    return use(password);
  });
}

// Runs one task at a time, and reports how it went.
async function run(progress, task) {
  if (busy) return;
  busy = true;
  refreshButtons();
  say(progress);
  try {
    const done = await task();
    say(done ?? '', 'ok');
  } catch (e) {
    say(e.message, 'error');
  } finally {
    busy = false;
    refreshButtons();
  }
}

function refreshButtons() {
  for (const b of document.querySelectorAll('[data-needs-adapter]')) b.disabled = !adapter || busy;
  $('load').disabled = !adapter || busy || selected.size === 0;
  $('load').textContent = selected.size
    ? `Load ${selected.size} selected ${selected.size === 1 ? 'key' : 'keys'}` : 'Load selected keys';
  $('connect').textContent = adapter ? 'Disconnect' : 'Connect adapter';
  $('connect').disabled = busy || (!demo && !('serial' in navigator));
  $('save').disabled = busy || container.keys.length === 0;
  $('close').disabled = busy || !isOpen;
  $('open').disabled = busy;
  $('add').disabled = busy;
}

// ---- keys ----

function cell(row, text, className = '') {
  const td = row.insertCell();
  td.textContent = text;
  td.className = className;
  return td;
}

function button(text, label, onclick, className = 'small') {
  const b = document.createElement('button');
  b.textContent = text;
  b.className = className;
  b.setAttribute('aria-label', label);
  b.onclick = onclick;
  return b;
}

const keyIdText = (id) => `${id} (0x${hex2(id >> 8)}${hex2(id & 0xff)})`;

function renderKeys() {
  const has = container.keys.length > 0;
  $('keys-empty').hidden = has;
  $('keys-list').hidden = !has;
  $('file-name').textContent = isOpen ? `${fileName || 'New container'}${dirty ? ' (not saved)' : ''}` : '';
  $('key-rows').replaceChildren();
  for (const k of container.keys) {
    const row = $('key-rows').insertRow();
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = selected.has(k.id);
    box.setAttribute('aria-label', `Select ${k.name}`);
    box.onchange = () => {
      if (box.checked) selected.add(k.id);
      else selected.delete(k.id);
      refreshSelection();
    };
    row.insertCell().append(box);
    cell(row, k.name, 'name');
    cell(row, k.sln);
    cell(row, keyIdText(k.keyId));
    cell(row, algorithmName(k.algorithmId));
    cell(row, k.activeKeyset ? 'Active' : k.keysetId);
    cell(row, isKek(k) ? 'KEK' : 'TEK');
    cell(row, '', 'row-actions').append(
      button('Edit', `Edit ${k.name}`, () => editKey(k)),
      button('Delete', `Delete ${k.name}`, () => deleteKey(k)),
    );
  }

  $('group').replaceChildren(new Option('Choose…', ''), ...container.groups.map((g) => new Option(g.name, g.id)));
  $('group-label').hidden = container.groups.length === 0;
  const chosen = $('kek').value;
  const keks = container.keys.filter((k) => isKek(k) && k.algorithmId === 0x84);
  $('kek').replaceChildren(new Option('Nothing (clear keyload)', ''), ...keks.map((k) => new Option(k.name, k.id)));
  $('kek').value = keks.some((k) => String(k.id) === chosen) ? chosen : '';
  $('kek-label').hidden = keks.length === 0;
  refreshSelection();
}

function refreshSelection() {
  const all = container.keys.length;
  $('select-all').checked = all > 0 && selected.size === all;
  $('select-all').indeterminate = selected.size > 0 && selected.size < all;
  refreshButtons();
}

function setContainer(next, name, open) {
  container = next;
  fileName = name;
  isOpen = open;
  dirty = false;
  selected = new Set();
  renderKeys();
}

const mayDiscard = async () =>
  !dirty || confirmAction('Discard unsaved changes?', 'Keys you added or changed since the last save will be lost.', 'Discard', true);

function parseNumber(text, name) {
  const t = text.trim();
  if (!/^(\d+|0x[0-9a-f]+)$/i.test(t)) throw new Error(`${name} must be a whole number`);
  return Number(t);
}

async function editKey(existing) {
  $('key-title').textContent = existing ? 'Edit key' : 'Add key';
  const k = existing ?? { name: '', sln: '', keyId: '', algorithmId: 0x84, type: 'auto', activeKeyset: true, keysetId: 1, key: '' };
  const algorithms = ALGORITHMS.map((a) => new Option(a.name, a.id));
  if (!ALGORITHMS.some((a) => a.id === k.algorithmId)) algorithms.push(new Option(algorithmName(k.algorithmId), k.algorithmId));
  $('k-alg').replaceChildren(...algorithms);
  $('k-name').value = k.name;
  $('k-sln').value = k.sln;
  $('k-id').value = k.keyId;
  $('k-alg').value = k.algorithmId;
  $('k-type').value = k.type;
  $('k-active').value = k.activeKeyset ? 'yes' : 'no';
  $('k-keyset').value = k.keysetId;
  $('k-key').value = k.key;
  showKey(false);
  refreshEditor();

  let accepted = null;
  const saved = await ask($('key-dialog'), async () => {
    const name = $('k-name').value.trim();
    if (!name) throw new Error('Enter a name');
    if (/[\x00-\x1f\ufffe\uffff]/.test(name) || !name.isWellFormed()) throw new Error('The name has characters that cannot be saved');
    if (container.keys.some((o) => o !== existing && o.name === name)) throw new Error('Another key already has this name');
    const activeKeyset = $('k-active').value === 'yes';
    const key = {
      name,
      activeKeyset,
      keysetId: activeKeyset ? 1 : parseNumber($('k-keyset').value, 'Keyset number'),
      sln: parseNumber($('k-sln').value, 'SLN/CKR'),
      type: $('k-type').value,
      keyId: parseNumber($('k-id').value, 'Key ID'),
      algorithmId: Number($('k-alg').value),
      key: hex(fromHex($('k-key').value)),
    };
    const check = validateKey(toLoadable(key));
    if (check.level === 'error') throw new Error(check.message);
    // A second press accepts a warning, as long as nothing changed.
    const state = JSON.stringify(key);
    if (check.level === 'warning' && accepted !== state) {
      accepted = state;
      throw new Error(`${check.message}. Choose Save key again to keep it anyway.`);
    }
    return key;
  });
  if (!saved) return;
  if (existing) {
    Object.assign(existing, saved);
  } else {
    const id = Math.max(container.nextKeyNumber, ...container.keys.map((o) => o.id + 1));
    container.keys.push({ id, ...saved });
    container.nextKeyNumber = id + 1;
    selected.add(id);
  }
  isOpen = true;
  dirty = true;
  renderKeys();
  say('');
}

function showKey(show) {
  $('k-key').type = show ? 'text' : 'password';
  $('k-show').textContent = show ? 'Hide' : 'Show';
  $('k-show').setAttribute('aria-pressed', show);
}

function refreshEditor() {
  $('k-keyset-label').hidden = $('k-active').value === 'yes';
  $('k-generate').disabled = !ALGORITHMS.some((a) => a.id === Number($('k-alg').value));
}

async function deleteKey(k) {
  if (!await confirmAction(`Delete ${k.name}?`, 'This removes it from the container, not from any radio.', 'Delete key', true)) return;
  container.keys = container.keys.filter((o) => o !== k);
  for (const g of container.groups) g.keys = g.keys.filter((id) => id !== k.id);
  selected.delete(k.id);
  dirty = true;
  renderKeys();
}

async function openFile(file) {
  if (!file || !await mayDiscard()) return;
  if (file.size > 16 * 1024 * 1024) return say('That file is too large to be a key container', 'error');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const opened = await askPassword({
    title: 'Open container', text: file.name, ok: 'Open', again: false,
    use: (password) => openContainer(bytes, password),
  });
  if (!opened) return;
  setContainer(opened, file.name, true);
  say(`Opened ${opened.keys.length} ${opened.keys.length === 1 ? 'key' : 'keys'}`, 'ok');
}

async function save() {
  const bytes = await askPassword({
    title: 'Save container', ok: 'Save', again: true,
    text: 'The file opens here and in the desktop app. Use at least 16 characters. A lost password cannot be recovered.',
    use: (password) => {
      if (password.length < 16) throw new Error('Use at least 16 characters');
      return saveContainer(container, password);
    },
  });
  if (!bytes) return;
  fileName = fileName || 'keys.ekc';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  dirty = false;
  renderKeys();
  say('Container saved to your downloads', 'ok');
}

async function load() {
  const chosen = container.keys.filter((k) => selected.has(k.id));
  const kek = container.keys.find((k) => String(k.id) === $('kek').value);
  const loadable = chosen.map(toLoadable);
  const problems = [];
  for (const [i, k] of loadable.entries()) {
    const check = validateKey(k);
    if (check.level === 'error') return say(`${chosen[i].name}: ${check.message}`, 'error');
    if (check.level === 'warning') problems.push(`${chosen[i].name}: ${check.message}`);
  }
  const slots = loadable.map((k) => `${k.useActiveKeyset ? 'active' : k.keysetId}/${k.sln}/${k.isKek}`);
  if (new Set(slots).size !== slots.length) {
    return say('Two of the selected keys use the same SLN/CKR and keyset, so one would replace the other', 'error');
  }
  if (problems.length && !await confirmAction('Load these keys anyway?', problems.join('\n'), 'Load keys')) return;
  await run('Loading keys. Keep the radio connected…', async () => {
    await loadKeys(adapter, loadable, kek ? toLoadable(kek) : null);
    return `Loaded ${loadable.length} ${loadable.length === 1 ? 'key' : 'keys'} into the radio`;
  });
}

// ---- radio ----

function renderRadio(keys) {
  $('radio-list').hidden = keys.length === 0;
  $('radio-rows').replaceChildren();
  for (const k of keys) {
    const row = $('radio-rows').insertRow();
    cell(row, k.sln);
    cell(row, keyIdText(k.keyId));
    cell(row, algorithmName(k.algorithmId));
    cell(row, k.keysetId);
    const erase = button('Erase', `Erase SLN ${k.sln} from keyset ${k.keysetId}`, () => eraseOne(k), 'small danger');
    erase.dataset.needsAdapter = '';
    cell(row, '', 'row-actions').append(erase);
  }
}

async function refreshRadio() {
  const keys = await viewKeys(adapter);
  renderRadio(keys);
  return keys.length ? `The radio holds ${keys.length} ${keys.length === 1 ? 'key' : 'keys'}` : 'The radio holds no keys';
}

async function eraseOne(k) {
  if (!await confirmAction('Erase this key from the radio?', `SLN/CKR ${k.sln}, key ID ${keyIdText(k.keyId)}, keyset ${k.keysetId}. This can't be undone.`, 'Erase key', true)) return;
  await run('Erasing key…', async () => {
    await eraseKeys(adapter, [{ useActiveKeyset: false, keysetId: k.keysetId, sln: k.sln, isKek: k.sln >= 61440 }]);
    return `Key erased. ${await refreshRadio()}`;
  });
}

async function eraseAll() {
  if (!await confirmAction('Erase every key in the radio?', "The radio will lose all its encryption keys. This can't be undone.", 'Erase all keys', true)) return;
  await run('Erasing all keys…', async () => {
    await eraseAllKeys(adapter);
    renderRadio([]);
    return 'All keys were erased from the radio';
  });
}

// ---- adapter ----

function setAdapter(next, info) {
  adapter = next;
  $('connection').classList.toggle('connected', !!next);
  $('connection-text').textContent = next ? `${info.model} connected, firmware ${info.firmware}` : 'No adapter connected';
  $('adapter-info').hidden = !next;
  $('adapter-info').replaceChildren();
  if (next) {
    const facts = { Model: info.model, Firmware: info.firmware, 'Protocol version': info.protocol, 'Unique ID': info.uniqueId || 'None', 'Serial number': info.serial || 'None' };
    for (const [name, text] of Object.entries(facts)) {
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = name;
      dd.textContent = text;
      $('adapter-info').append(dt, dd);
    }
  } else {
    renderRadio([]);
  }
  refreshButtons();
}

async function toggleConnection() {
  if (adapter) {
    return run('Disconnecting…', async () => {
      const old = adapter;
      setAdapter(null);
      await old.close();
      return 'Adapter disconnected';
    });
  }
  let port;
  if (!demo) {
    try {
      port = await navigator.serial.requestPort();
    } catch (e) {
      if (e.name !== 'NotFoundError') say(e.message, 'error');
      return undefined; // the person closed the port list
    }
  }
  return run('Connecting. This can take a few seconds…', async () => {
    let stream;
    let kfd100 = $('adapter-type').value === 'kfdtool';
    if (demo) {
      const { SimulatedRadio } = await import('./simulator.js');
      stream = new SimulatedRadio();
      kfd100 = false;
    } else {
      // The original KFDtool uses a Texas Instruments USB vendor ID
      if ($('adapter-type').value === 'auto') kfd100 = port.getInfo().usbVendorId === 0x2047;
      try {
        stream = await SerialStream.open(port);
      } catch {
        throw new Error("Couldn't open that port. Close any other program using the adapter, then try again");
      }
    }
    const found = await connect(stream, [kfd100 ? FRAMING.kfdtool : FRAMING.avr]);
    const failAll = stream.onClose;
    stream.onClose = () => {
      failAll();
      if (adapter !== found.adapter) return;
      setAdapter(null);
      if (!busy) say('The adapter was disconnected', 'error');
      stream.close();
    };
    setAdapter(found.adapter, found.info);
    return `Connected to ${found.info.model}`;
  });
}

// ---- wiring ----

const tabs = [...document.querySelectorAll('[role=tab]')];
function showTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (!busy) say('');
}
for (const [i, t] of tabs.entries()) {
  t.onclick = () => showTab(t);
  t.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    showTab(next);
    next.focus();
  };
}

$('connect').onclick = toggleConnection;
$('open').onclick = () => $('file').click();
$('file').onchange = async () => {
  const [file] = $('file').files;
  await openFile(file);
  $('file').value = '';
};
$('add').onclick = () => editKey(null);
$('save').onclick = save;
$('close').onclick = async () => {
  if (await mayDiscard()) {
    setContainer(emptyContainer(), '', false);
    say('');
  }
};
$('select-all').onchange = () => {
  selected = new Set($('select-all').checked ? container.keys.map((k) => k.id) : []);
  renderKeys();
};
$('group').onchange = () => {
  const group = container.groups.find((g) => String(g.id) === $('group').value);
  if (!group) return;
  selected = new Set(container.keys.filter((k) => group.keys.includes(k.id)).map((k) => k.id));
  renderKeys();
  $('group').value = group.id;
};
$('load').onclick = load;
$('k-active').onchange = refreshEditor;
$('k-alg').onchange = refreshEditor;
$('k-show').onclick = () => showKey($('k-key').type === 'password');
$('k-generate').onclick = () => { $('k-key').value = hex(generateKey(Number($('k-alg').value))); };
$('detect').onclick = () => run('Checking…', async () =>
  ((await detectRadio(adapter)) === 'radio' ? 'Radio found and ready for keyloading' : 'Found another keyloader, not a radio'));
$('view').onclick = () => run('Reading keys…', refreshRadio);
$('erase-all').onclick = eraseAll;
$('self-test').onclick = async () => {
  if (!await confirmAction('Is the radio unplugged?', 'The self-test needs the radio disconnected from the adapter.', 'Run self-test')) return;
  await run('Testing…', async () => {
    const fault = await adapter.selfTest();
    if (fault) throw new Error(`Self-test: ${fault}`);
    return 'Self-test passed';
  });
};
window.addEventListener('beforeunload', (e) => {
  if (dirty || busy) e.preventDefault();
});

if (window.top !== window.self) {
  document.body.textContent = 'KFDtool Web cannot be used inside another page.';
} else {
  $('demo-banner').hidden = !demo;
  $('demo-link').hidden = demo;
  $('unsupported').hidden = demo || 'serial' in navigator;
  renderKeys();
  if (location.protocol === 'https:') navigator.serviceWorker?.register('sw.js');
}
