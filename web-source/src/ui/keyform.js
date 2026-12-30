// The fields of one key, used to load a single key and to edit a key in the key file.

import { fromHex, toHex } from '../core/bytes.js';
import { ALGORITHMS, generateKey, isKekSln, validateKey } from '../core/validate.js';
import { ask, field, h, numberPair, secretBox } from './dom.js';

export const resolveType = (type, sln) => (type === 'auto' ? isKekSln(sln) : type === 'kek');

/** The keyset, SLN and key type, which are also all that erasing a key needs. */
export function slotFields() {
  const keyset = numberPair({ digits: 2 });
  const active = h('input', { type: 'checkbox', checked: true, onchange: () => setActive(active.checked) });
  const setActive = (on) => { active.checked = on; keyset.enable(!on); if (on) keyset.set(null); };
  const typeHint = h('span', { class: 'hint' });
  const type = h('select', { onchange: () => showType() },
    h('option', { value: 'auto' }, 'Auto'), h('option', { value: 'tek' }, 'TEK (traffic key)'), h('option', { value: 'kek' }, 'KEK (key encryption key)'));
  const sln = numberPair({ onchange: () => showType() });
  function showType() {
    const known = sln && !Number.isNaN(sln.get());
    typeHint.textContent = type.value === 'auto' && known ? `This SLN makes it a ${resolveType('auto', sln.get()) ? 'KEK' : 'TEK'}` : '';
  }
  setActive(true);

  return {
    elements: [
      field('Keyset ID', h('div', { class: 'inline' }, keyset.element, h('label', { class: 'check' }, active, 'Active keyset'))),
      field('SLN / CKR', sln.element),
      field('Key type', h('div', { class: 'inline' }, type, typeHint)),
    ],
    set(k) {
      setActive(k.activeKeyset);
      if (!k.activeKeyset) keyset.set(k.keysetId);
      type.value = k.type;
      sln.set(k.sln);
    },
    read() {
      if (!active.checked && Number.isNaN(keyset.get())) throw new Error('Enter a keyset ID, or tick "Active keyset"');
      if (Number.isNaN(sln.get())) throw new Error('Enter an SLN');
      if (sln.get() > 65535) throw new Error('SLN must be from 0 to 65535 (hex 0000 to FFFF)');
      if (!active.checked && (keyset.get() < 1 || keyset.get() > 255)) throw new Error('Keyset ID must be from 1 to 255 (hex 01 to FF)');
      return { activeKeyset: active.checked, keysetId: active.checked ? 1 : keyset.get(), sln: sln.get(), type: type.value };
    },
  };
}

export function keyFields() {
  const slot = slotFields();
  const keyId = numberPair();
  const otherAlgorithm = numberPair({ digits: 2 });
  const algorithm = h('select', { onchange: () => showOther() },
    ALGORITHMS.map((a) => h('option', { value: a.id }, a.name)), h('option', { value: 'other' }, 'Other'));
  const showOther = () => { otherAlgorithm.element.hidden = algorithm.value !== 'other'; };
  const algorithmId = () => (algorithm.value === 'other' ? otherAlgorithm.get() : Number(algorithm.value));
  const secret = secretBox({ placeholder: 'Hex digits' });
  const problem = h('p', { class: 'problem', role: 'alert' });
  const generate = h('button', {
    type: 'button', class: 'plain',
    onclick: () => {
      problem.textContent = '';
      try { secret.input.value = toHex(generateKey(algorithmId())); } catch { problem.textContent = 'Keys can be generated for AES-256, DES and ADP only'; }
    },
  }, 'Generate');
  showOther();

  return {
    elements: [
      ...slot.elements,
      field('Key ID', keyId.element),
      field('Algorithm', h('div', { class: 'inline' }, algorithm, otherAlgorithm.element)),
      field('Key', h('div', { class: 'inline' }, secret.input, secret.toggle, generate)),
      problem,
    ],
    set(k) {
      slot.set(k);
      keyId.set(k.keyId);
      const known = ALGORITHMS.some((a) => a.id === k.algorithmId);
      algorithm.value = known ? String(k.algorithmId) : 'other';
      otherAlgorithm.set(known ? null : k.algorithmId);
      showOther();
      secret.input.value = k.key;
    },
    /** Reads and checks the fields. Asks about anything odd; gives null if the answer is no. */
    async read() {
      const k = slot.read();
      if (Number.isNaN(keyId.get())) throw new Error('Enter a key ID');
      if (Number.isNaN(algorithmId())) throw new Error('Enter an algorithm ID');
      const key = fromHex(secret.input.value);
      const isKek = resolveType(k.type, k.sln);
      const result = { ...k, keyId: keyId.get(), algorithmId: algorithmId(), key: toHex(key) };
      const { level, message } = validateKey({ ...result, isKek, key });
      if (level === 'error') throw new Error(message);
      if (level === 'warning') {
        const go = await ask({ title: 'Check this key', body: h('p', {}, message), buttons: [['Go back', null, 'plain'], ['Use it anyway', true, 'main']] });
        if (!go) return null;
      }
      return result;
    },
  };
}

/** A key as the form or key file holds it, in the shape that loading needs. */
export const toLoad = (k) => ({
  useActiveKeyset: k.activeKeyset, keysetId: k.keysetId, sln: k.sln, isKek: resolveType(k.type, k.sln),
  keyId: k.keyId, algorithmId: k.algorithmId, key: fromHex(k.key),
});
