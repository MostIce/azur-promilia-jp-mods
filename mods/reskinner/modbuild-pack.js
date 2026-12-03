
'use strict';
// Stage files after LUK.GG Studio's patchset.py (MIT). Retain the existing slots for untouched bundles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { crc32 } = require('./models');

const digest = (kind, data) => crypto.createHash(kind).update(data).digest('hex');

function originalPack(A, name) {
  const cache = A.files.cachePath(A.gameDir, 'default_package', name);
  return fs.existsSync(cache) ? cache :
    path.join(A.gameDir, 'AzurPromiliaJP_Data', 'StreamingAssets', '.res', 'default_package', name + '.r');
}

// A pack record names its pack twice (the game's YooAsset reads both): its file name ("<id>.r")
// at 0 and its id at 16. Each is 16 bytes: the string in base 38 (yooasset-manifest.js), its last
// 12 characters in the second u64 and the rest in the first (as in all 9,348 of the game's packs).
const ALPHABET = '\x000123456789abcdefghijklmnopqrstuvwxyz.';
function encode(text) {
  const num = (s) => [...s].reduce((v, c) => v * 38n + BigInt(ALPHABET.indexOf(c)), 0n);
  return [num(text.slice(0, -12)), num(text.slice(-12))];
}

/**
 * A new pack id for the changed copy of pack `name`: the same for the same pack (so a rebuild
 * replaces its own file), 22 characters of 0-9a-z, never a name the game uses.
 * Returns { name, file: [u64, u64], id: [u64, u64] } for the record's two keys.
 */
function addedName(name, taken, exists) {
  for (let salt = 0; ; salt++) {
    const h = crypto.createHash('sha256').update(`luk-reskinner:${name}:${salt}`).digest();
    const id = [...h.subarray(0, 22)].map((x) => ALPHABET[1 + (x % 36)]).join('');
    if (!taken.has(id) && !exists(id)) {
      taken.add(id);
      return { name: id, file: encode(`${id}.r`), id: encode(id) };
    }
  }
}

function stageOutput(A, outDir) {
  if (!outDir) throw new Error('A build output directory is required.');
  outDir = path.resolve(outDir);


  // Resolve the actual destination before writing, including directory junctions.
  const relative = (parent, child) => {
    const r = path.relative(parent, child);
    return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
  };
  let ancestor = outDir;
  for (;;) {
    try { fs.lstatSync(ancestor); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ancestor = path.dirname(ancestor);
    }
  }
  const real = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, outDir));
  const protectedPaths = [A.gameDir, A.dataDir, 'X:\\Tools'].filter(Boolean);
  // The caller may use its own data folder for stages. Original backups are off limits.
  protectedPaths[1] = A.dataDir ? path.join(A.dataDir, 'backups') : null;
  if ([outDir, real].some((file) => /(?:^|[\\/])data[\\/]backups(?:[\\/]|$)/i.test(file)) ||
      protectedPaths.filter(Boolean).some((p) => relative(p, real) ||
      (fs.existsSync(p) && relative(fs.realpathSync(p), real)))) {
    throw new Error('Choose an output directory outside the game, tools and original backups.');
  }
  fs.mkdirSync(outDir, { recursive: true });
  if (fs.readdirSync(outDir).length) throw new Error('The build output directory must be empty.');
  const plan = { files: [] };
  // before: the original bytes, or null for a file the game does not have (an added pack)
  function put(file, before, after, extra = {}) {
    if (before && after.equals(before)) return;
    if (!relative(A.gameDir, file)) throw new Error('Stage target is outside the game directory.');
    const rel = path.relative(A.gameDir, file);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, after, { flag: 'wx' });
    plan.files.push({ path: rel.split(path.sep).join('/'), sha256_original: before ? digest('sha256', before) : null,
      sha256_new: digest('sha256', after), bytes: after.length, ...(before ? {} : { added: true }), ...extra });
  }
  return { outDir, plan, put };
}

function stage(A, changed, outDir, report) {
  const unity = A.core('formats/unitycn-bundle');
  const { m, manifest } = A;
  const packs = new Map();
  for (const [id, edits] of changed) {
    const record = manifest.bundle(m, id);
    if (!packs.has(record.pack)) packs.set(record.pack, []);
    packs.get(record.pack).push({ ...record, edits });
  }
  const { outDir: folder, plan, put } = stageOutput(A, outDir);
  const updated = packs.size ? Buffer.from(m.buf) : m.buf;
  const taken = new Set(manifest.packs(m).map((x) => x.name));
  for (const [index, rows] of packs) {
    const p = manifest.pack(m, index);
    const file = originalPack(A, p.name);
    // A pack the game installed with itself (StreamingAssets) is never changed there: the
    // official launcher checks those files ("Corrupted files detected"). Its changed copy goes in
    // the download cache under a new name, which the manifest gives the pack.
    const builtIn = !fs.existsSync(A.files.cachePath(A.gameDir, 'default_package', p.name));
    const original = A.original(file);
    const pack = Buffer.from(original);
    const tail = [];
    let offset = pack.length;
    for (const row of rows) {
      if (row.offset < 0 || row.offset + row.size > pack.length) throw new Error('Bundle exceeds pack ' + p.name);
      const parsed = unity.parse(original.subarray(row.offset, row.offset + row.size));
      const cipher = unity.makeCipher(parsed.cnBlob);
      const plain = unity.payload(parsed, cipher);
      const nodes = parsed.nodes.map((n) => ({ ...n, data: plain.subarray(n.offset, n.offset + n.size) }));
      const main = nodes.find((n) => !/\.res(S|ource)?$/i.test(n.path));
      const rebuilt = A.sf.withStudioObjects(main.data, row.edits.objects, row.edits.added);
      const useOriginalBlocks = !rebuilt.equals(main.data);
      main.data = rebuilt;
      const blob = unity.build(parsed, cipher, nodes, useOriginalBlocks ? plain : null, { fast: true });
      const rec = m.bundles.offset + m.bundles.record * row.id;
      const where = blob.length <= row.size ? row.offset : offset;
      if (where === row.offset) {
        blob.copy(pack, where);
        pack.fill(0, where + blob.length, where + row.size);
      } else {
        tail.push(blob);
        offset += blob.length;
      }
      updated.writeBigInt64LE(BigInt(blob.length), rec);
      updated.writeUInt32LE(crc32(blob), rec + 8);
      updated.writeBigInt64LE(BigInt(where), rec + 36);
      report.bundles++;
    }
    const output = tail.length ? Buffer.concat([pack, ...tail], offset) : pack;
    if (output.equals(original)) continue;
    const rec = m.packs.offset + m.packs.record * index;
    updated.writeBigInt64LE(BigInt(output.length), rec + 32);
    updated.writeUInt32LE(crc32(output), rec + 44);
    if (builtIn) {
      // (the cache may hold this name from the last build: the core replaces its own file)
      const key = addedName(p.name, taken, (name) => fs.existsSync(path.join(A.gameDir, 'AzurPromiliaJP_Data', 'StreamingAssets', '.res', 'default_package', name + '.r')));
      updated.writeBigUInt64LE(key.file[0], rec);
      updated.writeBigUInt64LE(key.file[1], rec + 8);
      updated.writeBigUInt64LE(key.id[0], rec + 16);
      updated.writeBigUInt64LE(key.id[1], rec + 24);
      const added = A.files.cachePath(A.gameDir, 'default_package', key.name);
      put(added, null, output, { replaces: p.name }); // (named in the game's log when it fails)
      report.packs.push(path.basename(added));
    } else {
      put(file, original, output);
      report.packs.push(path.basename(file));
    }
  }
  if (report.bundles) {
    put(A.manifestFile, m.buf, updated);
    const hash = A.manifestFile.replace(/\.bytes$/, '.hash');
    // the original .hash is the original manifest's MD5 (the core keeps no copy of .hash files,
    // and the one in the game folder belongs to the last build)
    put(hash, Buffer.from(digest('md5', m.buf)), Buffer.from(digest('md5', updated)));
  }
  fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify(plan, null, 2), { flag: 'wx' });
}

// Each clone owns its bundle and pack. Original dependency spans remain valid because the
// clone keeps the original external CAB references and attaches its new components locally.
function stageClones(A, clones, outDir) {
  const { outDir: folder, plan, put } = stageOutput(A, outDir);
  const { m, manifest } = A;
  const unity = A.core('formats/unitycn-bundle');
  const { nativeHash } = A.core('formats/string-pool');
  const suffixes = { assets: [], bundles: [], keys: [], packs: [] };
  plan.stringAppends = [];
  const wanted = new Set(clones.map(c => c.original));
  const originals = new Map();
  for (let i = 0; i < m.assets.count && originals.size < wanted.size; i++) {
    const record = manifest.record(m, 'assets', i);
    const address = A.text(record.readUInt32LE(4));
    if (wanted.has(address)) originals.set(address, record);
  }
  const taken = new Set(manifest.packs(m).map(p => p.name));
  for (const [i, clone] of clones.entries()) {
    const record = originals.get(clone.original);
    if (!record) throw new Error('No manifest entry for ' + clone.original);
    const sourceId = record.readUInt32LE();
    const source = manifest.bundle(m, sourceId);
    const pack = manifest.pack(m, source.pack);
    const file = originalPack(A, pack.name);
    const fd = fs.openSync(A.backupOf(file) || file, 'r');
    const raw = Buffer.alloc(source.size);
    try {
      if (fs.readSync(fd, raw, 0, raw.length, source.offset) !== raw.length) throw new Error('Incomplete bundle in ' + file);
    } finally {
      fs.closeSync(fd);
    }
    const parsed = unity.parse(raw);
    const cipher = unity.makeCipher(parsed.cnBlob);
    const payload = unity.payload(parsed, cipher);
    const cab = digest('md5', clone.alias);
    const main = parsed.nodes.find(n => !/\.res(S|ource)?$/i.test(n.path));
    const nodes = parsed.nodes.map(n => ({ ...n,
      path: n === main ? 'CAB-' + cab : n.path,
      data: n === main ? clone.b.main : payload.subarray(n.offset, n.offset + n.size)
    }));
    const blob = unity.build(parsed, cipher, nodes, null, { fast: true });
    const key = addedName(clone.alias, taken, name => fs.existsSync(path.join(
      A.gameDir, 'AzurPromiliaJP_Data', 'StreamingAssets', '.res', 'default_package', name + '.r')));
    const asset = Buffer.from(record);
    const bundle = Buffer.from(manifest.record(m, 'bundles', sourceId));
    const packRecord = Buffer.from(manifest.record(m, 'packs', source.pack));
    const id = A.stringCount + i;
    const bundleId = m.bundles.count + i;
    asset.writeUInt32LE(bundleId, 0);
    asset.writeUInt32LE(id, 4);
    asset.writeUInt32LE(m.assets.count + i, 20);
    const crc = crc32(blob);
    bundle.writeBigInt64LE(BigInt(blob.length), 0);
    bundle.writeUInt32LE(crc, 8);
    bundle.writeUInt32LE(bundleId, 12);
    bundle.writeUInt32LE(m.packs.count + i, 32);
    bundle.writeBigInt64LE(0n, 36);
    bundle.writeUInt32LE(bundleId, 48);
    [...key.file, ...key.id].forEach((value, n) => packRecord.writeBigUInt64LE(value, n * 8));
    packRecord.writeBigInt64LE(BigInt(blob.length), 32);
    packRecord.writeUInt32LE(crc, 44);
    suffixes.assets.push(asset);
    suffixes.bundles.push(bundle);
    suffixes.keys.push(Buffer.from(cab, 'hex'));
    suffixes.packs.push(packRecord);
    // YooAsset looks up the lowercased full path in VString before resolving its manifest ID.
    plan.stringAppends.push({ id, text: clone.alias, hash: String(nativeHash(clone.alias.toLowerCase())) });
    put(A.files.cachePath(A.gameDir, 'default_package', key.name), null, blob);
  }
  put(A.manifestFile, m.buf, manifest.append(m, suffixes));
  fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify(plan, null, 2), { flag: 'wx' });
}

module.exports = { stage, stageClones };
