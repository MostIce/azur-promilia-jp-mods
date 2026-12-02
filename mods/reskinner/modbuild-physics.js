
'use strict';
// MagicaCloth2 and carrier skinning after LUK.GG Studio's modbuild.py (MIT).
const crypto = require('crypto');
const { boneWorld, bonePaths, hash, transform, inverse, matTo, xyz, asVec, vec, norm, sub, transfer } = require('./modbuild-math');
const { weights } = require('./modbuild-mesh');
const SPRING = 10;
const GROUPS = ['chest', 'bust', 'butt', 'belly', 'thighs'];
const FIELDS = {
  springPower: [0.001, 0.5, 'springConstraint', 'springPower'],
  limitDistance: [0, 0.5, 'springConstraint', 'limitDistance'],
  normalLimitRatio: [0, 1, 'springConstraint', 'normalLimitRatio'],
  damping: [0, 1, 'damping', 'value'], gravity: [0, 10, 'gravity'], blendWeight: [0, 1, 'blendWeight'],
  localInertia: [0, 1, 'inertiaConstraint', 'localInertia'], worldInertia: [0, 1, 'inertiaConstraint', 'worldInertia'],
  movementSpeedLimit: [0, 20, 'inertiaConstraint', 'movementSpeedLimit', 'value'],
  localMovementSpeedLimit: [0, 20, 'inertiaConstraint', 'localMovementSpeedLimit', 'value'],
};
const scaleVec = (p, scale) => asVec(vec(p).map((v) => v * scale));
const nullRotation = () => ({ x: 0, y: 0, z: 0, w: 1 });
const unitScale = () => asVec([1, 1, 1]);
const pick = (nodes, value) => nodes.find((n) => n === value) ?? nodes[0];

function jiggleEntries(builder, bones) {
  const world = boneWorld(bones), path = bonePaths(bones);
  const names = new Map(bones.map((b) => [b.boneHash, b.boneName]));
  for (const b of bones) if (!builder.ancestry.has(b.boneHash)) builder.ancestry.set(b.boneHash, b.parentHash);
  return (builder.mod.jiggle || []).map((j) => {
    let parentHash = hash(j.parent) | 0;
    const seen = new Set();
    while (!world.has(parentHash) && builder.ancestry.has(parentHash) && !seen.has(parentHash)) {
      seen.add(parentHash);
      parentHash = builder.ancestry.get(parentHash);
    }
    const parent = world.get(parentHash);
    if (!parent) throw new Error('Missing jiggle parent ' + j.parent);
    const inverseParent = inverse(parent);
    // The homogeneous matrix-vector dot combines both column pairs before rounding.
    const local = [0, 4, 8].map((i) =>
      (inverseParent[i] * j.head[0] + inverseParent[i + 2] * j.head[2]) +
      (inverseParent[i + 1] * j.head[1] + inverseParent[i + 3]));
    const position = transform(parent, local);
    const matrix = parent.slice();
    [matrix[3], matrix[7], matrix[11]] = position;
    return {
      jiggle: { ...j, parent: names.get(parentHash) },
      bone: { boneName: j.bone, boneHash: hash(j.bone) | 0, parentHash,
        localPosition: asVec(local), localEulerAngles: asVec([0, 0, 0]), localScale: unitScale() },
      matrix, pathHash: hash(path(parentHash) + '/' + j.bone),
    };
  });
}

function skin(tree, layout, md, entries, edit) {
  const path = bonePaths(md.bones);
  const named = new Map(md.bones.map((b) => [hash(path(b.boneHash)), b.boneName]));
  const names = tree.m_BoneNameHashes.map((h) => named.get(h >>> 0));
  const base = names.length;
  entries.forEach(({ pathHash, matrix, bone }) => {
    tree.m_BoneNameHashes.push(pathHash);
    tree.m_BindPose.push(matTo(inverse(matrix)));
    tree.m_BonesAABB.push({ m_Min: asVec([0, 0, 0]), m_Max: asVec([0, 0, 0]) });
    if (!md.bones.some((b) => b.boneHash === bone.boneHash)) md.bones.push(bone);
    md.useBoneHashes.push(bone.boneHash);
  });
  if (!entries.length) return 0;
  const field = transfer(edit.lod0, edit.values, layout.channel(0, 0).rows(3));
  const wChannel = weights(layout), iChannel = layout.channel(13);
  const groups = edit.names.map((name) => {
    const by = new Map();
    entries.forEach(({ jiggle }, i) => {
      if (jiggle.group === name) by.set(jiggle.parent, base + i);
    });
    return names.map((n) => by.get(n));
  });
  const legacy = entries.map(({ jiggle }) => edit.names.indexOf(jiggle.bone));
  if (edit.carrier && !groups.some((g) => g.some((x) => x !== undefined))) return 0;
  let touched = 0;
  for (let r = 0; r < layout.n; r++) {
    const w = wChannel.row(r), ix = iChannel.row(r), row = field[r];
    const addW = [], addI = [];
    if (edit.carrier) {
      const take = w.map(() => 0), shares = [];
      groups.forEach((group, g) => {
        let best = -1, strongest = 0;
        for (let i = 0; i < w.length; i++) if (group[ix[i]] !== undefined && w[i] > strongest) {
          best = i;
          strongest = w[i];
        }
        if (best >= 0 && row[g] > 0.005) {
          shares.push([best, group[ix[best]], row[g]]);
          take[best] += row[g];
        }
      });
      if (shares.length) touched++;
      const scale = take.map((v) => v > 1 ? 1 / v : 1);
      for (const [i, slot, val] of shares) {
        addW.push(w[i] * val * scale[i]);
        addI.push(slot);
      }
      w.forEach((v, i) => { w[i] = v * (1 - take[i] * scale[i]); });
    } else {
      legacy.forEach((col, i) => { addW.push(col < 0 ? 0 : row[col]); addI.push(base + i); });
      if (Math.max(...addW) <= 0.005) continue;
      touched++;
      const keep = addW.reduce((v, x) => v * (1 - x), 1);
      w.forEach((v, i) => { w[i] = v * keep; });
    }
    const candidates = [...w, ...addW], slots = [...ix, ...addI];
    const order = candidates.map((_, i) => i).sort((a, b) => candidates[b] - candidates[a]).slice(0, w.length);
    const sum = Math.max(1e-9, order.reduce((v, i) => v + candidates[i], 0));
    wChannel.set(r, order.map((i) => candidates[i] / sum));
    iChannel.set(r, order.map((i) => candidates[i] ? slots[i] : 0));
  }
  return touched;
}

function clothHolder(builder, part) {
  const name = /ast_(1_\d+_cloth_\d+)_/.exec(part)?.[1];
  return name && builder.withField('Assets/ResourcesAssets/Character/MagicaCloth2/ast_' + name + '.asset',
    'magicaCloth2ComponentDatas');
}

function clothComponents(builder, part) {
  const holder = clothHolder(builder, part);
  if (!holder) return null;
  const all = [];
  for (const pointer of builder.read(holder).magicaCloth2ComponentDatas) {
    const ref = builder.resolve(holder, pointer);
    if (ref) all.push({ ref, value: builder.read(ref), pointer });
  }
  if (!all.length) throw new Error('Outfit has no MagicaCloth2 component: ' + part);
  const springs = all.filter((c) => c.value.clothType === SPRING);
  return { holder, chest: springs.find((c) => c.value.m_Name.endsWith('_XX')) || springs[0] || all[0], hasSpring: springs.length > 0 };
}

function applySettings(csd, params) {
  for (const [name, number] of Object.entries(params)) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, name) || !Number.isFinite(Number(number))) throw new Error('Unknown or invalid physics setting ' + name);
    const [lo, hi, ...keys] = FIELDS[name];
    const last = keys.pop();
    const target = keys.reduce((obj, k) => obj[k], csd);
    target[last] = Math.min(hi, Math.max(lo, Number(number)));
  }
}

function baseSpring(builder) {
  if (builder.spring) return builder.spring;
  const paths = [...builder.A.paths.keys()].filter((p) =>
    /^Assets\/ResourcesAssets\/Character\/MagicaCloth2\/ast_1_.*_cloth_.*\.asset$/.test(p)).sort();
  for (const asset of paths) {
    const holder = builder.withField(asset, 'magicaCloth2ComponentDatas');
    if (!holder) continue;
    for (const pointer of builder.read(holder).magicaCloth2ComponentDatas) {
      const ref = builder.resolve(holder, pointer);
      const spring = ref && builder.read(ref);
      if (spring?.clothType === SPRING) {
        builder.spring = spring;
        return spring;
      }
    }
  }
  throw new Error('The game has no BoneSpring template.');
}

function addPoint(comp, { bone, matrix }) {
  comp.rootTranHashList.push(bone.boneHash);
  comp.useTranHashList.push(bone.boneHash);
  comp.useTranPosList.push(bone.localPosition);
  comp.useTranQuaList.push(nullRotation());
  comp.useTranScaleList.push(unitScale());
  comp.selectionData.positions.push(asVec(xyz(matrix)));
  comp.selectionData.attributes.push({ Value: 1 });
}

function comparePointer(a, b) {
  if (a.m_FileID !== b.m_FileID) return a.m_FileID - b.m_FileID;
  const left = BigInt(a.m_PathID), right = BigInt(b.m_PathID);
  return left < right ? -1 : left > right ? 1 : 0;
}
const bundleRef = (b) => ({ b, obj: b.objects.find((o) => o.cls === 142) });
const rename = (name, suffix) => name.replace(/_[^_]*$/, '') + '_' + suffix;

function addSpring(builder, holder, chest, zone, entries, params) {
  const template = chest.value.clothType === SPRING ? chest.value : baseSpring(builder);
  const comp = builder.A.sf.read(builder.A.sf.write(chest.ref.obj.root, template), { ...chest.ref.obj, at: 0, size: Infinity });
  for (const key of ['m_GameObject', 'm_Enabled', 'm_Script', 'magicClothType']) {
    if (key in chest.value) comp[key] = chest.value[key];
  }
  const suffix = 'AP' + zone[0].toUpperCase() + zone.slice(1);
  comp.m_Name = rename(chest.value.m_Name, suffix);
  comp.nodeName = rename(chest.value.nodeName, suffix);
  comp.nodeHash = hash(comp.nodeName) | 0;
  comp.clothType = comp.clothSerializeData.clothType = SPRING;
  for (const key of ['rootTranHashList', 'useTranHashList', 'useTranPosList', 'useTranQuaList', 'useTranScaleList', 'colliderHashList']) comp[key] = [];
  comp.selectionData.positions = [];
  comp.selectionData.attributes = [];
  for (const entry of entries) addPoint(comp, entry);

  const { limitAxis = 'updown', ...fields } = params;
  const axis = { side: 0, updown: 1, frontback: 2 }[limitAxis];
  if (axis === undefined) throw new Error('Unknown spring limit axis ' + limitAxis);
  const counts = [0, 0, 0];
  for (const { matrix } of entries) {
    const basis = matrix.slice(axis * 4, axis * 4 + 3).map(Math.abs);
    counts[basis.indexOf(Math.max(...basis))]++;
  }
  comp.clothSerializeData.normalAxis = counts.indexOf(Math.max(...counts));
  applySettings(comp.clothSerializeData, fields);

  let id = crypto.createHash('sha1').update(comp.m_Name).digest().readBigInt64LE();
  const { b, obj } = chest.ref;
  const used = new Set([...builder.added.map((x) => x.pathId), ...(builder.previousAdded.get(b.id) || [])]);
  while (id === 0n || b.byId.has(String(id)) || used.has(String(id))) id++;
  const pathId = String(id);
  builder.added.push({ template: chest.ref, pathId, value: comp });

  const bundle = builder.tree(bundleRef(b));
  const local = { m_FileID: 0, m_PathID: pathId };
  const source = bundle.m_Container.find((p) => p.second.asset.m_PathID === obj.pathId);
  if (!source) throw new Error('Missing spring container entry.');
  const preloadIndex = bundle.m_PreloadTable.length;
  bundle.m_PreloadTable.push(comp.m_Script, local);
  bundle.m_Container.push({ first: rename(source.first, suffix) + '.asset',
    second: { preloadIndex, preloadSize: 2, asset: local } });
  bundle.m_Container.sort((a, b) => a.first < b.first ? -1 : a.first > b.first ? 1 : 0);

  const pointer = { m_FileID: chest.pointer.m_FileID, m_PathID: pathId };
  builder.tree(holder).magicaCloth2ComponentDatas.push(pointer);
  const list = builder.tree(bundleRef(holder.b));
  for (const { second } of list.m_Container) {
    if (second.asset.m_FileID !== 0 || second.asset.m_PathID !== holder.obj.pathId) continue;
    const { preloadIndex: start, preloadSize: size } = second;
    const span = list.m_PreloadTable.slice(start, start + size).concat(pointer).sort(comparePointer);
    list.m_PreloadTable.splice(start, size, ...span);
    second.preloadSize++;
    for (const { second: other } of list.m_Container) if (other !== second && other.preloadIndex > start) other.preloadIndex++;
  }
  builder.notes.push(zone + ': ' + entries.length + ' jiggle bones in ' + comp.m_Name);
}

function apply(builder, part, entries) {
  const { holder, chest, hasSpring } = clothComponents(builder, part);
  const settings = builder.mod.physics || {};
  const flat = Object.keys(settings).length > 0 && Object.keys(settings).every((k) => k in FIELDS);
  if (!flat && Object.keys(settings).some((k) => !GROUPS.includes(k))) throw new Error('Unknown physics group.');
  if (flat || builder.mod.physics_mode === 'shared') {
    const params = flat ? settings : settings.chest || {};
    if (!hasSpring) addSpring(builder, holder, chest, 'body', entries, params);
    else {
      const comp = builder.tree(chest.ref);
      for (const e of entries) if (!comp.useTranHashList.includes(e.bone.boneHash)) addPoint(comp, e);
      applySettings(comp.clothSerializeData, params);
    }
    return;
  }
  if (hasSpring && settings.chest) applySettings(builder.tree(chest.ref).clothSerializeData, settings.chest);
  const zones = new Map();
  for (const entry of entries) {
    const { zone } = entry.jiggle;
    if (!zones.has(zone)) zones.set(zone, []);
    zones.get(zone).push(entry);
  }
  for (const [zone, items] of zones) addSpring(builder, holder, chest, zone, items, settings[zone] || {});
}

function skirt(builder, scale) {
  let source;
  for (const part of builder.mod.parts) for (const [, ref] of builder.details(part)) {
    for (const md of builder.tree(ref).meshDatas) {
      const skirt = new Set(md.bones.filter((b) => b.boneName.toLowerCase().includes('skirt')).map((b) => b.boneHash));
      const selected = md.bones.filter((b) => skirt.has(b.boneHash) && skirt.has(b.parentHash));
      if (!selected.length) continue;
      const before = boneWorld(md.bones);
      for (const b of selected) b.localPosition = scaleVec(b.localPosition, scale);
      if (!source && part.includes('_cloth_')) {
        source = { part, before, after: boneWorld(md.bones), selected: new Set(selected.map((b) => b.boneHash)) };
      }
    }
  }
  if (!source) { builder.notes.push('Skirt length: no skirt bones in this outfit'); return; }
  const { part, before, after, selected } = source;
  const holder = clothHolder(builder, part);
  if (!holder) throw new Error('Missing skirt physics asset for ' + part);
  const moved = [...before.keys()].filter((h) => before.get(h).some((v, i) => Math.abs(v - after.get(h)[i]) > 1e-7));
  const movedSet = new Set(moved);
  for (const ptr of builder.read(holder).magicaCloth2ComponentDatas) {
    const ref = builder.resolve(holder, ptr);
    if (!ref || !builder.read(ref).useTranHashList.some((h) => movedSet.has(h))) continue;
    const tree = builder.tree(ref);
    tree.useTranHashList.forEach((h, i) => {
      if (selected.has(h)) tree.useTranPosList[i] = scaleVec(tree.useTranPosList[i], scale);
    });
    tree.selectionData.positions = tree.selectionData.positions.map((p) => {
      let best, distance = 1e-4;
      for (const h of moved) {
        const d = norm(sub(xyz(before.get(h)), vec(p)));
        if (d < distance) { distance = d; best = h; }
      }
      return best === undefined ? p : asVec(xyz(after.get(best)));
    });
  }
  builder.notes.push('Skirt length ×' + scale.toFixed(2) + ': ' + selected.size + ' bones moved');
}

module.exports = { clothComponents, jiggleEntries, skin, apply, skirt };
