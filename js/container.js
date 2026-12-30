// Encrypted Key Container (.ekc) files, compatible with the desktop app:
// length-prefixed gzip > XML > PBKDF2-SHA512 + AES-256-CBC > XML.
import { concat, fromBase64, fromHex, hex, toBase64 } from './bytes.js';

const XMLENC = 'http://www.w3.org/2001/04/xmlenc#';
const MAX_SIZE = 16 * 1024 * 1024;
const ITERATIONS = 210000; // the desktop app reads this from the file

const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });

async function pipe(bytes, transform, limit = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return concat(...chunks);
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('File is too large');
    }
    chunks.push(value);
  }
}

function parseXml(source, what) {
  const doc = new DOMParser().parseFromString(source, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length || doc.doctype) {
    throw new Error(`${what} is not valid`);
  }
  return doc.documentElement;
}

const child = (el, name) => Array.from(el?.children ?? []).find((c) => c.localName === name);

function value(el, name) {
  const found = child(el, name);
  if (!found) throw new Error(`The container is missing ${name}`);
  return found.textContent;
}

function integer(el, name, min, max) {
  const raw = value(el, name).trim();
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new Error(`The container has a bad ${name}`);
  return n;
}

const bool = (el, name) => ['true', '1'].includes(value(el, name).trim());

function checkVersion(el) {
  if ((el.getAttribute('version') ?? '').split('.')[0] !== '1') {
    throw new Error('This container was made by a newer version of KFDtool');
  }
}

async function deriveKey(password, salt, iterations, keyLength) {
  const base = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-512', salt, iterations },
    base, { name: 'AES-CBC', length: keyLength * 8 }, false, ['encrypt', 'decrypt'],
  );
}

// XML Encryption pads with random bytes and only a meaningful last byte, which
// WebCrypto rejects. Adding a known padding block lets it decrypt everything,
// and the real padding is then removed here.
async function decryptXmlEnc(key, data) {
  if (data.length < 32 || data.length % 16 !== 0) throw new Error('The container is damaged');
  const last = data.slice(-16);
  const extra = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv: last }, key, new Uint8Array(0)),
  );
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: data.slice(0, 16) }, key, concat(data.subarray(16), extra),
  ));
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > 16) throw new Error('bad padding');
  return plain.subarray(0, plain.length - pad);
}

export const emptyContainer = () => ({ keys: [], nextKeyNumber: 1, groups: [], nextGroupNumber: 1 });

function readInner(root) {
  if (root.localName !== 'InnerContainer') throw new Error('The container is damaged');
  checkVersion(root);
  const keys = Array.from(child(root, 'Keys')?.children ?? [], (el) => ({
    id: integer(el, 'Id', 0, 0x7fffffff),
    name: value(el, 'Name'),
    activeKeyset: bool(el, 'ActiveKeyset'),
    keysetId: integer(el, 'KeysetId', 0, 255),
    sln: integer(el, 'Sln', 0, 65535),
    type: bool(el, 'KeyTypeKek') ? 'kek' : bool(el, 'KeyTypeTek') ? 'tek' : 'auto',
    keyId: integer(el, 'KeyId', 0, 65535),
    algorithmId: integer(el, 'AlgorithmId', 0, 255),
    key: hex(fromHex(value(el, 'Key'))),
  }));
  const groups = Array.from(child(root, 'Groups')?.children ?? [], (el) => ({
    id: integer(el, 'Id', 0, 0x7fffffff),
    name: value(el, 'Name'),
    keys: Array.from(child(el, 'Keys')?.children ?? [], (k) => Number(k.textContent)),
  }));
  return {
    keys,
    nextKeyNumber: integer(root, 'NextKeyNumber', 0, 0x7fffffff),
    groups,
    nextGroupNumber: integer(root, 'NextGroupNumber', 0, 0x7fffffff),
  };
}

export async function openContainer(bytes, password) {
  let root;
  try {
    root = parseXml(
      text.decode(await pipe(bytes.subarray(4), new DecompressionStream('gzip'), MAX_SIZE)), 'File',
    );
    if (root.localName !== 'OuterContainer') throw new Error();
  } catch {
    throw new Error('This is not a KFDtool key container, or it is damaged');
  }
  checkVersion(root);
  const kdf = child(root, 'KeyDerivation');
  if (value(kdf, 'DerivationAlgorithm') !== 'PBKDF2' || value(kdf, 'HashAlgorithm') !== 'SHA512') {
    throw new Error('This container uses an unsupported kind of encryption');
  }
  const key = await deriveKey(
    password, fromBase64(value(kdf, 'Salt')),
    integer(kdf, 'IterationCount', 1, 10_000_000), integer(kdf, 'KeyLength', 32, 32),
  );
  const cipher = root.getElementsByTagNameNS(XMLENC, 'CipherValue')[0];
  if (!cipher) throw new Error('The container is damaged');
  let inner;
  try {
    inner = parseXml(text.decode(await decryptXmlEnc(key, fromBase64(cipher.textContent))), 'Container');
  } catch {
    throw new Error('Could not unlock the container. Check the password');
  }
  return readInner(inner);
}

const escapeXml = (s) =>
  s.replace(/[&<>"\r]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#xD;' })[c]);

const tag = (name, content) => `<${name}>${content}</${name}>`;

export function innerXml(container) {
  const keys = container.keys.map((k) => tag('KeyItem', [
    tag('Id', k.id), tag('Name', escapeXml(k.name)), tag('ActiveKeyset', k.activeKeyset),
    tag('KeysetId', k.keysetId), tag('Sln', k.sln), tag('KeyTypeAuto', k.type === 'auto'),
    tag('KeyTypeTek', k.type === 'tek'), tag('KeyTypeKek', k.type === 'kek'),
    tag('KeyId', k.keyId), tag('AlgorithmId', k.algorithmId), tag('Key', k.key),
  ].join('')));
  const groups = container.groups.map((g) => tag('GroupItem', [
    tag('Id', g.id), tag('Name', escapeXml(g.name)), tag('Keys', g.keys.map((k) => tag('int', k)).join('')),
  ].join('')));
  return `<InnerContainer version="1.0">${tag('Keys', keys.join(''))}`
    + `${tag('NextKeyNumber', container.nextKeyNumber)}${tag('Groups', groups.join(''))}`
    + `${tag('NextGroupNumber', container.nextGroupNumber)}</InnerContainer>`;
}

export async function saveContainer(container, password) {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(password, salt, ITERATIONS, 32);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, utf8.encode(innerXml(container))),
  );
  const xml = utf8.encode(
    '<?xml version="1.0" encoding="UTF-8"?><OuterContainer version="1.0"><KeyDerivation>'
    + '<DerivationAlgorithm>PBKDF2</DerivationAlgorithm><HashAlgorithm>SHA512</HashAlgorithm>'
    + `<Salt>${toBase64(salt)}</Salt><IterationCount>${ITERATIONS}</IterationCount>`
    + '<KeyLength>32</KeyLength></KeyDerivation>'
    + `<EncryptedData Type="${XMLENC}Element" xmlns="${XMLENC}">`
    + `<EncryptionMethod Algorithm="${XMLENC}aes256-cbc" /><CipherData>`
    + `<CipherValue>${toBase64(concat(iv, encrypted))}</CipherValue></CipherData></EncryptedData>`
    + '</OuterContainer>',
  );
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setInt32(0, xml.length, true);
  return concat(prefix, await pipe(xml, new CompressionStream('gzip')));
}

export const isKek = (k) => k.type === 'kek' || (k.type === 'auto' && k.sln >= 61440);

// Converts a stored key into the form rekey.js loads.
export const toLoadable = (k) => ({
  useActiveKeyset: k.activeKeyset,
  keysetId: k.keysetId,
  sln: k.sln,
  isKek: isKek(k),
  keyId: k.keyId,
  algorithmId: k.algorithmId,
  key: fromHex(k.key),
});
