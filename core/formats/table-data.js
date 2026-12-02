'use strict';
// The game's table file (table_data), an MMap container in raw_streaming_package.
//
// Decrypted layout:
//   0x1018  index of tables without a language: u32 n, n x (u32 name length, name, u32 offset)
//           u32 language count, then per language: u32 length, name ("jp"), u32 n, n x entries
//   offset  one table: u32 total, "LRGB1001", u32BE columns, rows (3 header rows included),
//           fingerprint length, comment-row bytes, type-row bytes, name-row bytes, u32 data
//           length, fingerprint, the three header rows, then the data.
// Japanese text tables have two columns (id int64, value string). Their data is:
//   u32 row width (12), u32 id-list bytes, int64[n] sorted ids, n x (int64 id, u32 string ID)
// The string ID points into the string pool. All-string tables (stringTable()) store one u32
// string ID per column instead.
// Other tables (table()): the header rows hold, per column, 0x16 + u8 length or 0x26 + u16BE
// length (0x36 + u32BE), then UTF-8 text: comments, types (int, float, bool, string, long) and
// names. The data is u32 row width, u32 key-list bytes, the keys, then the rows: 4 bytes per
// column (8 for long); a string column holds a string ID. A text column of table <t> holds a key
// into the language table jp:<t> (see texts()). This module only reads; the Reskinner copies
// fixed-width cells of the unit table (it uses table()'s base, width and offsets).
const { BODY_START } = require('./mmap-cipher');

function readName(buf, p) {
  const n = buf.readUInt32LE(p);
  return [buf.toString('utf8', p + 4, p + 4 + n), p + 4 + n];
}

function parseIndex(buf) {
  let p = BODY_START;
  const langs = {};
  const section = (lang) => {
    const n = buf.readUInt32LE(p);
    p += 4;
    if (n > 100000) throw new Error('Unexpected table index.');
    const tables = {};
    for (let i = 0; i < n; i++) {
      let name;
      [name, p] = readName(buf, p);
      tables[name] = buf.readUInt32LE(p);
      p += 4;
    }
    langs[lang] = tables;
  };
  section('');
  const count = buf.readUInt32LE(p);
  p += 4;
  if (count > 32) throw new Error('Unexpected table index.');
  for (let i = 0; i < count; i++) {
    let name;
    [name, p] = readName(buf, p);
    section(name);
  }
  return langs;
}

/** Rows of a two-column (id, string) language table: [{ id: BigInt, vs: number }]. */
function langRows(buf, offset) {
  if (buf.toString('latin1', offset + 4, offset + 12) !== 'LRGB1001') {
    throw new Error('Unexpected table header.');
  }
  const columns = buf.readUInt32BE(offset + 12);
  const rows = buf.readUInt32BE(offset + 16) - 3;
  const fp = buf.readUInt32BE(offset + 20);
  const headerBytes = buf.readUInt32BE(offset + 24) + buf.readUInt32BE(offset + 28) + buf.readUInt32BE(offset + 32);
  if (columns !== 2) throw new Error('Not a language table.');
  if (rows <= 0) return [];
  const data = offset + 40 + fp + headerBytes;
  const width = buf.readUInt32LE(data);
  const idBytes = buf.readUInt32LE(data + 4);
  if (width !== 12 || idBytes !== 8 * rows) throw new Error('Unexpected language table layout.');
  const base = data + 8 + idBytes;
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    out[r] = { id: buf.readBigInt64LE(base + 12 * r), vs: buf.readUInt32LE(base + 12 * r + 8) };
  }
  return out;
}

/** One header row of a table: an array of strings (one per column). */
function headerRow(buf, at, end) {
  const out = [];
  while (at < end) {
    const mark = buf[at++];
    let n;
    if (mark === 0x16) n = buf[at++];
    else if (mark === 0x26) (n = buf.readUInt16BE(at)), (at += 2);
    else if (mark === 0x36) (n = buf.readUInt32BE(at)), (at += 4);
    else throw new Error('Unexpected table header.');
    out.push(buf.toString('utf8', at, at + n));
    at += n;
  }
  return out;
}

const SIZE = { int: 4, float: 4, bool: 4, string: 4, long: 8 };

/**
 * A table's columns and rows: { names, types, comments, rows: [[value per column]] }. int and
 * bool are numbers, float a number, long a BigInt string, string a string ID (resolve it with the
 * string pool; a text column's value is then a key for texts()).
 */
function table(buf, offset) {
  if (buf.toString('latin1', offset + 4, offset + 12) !== 'LRGB1001') throw new Error('Unexpected table header.');
  const columns = buf.readUInt32BE(offset + 12);
  const rows = buf.readUInt32BE(offset + 16) - 3;
  const fp = buf.readUInt32BE(offset + 20);
  const lens = [buf.readUInt32BE(offset + 24), buf.readUInt32BE(offset + 28), buf.readUInt32BE(offset + 32)];
  let at = offset + 40 + fp;
  const [comments, types, names] = lens.map((n) => {
    const r = headerRow(buf, at, at + n);
    at += n;
    return r;
  });
  if (types.length !== columns || names.length !== columns || types.some((x) => !SIZE[x])) throw new Error('Unexpected table columns.');
  const offs = [];
  let width = 0;
  for (const x of types) (offs.push(width), (width += SIZE[x]));
  if (rows <= 0) return { names, types, comments, rows: [], base: at, width, offsets: offs };
  if (buf.readUInt32LE(at) !== width) throw new Error('Unexpected table row width.');
  const base = at + 8 + buf.readUInt32LE(at + 4);
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const row = new Array(columns);
    for (let c = 0; c < columns; c++) {
      const x = base + width * r + offs[c];
      const type = types[c];
      row[c] = type === 'float' ? buf.readFloatLE(x) : type === 'long' ? String(buf.readBigInt64LE(x)) : type === 'string' ? buf.readUInt32LE(x) : buf.readInt32LE(x);
    }
    out[r] = row;
  }
  // base, width, offsets: where row r column c is (base + width * r + offsets[c]), for a patch
  return { names, types, comments, rows: out, base, width, offsets: offs };
}

/** The text keys of every table with Japanese text: { table: Map(key -> string ID) }. */
function texts(buf) {
  const out = {};
  for (const [name, rows] of Object.entries(japaneseTables(buf))) out[name] = new Map(rows.map((r) => [String(r.id), r.vs]));
  return out;
}

/** Every Japanese text table: { name: [{ id, vs }] }. */
function japaneseTables(buf) {
  const index = parseIndex(buf);
  if (!index.jp) throw new Error('The table file has no Japanese text tables.');
  const out = {};
  for (const [name, offset] of Object.entries(index.jp)) out[name] = langRows(buf, offset);
  return out;
}

/** Map string ID -> { count, where: [table names, first few] } over all Japanese tables. */
function stringRefs(tables) {
  const refs = new Map();
  for (const [name, rows] of Object.entries(tables)) {
    for (const { vs } of rows) {
      let r = refs.get(vs);
      if (!r) refs.set(vs, (r = { count: 0, where: [] }));
      r.count++;
      if (r.where.length < 3 && !r.where.includes(name)) r.where.push(name);
    }
  }
  return refs;
}

/**
 * A table whose columns are all strings (e.g. "game": title, type, value), keyed by its first
 * column: { names, rows: [{ at, ids: [string ID per column] }] }. `at` is the row's byte offset.
 */
function stringTable(buf, offset) {
  if (buf.toString('latin1', offset + 4, offset + 12) !== 'LRGB1001') throw new Error('Unexpected table header.');
  const columns = buf.readUInt32BE(offset + 12);
  const rows = buf.readUInt32BE(offset + 16) - 3;
  const fp = buf.readUInt32BE(offset + 20);
  const lens = [buf.readUInt32BE(offset + 24), buf.readUInt32BE(offset + 28), buf.readUInt32BE(offset + 32)];
  const typesAt = offset + 40 + fp + lens[0];
  const types = headerRow(buf, typesAt, typesAt + lens[1]);
  const names = headerRow(buf, typesAt + lens[1], typesAt + lens[1] + lens[2]);
  if (types.length !== columns || names.length !== columns || types.some((x) => x !== 'string')) throw new Error('Not an all-string table.');
  const data = typesAt + lens[1] + lens[2];
  const width = buf.readUInt32LE(data);
  const keyBytes = buf.readUInt32LE(data + 4);
  if (width !== 4 * columns || keyBytes !== 4 * rows) throw new Error('Unexpected string table layout.');
  const base = data + 8 + keyBytes;
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const at = base + width * r;
    const ids = new Array(columns);
    for (let c = 0; c < columns; c++) ids[c] = buf.readUInt32LE(at + 4 * c);
    out[r] = { at, ids };
  }
  return { names, rows: out };
}

module.exports = { parseIndex, langRows, japaneseTables, stringRefs, table, texts, stringTable };
