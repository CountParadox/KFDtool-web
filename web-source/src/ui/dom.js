// Small helpers for building the page.

/** h('button', { class: 'x', onclick: f }, 'text', otherElement) */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
    else if (name in element && name !== 'list' && typeof value !== 'string') element[name] = value;
    else element.setAttribute(name, value === true ? '' : value);
  }
  element.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return element;
}

let nextId = 0;
export const uniqueId = () => `f${++nextId}`;

// Browsers offer to remember what's typed into password boxes, and some send text to a
// spelling service. Keys and passwords must not go there, so these are plain text boxes
// that show dots, with all of that switched off.
export const SECRET = {
  type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off',
  spellcheck: 'false', writingsuggestions: 'false', 'data-1p-ignore': 'true', 'data-lpignore': 'true',
};

export function field(label, input, hint) {
  const target = input.matches('input, select') ? input : input.querySelector('input, select');
  if (target && !target.id) target.id = uniqueId();
  return h('div', { class: 'field' },
    h('label', { for: target ? target.id : undefined }, label),
    input,
    hint ? h('p', { class: 'hint' }, hint) : null);
}

/** Two linked boxes for one number, in decimal and in hex. */
export function numberPair({ value = null, onchange = () => {}, digits = 4 } = {}) {
  const dec = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', id: uniqueId(), class: 'mono' });
  const hexId = uniqueId();
  const hexBox = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', id: hexId, class: 'mono', 'aria-label': 'Hex' });
  let current = NaN;
  const readDec = () => (/^\s*\d{1,9}\s*$/.test(dec.value) ? Number(dec.value) : NaN);
  const readHex = () => (/^\s*(0x)?[0-9a-f]{1,7}\s*$/i.test(hexBox.value) ? parseInt(hexBox.value, 16) : NaN);
  const showHex = () => { hexBox.value = Number.isNaN(current) ? '' : current.toString(16).toUpperCase().padStart(digits, '0'); };
  dec.addEventListener('input', () => { current = readDec(); showHex(); onchange(current); });
  hexBox.addEventListener('input', () => { current = readHex(); dec.value = Number.isNaN(current) ? '' : String(current); onchange(current); });
  hexBox.addEventListener('blur', () => { if (!Number.isNaN(current)) showHex(); });
  const show = (v) => { current = v === null ? NaN : v; dec.value = v === null ? '' : String(v); showHex(); };
  show(value);
  return {
    element: h('div', { class: 'pair' }, dec, h('span', { class: 'unit' }, 'dec'), hexBox, h('span', { class: 'unit' }, 'hex')),
    get: () => current,
    set(v) { show(v); onchange(current); },
    enable(on) { dec.disabled = !on; hexBox.disabled = !on; },
  };
}

/** A box for a secret, shown as dots until "Show" is ticked. */
export function secretBox(props = {}) {
  const input = h('input', { ...SECRET, class: 'mono dots', id: uniqueId(), ...props });
  const show = h('input', { type: 'checkbox', onchange: () => input.classList.toggle('dots', !show.checked) });
  return { input, show, toggle: h('label', { class: 'check' }, show, 'Show') };
}

export function table(columns, rows, empty) {
  if (!rows.length) return h('p', { class: 'empty' }, empty);
  return h('div', { class: 'table' }, h('table', {},
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', { scope: 'col' }, c)))),
    h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell) => h('td', {}, cell)))))));
}

/**
 * Asks in a dialog. `buttons` are [label, value, kind]; closing it any other way gives null.
 * `body` may hold inputs: `check(value)` returns an error text to keep the dialog open.
 */
export function ask({ title, body = [], buttons, check = () => '' }) {
  return new Promise((resolve) => {
    const problem = h('p', { class: 'problem', role: 'alert' });
    const titleId = uniqueId();
    const dialog = h('dialog', { 'aria-labelledby': titleId });
    const finish = (value) => { dialog.close(); dialog.remove(); resolve(value); };
    const choose = async (value, kind) => {
      const message = kind === 'plain' ? '' : await check(value);
      if (message) problem.textContent = message;
      else finish(value);
    };
    const main = buttons.find((b) => b[2] === 'main');
    dialog.append(h('h2', { id: titleId }, title), ...[body].flat(), problem,
      h('div', { class: 'actions' }, buttons.map(([label, value, kind]) =>
        h('button', { type: 'button', class: kind || 'plain', onclick: () => choose(value, kind || 'plain') }, label))));
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target.matches('input') && main) { event.preventDefault(); choose(main[1], 'main'); }
    });
    document.body.append(dialog);
    dialog.showModal();
    const first = dialog.querySelector('input:not([type=checkbox])');
    if (first) first.focus();
  });
}

export const confirmBox = (title, text, label, kind = 'main') =>
  ask({ title, body: h('p', {}, text), buttons: [['Cancel', null, 'plain'], [label, true, kind]] });
