'use strict';
// The reskins as game files (a port of LUK.GG Studio's studio_appearance_runtime.py, MIT): the
// game picks a character's model through its rows in the unit table, so every unit row that uses
// the replaced prefab gets the donor's model, animation, bake, scale, photo pose and view/collision
// cells. Unit IDs, skills, stats, movement, weapons and behaviour stay the character's own.
// The patched table file and its package manifest are staged (plan.json + files, paths relative to
// the game folder) for the core's 'asset-packs' editor.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { relative } = require('./catalog');

// Model, pose and view fields only (as Studio's UNIT_FIELDS).
const UNIT_FIELDS = ['model', 'animatorConfig', 'animatorTimelinePreload', 'animBakeConfig', 'modelScale', 'photoPose', 'photoExpr',
  'colliderId', 'colliderParm', 'bloodBarNode', 'bloodBarPos', 'fallowCamShift', 'swimmingFollowCamShift', 'focusCamShift',
  'focusMountCamShift', 'CatchfollowCamShift'];
const SIZE = { int: 4, float: 4, bool: 4, string: 4, long: 8 };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * Stage the reskins into `outDir`. reskins: [{ character, outfit }] (appearance ids, outfit 'v:<id>');
 * rows: the catalog's appearances. Returns { stage, changed } (stage null when nothing changes).
 */
function stage(A, { reskins, rows, outDir }) {
  const byVariant = new Map(rows.map((r) => [r.variant, r]));
  const T = A.tables();
  const t = T.layout('unit');
  const col = new Map(t.names.map((n, i) => [n, i]));
  const fields = UNIT_FIELDS.filter((f) => col.has(f));
  if (!col.has('id') || !col.has('model')) throw new Error('The game\'s unit table has an unexpected layout.');
  const models = t.rows.map((r) => String(A.text(r[col.get('model')]) || '').split(','));
  const unitsUsing = (prefab) => {
    const rel = relative(prefab);
    return models.map((m, i) => (m.includes(rel) ? i : -1)).filter((i) => i >= 0);
  };
  const original = T.data;
  const data = Buffer.from(original);
  const touched = new Map();
  let changed = 0;
  const donorsUsed = new Map();
  const pairs = []; // for presentation.js: icons, character screen, cosmetics, weapon
  for (const r of reskins) {
    const source = byVariant.get(r.character);
    // 'v:<outfit>' or a custom version 'e:<outfit>#<n>': the unit rows take <outfit>'s model; a
    // custom version's edits are built into that outfit's own files (modbuild.js, reskinner.js)
    const [kind, rest] = String(r.outfit).split(':');
    const variant = kind === 'e' ? String(rest).split('#')[0] : rest;
    const target = byVariant.get(variant);
    if (!source || !target || (kind !== 'v' && kind !== 'e')) throw new Error(`${r.from || r.character} → ${r.to || r.outfit}: that outfit is no longer in the game. Choose it again.`);
    if (target.variant === source.variant) continue;
    if (!source.targets.includes(target.variant)) throw new Error(`${target.label} cannot replace ${source.label}: their rigs or animations do not match.`);
    if (byVariant.get(target.variant) && reskins.some((x) => x.character === target.variant && x.outfit !== `v:${target.variant}`)) {
      throw new Error(`${target.label} is reskinned itself, so it cannot also be shown in place of ${source.label}.`);
    }
    const sources = unitsUsing(source.prefab);
    const donors = unitsUsing(target.prefab);
    if (!sources.length || !donors.length) throw new Error(`${target.label} cannot replace ${source.label}: one of them has no unit row in the game.`);
    const snapshot = (i) => fields.map((f) => original.subarray(t.base + t.width * i + t.offsets[col.get(f)], t.base + t.width * i + t.offsets[col.get(f)] + SIZE[t.types[col.get(f)]]).toString('hex')).join();
    if (new Set(donors.map(snapshot)).size !== 1) throw new Error(`${target.label} has several different setups in the unit table; it cannot be used yet.`);
    const donor = donors.reduce((a, b) => (t.rows[b][col.get('id')] < t.rows[a][col.get('id')] ? b : a));
    donorsUsed.set(target.variant, true);
    const unitId = (i) => t.rows[i][col.get('id')];
    pairs.push({ source, target, sourceUnits: new Set(sources.map(unitId)), donorUnits: new Set(donors.map(unitId)) });
    for (const s of sources) {
      for (const f of fields) {
        const c = col.get(f);
        const n = SIZE[t.types[c]];
        const at = t.base + t.width * s + t.offsets[c];
        const from = t.base + t.width * donor + t.offsets[c];
        const value = original.subarray(from, from + n);
        if (touched.has(at) && !touched.get(at).equals(value)) throw new Error(`Two reskins change the same unit row (${source.label}).`);
        touched.set(at, Buffer.from(value));
        value.copy(data, at);
        changed++;
      }
    }
  }
  // how the outfits are shown in menus: their hero_clothing (and hero) rows take the donor's
  const shown = require('./presentation').apply(A, T, pairs, data, original, touched);
  if ((!changed || data.equals(original)) && !shown.strings.size) return { stage: null, changed: 0, notes: shown.notes };

  fs.rmSync(outDir, { recursive: true, force: true });
  // the texts of changed paths: given to the core's string-pool editor (reskinner.js edits())
  const strings = [...shown.strings].map(([id, text]) => ({ id, text }));
  if (data.equals(original)) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify({ files: [], strings }, null, 1));
    return { stage: outDir, changed: 0, cells: shown.cells, strings: strings.length, notes: shown.notes };
  }

  // the encrypted table file (same seed, so same size) and its manifest entry
  const mmap = A.core('formats/mmap-cipher');
  const manifest = A.core('formats/yooasset-manifest');
  const { crc32 } = A.core('formats/crc32');
  const packed = mmap.encode(data, T.seed);
  const tableOriginal = T.raw;
  const manifestFile = manifest.manifestFile(A.files.resDir(A.gameDir), 'raw_streaming_package');
  const manifestOriginal = A.original(manifestFile);
  const m = manifest.parse(manifestOriginal);
  const pack = manifest.packs(m).find((p) => `${p.name}.r` === path.basename(T.file));
  if (!pack) throw new Error('The table file is not in its manifest.');
  const bundles = [];
  for (let i = 0; i < m.bundles.count; i++) if (manifest.bundle(m, i).pack === pack.index) bundles.push(manifest.bundle(m, i));
  if (bundles.length !== 1 || bundles[0].offset !== 0 || bundles[0].size !== tableOriginal.length) throw new Error('The table file has an unexpected manifest entry.');
  const crc = crc32(packed);
  const manifestNew = manifest.withBundle(m, bundles[0].id, { size: packed.length, crc, offset: 0 }, packed.length, crc);

  const plan = { files: [], strings };
  const put = (file, before, after) => {
    const rel = path.relative(A.gameDir, file).split(path.sep).join('/');
    const to = path.join(outDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, after);
    plan.files.push({ path: rel, sha256_original: sha(before), sha256_new: sha(after), bytes: after.length });
  };
  put(T.file, tableOriginal, packed);
  put(manifestFile, manifestOriginal, manifestNew);
  fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(plan, null, 1));
  return { stage: outDir, changed, cells: shown.cells, strings: strings.length, notes: shown.notes };
}

module.exports = { stage, UNIT_FIELDS };
