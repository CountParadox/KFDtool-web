// Splits a list of keys into messages: one algorithm, key type and keyset per message
// (KFDtool.P25/Partition/KeyPartitioner.cs).

export const MAX_KMM_BYTES = 512;
const FIXED_BYTES = 27;

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return Array.from(groups.values());
}

/**
 * @param {(key:Uint8Array)=>number} lengthOnWire how many bytes a key takes in the message
 */
export function partitionKeys(keys, maxBytes = MAX_KMM_BYTES, lengthOnWire = (key) => key.length) {
  const messages = [];
  for (const sameAlgorithm of groupBy(keys, (k) => k.algorithmId)) {
    const { length } = sameAlgorithm[0].key;
    if (sameAlgorithm.some((k) => k.key.length !== length)) {
      throw new Error('Keys with the same algorithm must have the same length');
    }
    const maxKeys = Math.floor((maxBytes - FIXED_BYTES) / (5 + lengthOnWire(sameAlgorithm[0].key)));
    if (maxKeys < 1) throw new Error('A key is too long for one message');

    // TEKs before KEKs, and keys for the active keyset before those for a numbered one.
    for (const isKek of [false, true]) {
      const sameType = sameAlgorithm.filter((k) => k.isKek === isKek);
      const forActive = sameType.filter((k) => k.useActiveKeyset);
      const forNumbered = sameType.filter((k) => !k.useActiveKeyset);
      for (const group of [forActive, ...groupBy(forNumbered, (k) => k.keysetId)]) {
        for (let i = 0; i < group.length; i += maxKeys) messages.push(group.slice(i, i + maxKeys));
      }
    }
  }
  return messages;
}
