'use strict';
// The global string pool ("VString", Assets/ResourcesAssets/Config/VString/vstring.bytes).
//
// Decrypted layout (all positions absolute):
//   0x1018  hash section: u32 total, u32 start (=0x1018), u32 bucket offsets, u32 bucket data,
//           u32 bucket count, u32 entry count
//   start + total  string section: u32 total, u32 start, u32 offsets table, u32 strings, u32 count
//           u32[count] absolute position of each string; string = i32 length (-1 = null) + UTF-8
// The string section ends at end of file. Strings are deduplicated, so one ID can be used by
// many table rows.
//
// Patching repoints an ID's offset entry at new UTF-8 appended to the end of the file and
// grows the section's total. IDs, hashes and the tables that reference them stay as they are.
const { BODY_START } = require('./mmap-cipher');

const SELF_PATH = 'Assets/ResourcesAssets/Config/VString/vstring.bytes';

function parse(buf) {
  const hTotal = buf.readUInt32LE(BODY_START);
  const hStart = buf.readUInt32LE(BODY_START + 4);
  const hIndex = buf.readUInt32LE(BODY_START + 8);
  const nBuckets = buf.readUInt32LE(BODY_START + 16);
  const hBody = buf.readUInt32LE(BODY_START + 12);
  if (hStart !== BODY_START || hIndex !== hStart + 24 || hBody !== hIndex + 4 * nBuckets) {
    throw new Error('Unexpected string pool layout (hash section).');
  }
  const s = BODY_START + hTotal;
  if (s + 20 > buf.length) throw new Error('Unexpected string pool layout (string header).');
  const total = buf.readUInt32LE(s);
  const start = buf.readUInt32LE(s + 4);
  const offsets = buf.readUInt32LE(s + 8);
  const strings = buf.readUInt32LE(s + 12);
  const count = buf.readUInt32LE(s + 16);
  if (start !== s || offsets !== s + 20 || strings !== offsets + 4 * count || s + total !== buf.length) {
    throw new Error('Unexpected string pool layout (string section).');
  }
  return { header: s, total, offsets, strings, count };
}

function offsetOf(buf, info, id) {
  return buf.readUInt32LE(info.offsets + 4 * id);
}

function get(buf, info, id) {
  const o = offsetOf(buf, info, id);
  const n = buf.readInt32LE(o);
  return n < 0 ? null : buf.toString('utf8', o + 4, o + 4 + n);
}

/** Raw bytes of a string (no decoding), or null. */
function bytes(buf, info, id) {
  const o = offsetOf(buf, info, id);
  const n = buf.readInt32LE(o);
  return n < 0 ? null : buf.subarray(o + 4, o + 4 + n);
}

/** The ID of an exact string, by linear scan (fast enough for a handful of lookups). */
function find(buf, info, text) {
  const want = Buffer.from(text, 'utf8');
  for (let id = 1; id < info.count; id++) {
    const o = offsetOf(buf, info, id);
    if (buf.readInt32LE(o) === want.length && buf.compare(want, 0, want.length, o + 4, o + 4 + want.length) === 0) {
      return id;
    }
  }
  return -1;
}

/**
 * A new decrypted pool with replacements and an ordered suffix of { text, hash? }.
 * The suffix is addressable by ID. Supply a native unsigned 64-bit hash (decimal
 * string) for entries that also need the pool's reverse lookup. The pool's hash
 * algorithm is game-specific, so the writer never substitutes a guessed hash.
 */
function patch(buf, info, replacements, appended = []) {
  const buckets = new Map();
  const bucketCount = buf.readUInt32LE(BODY_START + 16);
  const index = buf.readUInt32LE(BODY_START + 8);
  let hashExtra = 0;
  appended.forEach(({ hash }, i) => {
    if (hash === undefined) return;
    if (!/^[0-9]{1,20}$/.test(hash) || BigInt(hash) >= 1n << 64n || !bucketCount) throw new Error('Invalid string hash.');
    const key = BigInt(hash);
    const bucket = Number(key % BigInt(bucketCount));
    if (!buckets.has(bucket)) {
      const at = buf.readUInt32LE(index + 4 * bucket);
      const size = at ? buf.readUInt32LE(at) : 0;
      if (at && (at < index + 4 * bucketCount || at + 4 + size * 12 > info.header)) throw new Error('Invalid string hash bucket.');
      const entries = at ? buf.subarray(at + 4, at + 4 + size * 12) : Buffer.alloc(0);
      buckets.set(bucket, { entries, added: [] });
      hashExtra += 4 + entries.length;
    }
    const { entries, added } = buckets.get(bucket);
    for (let j = 0; j < entries.length; j += 12) {
      if (entries.readBigUInt64LE(j) === key) throw new Error('Duplicate string hash.');
    }
    if (added.some((e) => e.key === key)) throw new Error('Duplicate string hash.');
    added.push({ key, id: info.count + i });
    hashExtra += 12;
  });
  const unique = new Map();
  let extra = 0;
  for (const text of [...replacements.values(), ...appended.map((entry) => entry.text)]) {
    if (!unique.has(text)) {
      const b = Buffer.from(text, 'utf8');
      unique.set(text, { b, at: 0 });
      extra += 4 + b.length;
    }
  }
  const indexExtra = 4 * appended.length;
  const out = Buffer.alloc(buf.length + hashExtra + indexExtra + extra);
  const offsets = info.offsets + hashExtra;
  const textShift = hashExtra + indexExtra;
  buf.copy(out, 0, 0, info.header);
  buf.copy(out, info.header + hashExtra, info.header, info.strings);
  buf.copy(out, info.strings + textShift, info.strings);
  if (textShift) {
    out.writeUInt32LE(info.header - BODY_START + hashExtra, BODY_START);
    const indexed = appended.filter(entry => entry.hash !== undefined).length;
    out.writeUInt32LE(buf.readUInt32LE(BODY_START + 20) + indexed, BODY_START + 20);
    out.writeUInt32LE(info.header + hashExtra, info.header + hashExtra + 4);
    out.writeUInt32LE(offsets, info.header + hashExtra + 8);
    out.writeUInt32LE(info.strings + textShift, info.header + hashExtra + 12);
    out.writeUInt32LE(info.count + appended.length, info.header + hashExtra + 16);
    for (let id = 0; id < info.count; id++) out.writeUInt32LE(offsetOf(buf, info, id) + textShift, offsets + 4 * id);
  }
  let cursor = info.header;
  for (const [bucket, { entries, added }] of buckets) {
    out.writeUInt32LE(cursor, index + 4 * bucket);
    out.writeUInt32LE(entries.length / 12 + added.length, cursor);
    entries.copy(out, cursor + 4);
    cursor += 4 + entries.length;
    for (const { key, id } of added) {
      out.writeBigUInt64LE(key, cursor);
      out.writeUInt32LE(id, cursor + 8);
      cursor += 12;
    }
  }
  let at = buf.length + textShift;
  for (const entry of unique.values()) {
    entry.at = at;
    out.writeInt32LE(entry.b.length, at);
    entry.b.copy(out, at + 4);
    at += 4 + entry.b.length;
  }
  for (const [id, text] of replacements) {
    if (id <= 0 || id >= info.count) throw new Error(`String ID ${id} is out of range.`);
    out.writeUInt32LE(unique.get(text).at, offsets + 4 * id);
  }
  appended.forEach(({ text }, i) => out.writeUInt32LE(unique.get(text).at, offsets + 4 * (info.count + i)));
  out.writeUInt32LE(info.total + indexExtra + extra, info.header + hashExtra);
  return out;
}

module.exports = { SELF_PATH, parse, get, bytes, find, patch };
