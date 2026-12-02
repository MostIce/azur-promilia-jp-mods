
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

// A pack's name is its 16-byte key: two u64 halves, each written in base 38 (yooasset-manifest.js).
const ALPHABET = '\x000123456789abcdefghijklmnopqrstuvwxyz.';
function half(v) {
  let s = '';
  for (; v; v /= 38n) s = ALPHABET[Number(v % 38n)] + s;
  return s;
}

/**
 * A new pack name for the changed copy of `name`: the same for the same pack (so a rebuild
 * replaces its own file), 11 + 11 characters of 0-9a-z, never a name the game uses.
 */
function addedName(name, taken, exists) {
  for (let salt = 0; ; salt++) {
    const h = crypto.createHash('sha256').update(`luk-reskinner:${name}:${salt}`).digest();
    const value = (at) => {
      let v = 0n;
      for (let i = 0; i < 11; i++) v = v * 38n + BigInt(1 + (h[at + i] % 36));
      return v;
    };
    const a = value(0);
    const b = value(11);
    const full = half(a) + half(b);
    if (!taken.has(full) && !exists(full)) {
      taken.add(full);
      return { a, b, name: full };
    }
  }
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
  function put(file, before, after) {
    if (before && after.equals(before)) return;
    if (!relative(A.gameDir, file)) throw new Error('Stage target is outside the game directory.');
    const rel = path.relative(A.gameDir, file);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, after, { flag: 'wx' });
    plan.files.push({ path: rel.split(path.sep).join('/'), sha256_original: before ? digest('sha256', before) : null,
      sha256_new: digest('sha256', after), bytes: after.length, ...(before ? {} : { added: true }) });
  }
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
      updated.writeBigUInt64LE(key.a, rec + 16);
      updated.writeBigUInt64LE(key.b, rec + 24);
      const added = A.files.cachePath(A.gameDir, 'default_package', key.name);
      put(added, null, output);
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
  fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(plan, null, 2), { flag: 'wx' });
}

module.exports = { stage };
