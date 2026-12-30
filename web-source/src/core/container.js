// Encrypted key container files (.ekc), the same format as KFDtool.Container:
//   4 bytes: length of the XML, little endian, then the XML, gzipped.
// The XML names the password settings (PBKDF2, SHA-512) and holds one XML Encryption
// element (AES-256-CBC) with the keys and groups inside.

import { concat } from './bytes.js';

const XMLENC = 'http://www.w3.org/2001/04/xmlenc#';
const AES256_CBC = `${XMLENC}aes256-cbc`;
const NEW_FILE = { hash: 'SHA512', iterations: 100000, saltLength: 32, keyLength: 32 };
const MAX_ITERATIONS = 10_000_000;
const MAX_XML_BYTES = 64 * 1024 * 1024;

export const emptyContents = () => ({ keys: [], nextKeyNumber: 1, groups: [], nextGroupNumber: 1 });

/* ---- small conversions ---- */

const toBase64 = (bytes) => {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
};
const fromBase64 = (text) => Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0));

const pipe = async (bytes, stream) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

// Characters that XML can't hold are left out.
const escapeXml = (text) => String(text)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');

function parseXml(text, what) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error(`${what} is damaged`);
  return doc.documentElement;
}

const child = (element, name) => {
  const found = Array.from(element ? element.children : []).find((c) => c.localName === name);
  if (!found) throw new Error(`The key file has no ${name}`);
  return found;
};
const textOf = (element, name) => child(element, name).textContent;
const integerOf = (element, name) => {
  const text = textOf(element, name).trim();
  if (!/^\d{1,9}$/.test(text)) throw new Error(`The key file has a wrong ${name}`);
  return Number(text);
};
const booleanOf = (element, name) => /^(true|1)$/.test(textOf(element, name).trim());

function checkVersion(element, name) {
  if (element.localName !== name) throw new Error("This isn't a KFDtool key file");
  const major = (element.getAttribute('version') || '').split('.')[0];
  if (major !== '1') throw new Error('This key file was made by a newer version of KFDtool');
}

/* ---- AES-CBC with XML Encryption's padding ---- */

async function encryptCbc(key, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(16));
  return concat(iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, plain)));
}

/**
 * XML Encryption fills the last block with random bytes, and only the final one says how
 * many. The browser accepts nothing but its own padding, so a block that decrypts to
 * exactly that is added first, and the real padding is removed here.
 */
async function decryptCbc(key, data) {
  if (data.length < 32 || data.length % 16) throw new Error('The key file is damaged');
  const iv = data.slice(0, 16);
  const cipher = data.slice(16);
  const extra = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: cipher.slice(-16) }, key, new Uint8Array(0)));
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, concat(cipher, extra)));
  const padding = plain[plain.length - 1];
  if (padding < 1 || padding > 16) throw new Error('padding');
  return plain.slice(0, plain.length - padding);
}

async function deriveKey(password, { hash, salt, iterations, keyLength }) {
  if (hash !== 'SHA512' || keyLength !== 32 || iterations < 1 || iterations > MAX_ITERATIONS || !salt.length) {
    throw new Error("The key file uses password settings that this page doesn't support");
  }
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-512', salt, iterations },
    material, { name: 'AES-CBC', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Makes the lock for a file from a new password. The password itself isn't kept. */
export async function createLock(password) {
  const { hash, iterations, keyLength, saltLength } = NEW_FILE;
  const settings = { hash, iterations, keyLength, salt: crypto.getRandomValues(new Uint8Array(saltLength)) };
  return { ...settings, key: await deriveKey(password, settings) };
}

/* ---- contents ---- */

const tag = (name, value) => `<${name}>${escapeXml(value)}</${name}>`;

function contentsToXml({ keys, nextKeyNumber, groups, nextGroupNumber }) {
  const keyXml = keys.map((k) => `<KeyItem>${[
    tag('Id', k.id), tag('Name', k.name), tag('ActiveKeyset', k.activeKeyset), tag('KeysetId', k.keysetId),
    tag('Sln', k.sln), tag('KeyTypeAuto', k.type === 'auto'), tag('KeyTypeTek', k.type === 'tek'),
    tag('KeyTypeKek', k.type === 'kek'), tag('KeyId', k.keyId), tag('AlgorithmId', k.algorithmId), tag('Key', k.key),
  ].join('')}</KeyItem>`).join('');
  const groupXml = groups.map((g) =>
    `<GroupItem>${tag('Id', g.id)}${tag('Name', g.name)}<Keys>${g.keys.map((id) => tag('int', id)).join('')}</Keys></GroupItem>`).join('');
  return `<InnerContainer version="1.0"><Keys>${keyXml}</Keys>${tag('NextKeyNumber', nextKeyNumber)}`
    + `<Groups>${groupXml}</Groups>${tag('NextGroupNumber', nextGroupNumber)}</InnerContainer>`;
}

function contentsFromXml(text) {
  const root = parseXml(text, 'The key file');
  checkVersion(root, 'InnerContainer');
  const keys = Array.from(child(root, 'Keys').children, (k) => {
    const type = ['Auto', 'Tek', 'Kek'].find((t) => booleanOf(k, `KeyType${t}`));
    if (!type) throw new Error('A key in the key file has no key type');
    return {
      id: integerOf(k, 'Id'), name: textOf(k, 'Name'), activeKeyset: booleanOf(k, 'ActiveKeyset'),
      keysetId: integerOf(k, 'KeysetId'), sln: integerOf(k, 'Sln'), type: type.toLowerCase(),
      keyId: integerOf(k, 'KeyId'), algorithmId: integerOf(k, 'AlgorithmId'), key: textOf(k, 'Key'),
    };
  });
  const groups = Array.from(child(root, 'Groups').children, (g) => ({
    id: integerOf(g, 'Id'), name: textOf(g, 'Name'),
    keys: Array.from(child(g, 'Keys').children, (id) => Number(id.textContent)),
  }));
  return {
    keys, groups,
    nextKeyNumber: integerOf(root, 'NextKeyNumber'), nextGroupNumber: integerOf(root, 'NextGroupNumber'),
  };
}

/* ---- files ---- */

/** @returns {Promise<Uint8Array>} the bytes of an .ekc file */
export async function writeKeyFile(lock, contents) {
  const cipher = await encryptCbc(lock.key, new TextEncoder().encode(contentsToXml(contents)));
  const xml = new TextEncoder().encode(
    '<?xml version="1.0" encoding="UTF-8"?><OuterContainer version="1.0"><KeyDerivation>'
    + tag('DerivationAlgorithm', 'PBKDF2') + tag('HashAlgorithm', lock.hash) + tag('Salt', toBase64(lock.salt))
    + tag('IterationCount', lock.iterations) + tag('KeyLength', lock.keyLength)
    + `</KeyDerivation><EncryptedData Type="${XMLENC}Element" xmlns="${XMLENC}">`
    + `<EncryptionMethod Algorithm="${AES256_CBC}" /><CipherData>${tag('CipherValue', toBase64(cipher))}</CipherData>`
    + '</EncryptedData></OuterContainer>');
  const length = new Uint8Array(4);
  new DataView(length.buffer).setInt32(0, xml.length, true);
  return concat(length, await pipe(xml, new CompressionStream('gzip')));
}

/** @returns {Promise<{lock:object, contents:object}>} */
export async function readKeyFile(bytes, password) {
  let xml;
  try {
    if (new DataView(bytes.buffer, bytes.byteOffset).getInt32(0, true) > MAX_XML_BYTES) throw new Error('size');
    xml = new TextDecoder().decode(await pipe(bytes.slice(4), new DecompressionStream('gzip')));
  } catch {
    throw new Error("This isn't a KFDtool key file, or it's damaged");
  }
  const root = parseXml(xml, 'The key file');
  checkVersion(root, 'OuterContainer');
  const derivation = child(root, 'KeyDerivation');
  if (textOf(derivation, 'DerivationAlgorithm') !== 'PBKDF2') {
    throw new Error("The key file uses password settings that this page doesn't support");
  }
  const lock = {
    hash: textOf(derivation, 'HashAlgorithm'), salt: fromBase64(textOf(derivation, 'Salt')),
    iterations: integerOf(derivation, 'IterationCount'), keyLength: integerOf(derivation, 'KeyLength'),
  };
  lock.key = await deriveKey(password, lock);

  const encrypted = child(root, 'EncryptedData');
  if (child(encrypted, 'EncryptionMethod').getAttribute('Algorithm') !== AES256_CBC) {
    throw new Error("The key file uses encryption that this page doesn't support");
  }
  const cipher = fromBase64(textOf(child(encrypted, 'CipherData'), 'CipherValue'));
  let inner;
  try {
    inner = new TextDecoder('utf-8', { fatal: true }).decode(await decryptCbc(lock.key, cipher));
    if (!inner.includes('<InnerContainer')) throw new Error('contents');
  } catch {
    throw new Error("The password is wrong, or the key file is damaged");
  }
  return { lock, contents: contentsFromXml(inner) };
}
