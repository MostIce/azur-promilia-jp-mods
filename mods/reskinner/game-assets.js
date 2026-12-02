'use strict';
// Read access to the installed game's original files for the Reskinner: the string pool, the
// tables, the default_package manifest and its bundles. Files a mods build replaced are read from
// the core's saved originals (data\state.json and data\backups), so the Reskinner always sees the
// game as shipped.
//
// Bundles: every asset path in the manifest (a string pool ID) names the bundle that holds it.
// A bundle's SerializedFile is called CAB-<md5 of its bundle name>, and the bundle name is
// d_<asset path without extension, lower case, "/" -> "_">, so a reference into another file
// (an external "cab-...") is found from the manifest's paths without reading every bundle.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PART_ROOT = 'Assets/ResourcesAssets/Character/Part/';

/**
 * light: only bundles by asset path (the decoded string pool is dropped once the paths are
 * mapped, which keeps a preview worker small; text() and tables() are then unavailable).
 */
function open({ modDir, gameDir, light = false }) {
  const core = (rel) => require(path.join(modDir, 'core', ...rel.split('/')));
  const files = core('game-files/locate-game-files');
  const manifest = core('formats/yooasset-manifest');
  const pool = core('formats/string-pool');
  const mmap = core('formats/mmap-cipher');
  const unitycn = core('formats/unitycn-bundle');
  const sf = core('formats/serialized-file');
  const tableData = core('formats/table-data');
  const folder = core('system/mod-folder');
  const dataDir = folder.dataDir(modDir);
  let state = { files: {} };
  try {
    state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  } catch {}

  /** The backup of a file a mods build wrote (null when the file on disk is the game's own). */
  const backupOf = (file) => {
    const rec = state.files[file];
    if (!rec) return null;
    try {
      if (files.sha256(fs.readFileSync(file)) !== rec.builtSha) return null;
    } catch {
      return null;
    }
    return path.join(dataDir, rec.backup);
  };
  const original = (file) => fs.readFileSync(backupOf(file) || file);

  // ---- string pool and manifest
  const poolT = files.findPool(gameDir);
  let { data: poolPlain } = mmap.decode(original(poolT.file));
  const poolInfo = pool.parse(poolPlain);
  const text = (id) => {
    if (!poolPlain) throw new Error('Game text is not loaded in this worker.');
    return pool.get(poolPlain, poolInfo, id);
  };
  const manifestFile = manifest.manifestFile(files.resDir(gameDir), 'default_package');
  const m = manifest.parse(original(manifestFile));

  const paths = new Map(); // asset path -> bundle id
  for (let i = 0; i < m.assets.count; i++) {
    const r = m.assets.offset + 24 * i;
    const s = text(m.buf.readUInt32LE(r + 4));
    if (s && !paths.has(s)) paths.set(s, m.buf.readUInt32LE(r));
  }
  if (light) poolPlain = null;
  let cabs = null; // cab name -> bundle id
  const cabOf = (cab) => {
    if (!cabs) cabs = cabIndex();
    return cabs.get(cab.toLowerCase());
  };

  /**
   * Every bundle's CAB names. A bundle's file names are in its block info, which is compressed
   * but not encrypted, so only the first bytes of each bundle are read (once per game build;
   * kept in data\reskinner\cab-index-<build>.bin as 16-byte CAB hashes, one per bundle).
   */
  function cabIndex() {
    const dir = path.join(dataDir, 'reskinner');
    const file = path.join(dir, `cab-index-${path.basename(manifestFile, '.bytes')}.bin`);
    const out = new Map();
    let table = null;
    try {
      table = fs.readFileSync(file);
      if (table.length !== 16 * m.bundles.count) table = null;
    } catch {}
    if (!table) {
      table = Buffer.alloc(16 * m.bundles.count);
      const lz4 = core('formats/lz4');
      const byPack = new Map();
      for (let id = 0; id < m.bundles.count; id++) {
        const b = manifest.bundle(m, id);
        if (!byPack.has(b.pack)) byPack.set(b.pack, []);
        byPack.get(b.pack).push([id, b.offset, b.size]);
      }
      const head = Buffer.alloc(4096);
      for (const [packIndex, list] of byPack) {
        const pf = packFile(manifest.pack(m, packIndex).name);
        if (!pf) continue;
        const fd = fs.openSync(pf, 'r');
        try {
          for (const [id, offset, size] of list) {
            const got = fs.readSync(fd, head, 0, Math.min(head.length, size), offset);
            const name = cabInHeader(head.subarray(0, got), lz4);
            if (name) Buffer.from(name, 'hex').copy(table, 16 * id);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
      fs.mkdirSync(dir, { recursive: true });
      for (const old of fs.readdirSync(dir)) if (/^cab-index-.*\.bin$/.test(old)) fs.rmSync(path.join(dir, old), { force: true });
      fs.writeFileSync(file, table);
    }
    const zero = Buffer.alloc(16);
    for (let id = 0; id < m.bundles.count; id++) {
      const key = table.subarray(16 * id, 16 * id + 16);
      if (!key.equals(zero)) out.set(`cab-${key.toString('hex')}`, id);
    }
    return out;
  }

  // ---- bundles
  const packFile = (name) => {
    const cached = files.cachePath(gameDir, 'default_package', name);
    if (fs.existsSync(cached)) return backupOf(cached) || cached;
    const builtIn = path.join(gameDir, 'AzurPromiliaJP_Data', 'StreamingAssets', '.res', 'default_package', `${name}.r`);
    return fs.existsSync(builtIn) ? builtIn : null;
  };
  const bundles = new Map();
  const order = [];
  function bundle(id) {
    if (bundles.has(id)) return bundles.get(id);
    const b = manifest.bundle(m, id);
    const file = packFile(manifest.pack(m, b.pack).name);
    if (!file) throw new Error('A model file is not downloaded yet. Start the game once so it downloads everything, then try again.');
    const buf = Buffer.alloc(b.size);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, b.size, b.offset);
    } finally {
      fs.closeSync(fd);
    }
    const parsed = unitycn.parse(buf);
    const payload = unitycn.payload(parsed, unitycn.makeCipher(parsed.cnBlob));
    const nodes = parsed.nodes.map((n) => ({ path: n.path, data: payload.subarray(n.offset, n.offset + n.size) }));
    const main = nodes.find((n) => !/\.res(S|ource)?$/i.test(n.path));
    const objects = sf.objects(main.data);
    const out = { id, nodes, main: main.data, objects, byId: new Map(objects.map((o) => [o.pathId, o])), values: new Map() };
    bundles.set(id, out);
    order.push(id);
    while (order.length > 64) bundles.delete(order.shift()); // keep memory bounded
    return out;
  }
  const at = (assetPath) => {
    const id = paths.get(assetPath);
    if (id === undefined) throw new Error(`${assetPath} is not in the game's manifest.`);
    return bundle(id);
  };
  /** An object's fields (cached per bundle). */
  const read = (b, obj) => {
    if (!b.values.has(obj.pathId)) b.values.set(obj.pathId, sf.read(b.main, obj));
    return b.values.get(obj.pathId);
  };
  /** The object a PPtr points to: { b, obj } or null. */
  function resolve(b, pptr) {
    if (!pptr || String(pptr.m_PathID) === '0') return null;
    let target = b;
    if (pptr.m_FileID) {
      const cab = b.objects.externals[pptr.m_FileID - 1];
      const id = cab && cabOf(cab);
      if (id === undefined) return null;
      target = bundle(id);
    }
    const obj = target.byId.get(String(pptr.m_PathID));
    return obj ? { b: target, obj } : null;
  }
  /** A stream's bytes (m_StreamData of a texture or mesh) from its bundle's .resS node. */
  function stream(b, sd) {
    const [offset, size, file] = [sd.offset, sd.size, sd.path];
    if (!Number(size)) return null;
    const name = String(file || '').split('/').pop();
    const node = b.nodes.find((n) => n.path === name) || b.nodes.find((n) => /\.resS$/i.test(n.path));
    return node ? node.data.subarray(Number(offset), Number(offset) + Number(size)) : null;
  }

  // ---- tables (read lazily)
  let tables = null;
  function openTables() {
    if (tables) return tables;
    const tableT = files.findTables(gameDir);
    const raw = original(tableT.file);
    const decoded = mmap.decode(raw);
    const index = tableData.parseIndex(decoded.data);
    const cache = new Map();
    let jp = null;
    tables = {
      file: tableT.file,
      raw,
      seed: decoded.seed,
      data: decoded.data,
      layout: (name) => tableData.table(decoded.data, index[''][name]),
      /** Rows as objects; string columns as text. */
      rows(name) {
        if (!cache.has(name)) {
          if (!index[''][name]) return [];
          const t = tableData.table(decoded.data, index[''][name]);
          cache.set(name, t.rows.map((r) => Object.fromEntries(t.names.map((n, i) => [n, t.types[i] === 'string' ? text(r[i]) || '' : r[i]]))));
        }
        return cache.get(name);
      },
      /** The Japanese text of a text column's key. */
      text(name, key) {
        key = String(key || '');
        if (!key) return '';
        if (!jp) jp = tableData.texts(decoded.data);
        const sid = jp[name] && jp[name].get(key);
        return sid === undefined ? (/^\d+$/.test(key) ? '' : key) : text(sid) || '';
      },
    };
    return tables;
  }

  /** Make sure the CAB index exists (the slow, once-per-game-version step). */
  const index = () => cabOf('cab-00000000000000000000000000000000') === undefined;

  return { gameDir, dataDir, files, manifest, m, manifestFile, paths, text, bundle, at, read, resolve, stream, tables: openTables, original, backupOf, sf, core, index };
}

/** The hex hash of the first CAB-<hash> file named in a bundle's header, or null. */
function cabInHeader(buf, lz4) {
  try {
    let p = buf.indexOf(0) + 1; // "UnityFS"
    p += 4;
    p = buf.indexOf(0, p) + 1;
    p = buf.indexOf(0, p) + 1;
    const infoC = buf.readUInt32BE(p + 8);
    const infoU = buf.readUInt32BE(p + 12);
    const flags = buf.readUInt32BE(p + 16);
    p += 20;
    if (flags & 0x400) p = Math.ceil((p + 70) / 16) * 16; // UnityCN key blob
    if (p + infoC > buf.length) return null;
    let info = buf.subarray(p, p + infoC);
    if ((flags & 0x3f) === 2 || (flags & 0x3f) === 3) info = lz4.decompress(info, infoU);
    const m = /CAB-([0-9a-f]{32})/.exec(info.toString('latin1'));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** The part asset of a part name ("01_cloth_005"), the most detailed level the game has. */
function partAsset(assets, part) {
  for (const suffix of ['lod0', 'extra', 'extramobile', 'lod1', 'lod2', 'lod3', 'lod4', 'lod5']) {
    const p = `${PART_ROOT}ast_1_${part}_${suffix}.asset`;
    if (assets.paths.has(p)) return p;
  }
  return null;
}

module.exports = { open, partAsset, PART_ROOT };
