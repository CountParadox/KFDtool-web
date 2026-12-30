// Opening and saving key files. They're read and written on this computer only.

import { createLock, emptyContents, readKeyFile, writeKeyFile } from '../core/container.js';
import { ask, field, h, secretBox } from './dom.js';
import { changed, log, state } from './state.js';

const TYPES = [{ description: 'Encrypted key container', accept: { 'application/octet-stream': ['.ekc'] } }];

export function markDirty() {
  state.file.dirty = true;
  changed();
}

function newPassword(title, label) {
  const first = secretBox();
  const second = secretBox();
  let weakAccepted = '';
  return ask({
    title,
    body: [field('Password', h('div', { class: 'inline' }, first.input, first.toggle)),
      field('Password again', h('div', { class: 'inline' }, second.input, second.toggle)),
      h('p', { class: 'hint' }, "There's no way to open the file without it.")],
    buttons: [['Cancel', null, 'plain'], [label, true, 'main']],
    check() {
      const password = first.input.value;
      if (!password) return 'Enter a password';
      if (password !== second.input.value) return "The two passwords don't match";
      if (password.length < 16 && weakAccepted !== password) {
        weakAccepted = password;
        return `That's shorter than 16 characters, which makes it easier to guess. Press ${label} again to use it anyway.`;
      }
      return '';
    },
  }).then((ok) => (ok ? first.input.value : null));
}

export async function closeFile() {
  if (!state.file) return true;
  if (state.file.dirty) {
    const answer = await ask({
      title: 'Save the key file first?', body: h('p', {}, 'It has changes that aren\'t saved.'),
      buttons: [['Cancel', null, 'plain'], ["Don't save", 'drop', 'plain'], ['Save', 'save', 'main']],
    });
    if (!answer || (answer === 'save' && !(await saveFile()))) return false;
  }
  state.file = null;
  changed();
  return true;
}

export async function createFile() {
  if (!(await closeFile())) return;
  const password = await newPassword('New key file', 'Create');
  if (!password) return;
  state.file = { lock: await createLock(password), contents: emptyContents(), handle: null, name: 'keys.ekc', dirty: true };
  changed();
}

async function pickFile() {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({ types: TYPES });
      return { handle, file: await handle.getFile() };
    } catch (error) {
      if (error.name === 'AbortError') return null;
      throw error;
    }
  }
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: '.ekc', onchange: () => resolve({ handle: null, file: input.files[0] }) });
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

export async function openFile() {
  if (!(await closeFile())) return;
  const picked = await pickFile();
  if (!picked) return;
  const bytes = new Uint8Array(await picked.file.arrayBuffer());
  const secret = secretBox();
  let opened = null;
  await ask({
    title: `Open ${picked.file.name}`,
    body: field('Password', h('div', { class: 'inline' }, secret.input, secret.toggle)),
    buttons: [['Cancel', null, 'plain'], ['Open', true, 'main']],
    async check() {
      try { opened = await readKeyFile(bytes, secret.input.value); return ''; } catch (error) { return error.message; }
    },
  });
  if (!opened) return;
  state.file = { ...opened, handle: picked.handle, name: picked.file.name, dirty: false };
  log(`Opened a key file with ${opened.contents.keys.length} keys`);
  changed();
}

/** @returns {Promise<boolean>} whether it was saved */
export async function saveFile({ asNew = false } = {}) {
  const { file } = state;
  let { handle } = file;
  if ((asNew || !handle) && window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: file.name, types: TYPES });
    } catch (error) {
      if (error.name === 'AbortError') return false;
      throw error;
    }
  }
  const bytes = await writeKeyFile(file.lock, file.contents);
  if (handle) {
    const stream = await handle.createWritable();
    await stream.write(bytes);
    await stream.close();
    // Read it back, because this may be the only copy of these keys.
    const saved = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    if (saved.length !== bytes.length || saved.some((b, i) => b !== bytes[i])) {
      throw new Error("The file on disk isn't what was saved. Save it again somewhere else.");
    }
    file.handle = handle;
    file.name = handle.name;
  } else {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    h('a', { href: url, download: file.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  file.dirty = false;
  log('Saved the key file');
  changed();
  return true;
}

export async function changePassword() {
  const password = await newPassword('Change password', 'Change');
  if (!password) return false;
  state.file.lock = await createLock(password);
  markDirty();
  return true;
}
