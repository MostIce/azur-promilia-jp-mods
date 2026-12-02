'use strict';
// Unity SerializedFiles (version 22, embedded type trees), as stored inside the game's bundles.
//
// Layout from UnityPy (MIT licence): SerializedFile.py, TypeTreeNode.py, CommonString.py.
//   header   u32 x4 (legacy), endian byte at 16, u32BE metadata size at 20, u64BE file size at 24,
//            u64BE data offset at 32, 8 reserved; then the metadata (little-endian):
//   metadata Unity version string, u32 platform, bool type trees, the types (class ID, stripped,
//            script index, script hash for MonoBehaviour, type hash, the type tree: node count,
//            string bytes, nodes (32 bytes each), strings, dependencies), the objects (path ID
//            aligned to 4, u64 offset from the data offset, u32 size, i32 type index), script
//            types, externals, reference types, user info.
// A type tree node: u16 version, u8 level, u8 flags, u32 type name, u32 name (bit 31: an offset
// into Unity's shared strings below), i32 size, i32 index, u32 meta flags (0x4000: align to 4),
// u64 reference type hash.
//
//   objects(buf)          [{ pathId, cls, at, size, type, root }] with .externals (CAB names)
//   read(buf, obj)        the object's fields as plain values
//   write(root, value)    the bytes of a value read with read() (for changed objects)
//   withObjects(buf, map) a copy of the file with some objects' bytes replaced (pathId -> Buffer)

const SHARED = [
  'AABB', 'AnimationClip', 'AnimationCurve', 'AnimationState', 'Array', 'Base', 'BitField', 'bitset', 'bool', 'char',
  'ColorRGBA', 'Component', 'data', 'deque', 'double', 'dynamic_array', 'FastPropertyName', 'first', 'float', 'Font',
  'GameObject', 'Generic Mono', 'GradientNEW', 'GUID', 'GUIStyle', 'int', 'list', 'long long', 'map', 'Matrix4x4f',
  'MdFour', 'MonoBehaviour', 'MonoScript', 'm_ByteSize', 'm_Curve', 'm_EditorClassIdentifier', 'm_EditorHideFlags',
  'm_Enabled', 'm_ExtensionPtr', 'm_GameObject', 'm_Index', 'm_IsArray', 'm_IsStatic', 'm_MetaFlag', 'm_Name',
  'm_ObjectHideFlags', 'm_PrefabInternal', 'm_PrefabParentObject', 'm_Script', 'm_StaticEditorFlags', 'm_Type',
  'm_Version', 'Object', 'pair', 'PPtr<Component>', 'PPtr<GameObject>', 'PPtr<Material>', 'PPtr<MonoBehaviour>',
  'PPtr<MonoScript>', 'PPtr<Object>', 'PPtr<Prefab>', 'PPtr<Sprite>', 'PPtr<TextAsset>', 'PPtr<Texture>',
  'PPtr<Texture2D>', 'PPtr<Transform>', 'Prefab', 'Quaternionf', 'Rectf', 'RectInt', 'RectOffset', 'second', 'set',
  'short', 'size', 'SInt16', 'SInt32', 'SInt64', 'SInt8', 'staticvector', 'string', 'TextAsset', 'TextMesh', 'Texture',
  'Texture2D', 'Transform', 'TypelessData', 'UInt16', 'UInt32', 'UInt64', 'UInt8', 'unsigned int', 'unsigned long long',
  'unsigned short', 'vector', 'Vector2f', 'Vector3f', 'Vector4f', 'm_ScriptingClassIdentifier', 'Gradient', 'Type*',
  'int2_storage', 'int3_storage', 'BoundsInt', 'm_CorrespondingSourceObject', 'm_PrefabInstance', 'm_PrefabAsset',
  'FileSize', 'Hash128', 'RenderingLayerMask',
];
const COMMON = new Map();
for (let i = 0, at = 0; i < SHARED.length; at += SHARED[i].length + 1, i++) COMMON.set(at, SHARED[i]);
// checked against offsets this game's files are known to use
for (const [at, name] of [[49, 'Array'], [106, 'data'], [161, 'float'], [427, 'm_Name'], [795, 'size'], [840, 'string'], [894, 'TypelessData']]) {
  if (COMMON.get(at) !== name) throw new Error('Unity shared string table is wrong.');
}

const ALIGN = 0x4000;
const align4 = (n) => Math.ceil(n / 4) * 4;
const SIGNED = new Set(['SInt8', 'SInt16', 'short', 'int', 'SInt32', 'long long', 'SInt64', 'char']);

/** Objects of a SerializedFile: [{ pathId, cls, at, size, type, root }], with .externals. */
function objects(buf) {
  if (buf.readUInt32BE(8) !== 22 || buf[16] !== 0) throw new Error('Unsupported serialized file.');
  const dataAt = Number(buf.readBigUInt64BE(32));
  let p = buf.indexOf(0, 48) + 1 + 4;
  if (!buf[p++]) throw new Error('The serialized file has no type trees.');
  const i32 = () => {
    const v = buf.readInt32LE(p);
    p += 4;
    return v;
  };
  const types = [];
  for (let i = 0, n = i32(); i < n; i++) {
    const cls = i32();
    p += 3 + (cls === 114 ? 16 : 0) + 16;
    const count = i32();
    const strings = i32();
    const na = p;
    const sa = na + count * 32;
    const text = (r) => (r & 0x80000000 ? COMMON.get(r & 0x7fffffff) || `#${r & 0x7fffffff}` : buf.toString('utf8', sa + r, buf.indexOf(0, sa + r)));
    const roots = [];
    const stack = [];
    for (let j = 0; j < count; j++) {
      const a = na + j * 32;
      const level = buf[a + 2];
      const node = { type: text(buf.readUInt32LE(a + 4)), name: text(buf.readUInt32LE(a + 8)), size: buf.readInt32LE(a + 12), flags: buf.readUInt32LE(a + 20), children: [] };
      stack.length = level;
      if (level) stack[level - 1].children.push(node);
      else roots.push(node);
      stack.push(node);
    }
    p = sa + strings;
    const deps = i32();
    p += deps * 4; // dependencies
    types.push({ cls, root: roots[0] });
  }
  const out = [];
  out.tableAt = null;
  for (let i = 0, n = i32(); i < n; i++) {
    p = align4(p);
    if (out.tableAt === null) out.tableAt = p;
    const t = types[buf.readInt32LE(p + 20)];
    out.push({ pathId: String(buf.readBigInt64LE(p)), entry: p, cls: t.cls, at: dataAt + Number(buf.readBigUInt64LE(p + 8)), size: buf.readUInt32LE(p + 16), type: t.root.type, root: t.root });
    p += 24;
  }
  for (let i = 0, n = i32(); i < n; i++) p = align4(p + 4) + 8; // script types
  out.externals = [];
  for (let i = 0, n = i32(); i < n; i++) {
    p = buf.indexOf(0, p) + 1 + 16 + 4;
    const end = buf.indexOf(0, p);
    out.externals.push(buf.toString('utf8', p, end).split('/').pop().toLowerCase());
    p = end + 1;
  }
  out.dataAt = dataAt;
  return out;
}

const isArray = (node) => node.children.length && node.children[0].type === 'Array';

/** One object's fields: numbers, strings, Buffers (byte arrays, TypelessData), 8-byte integers as strings. */
function read(buf, obj) {
  let at = obj.at;
  const end = obj.at + obj.size;
  function val(node) {
    let v;
    if (at > end) throw new Error('Object read past its end.');
    if (node.type === 'string') {
      const n = buf.readInt32LE(at);
      v = buf.toString('utf8', at + 4, at + 4 + n);
      at += 4 + n;
      if (node.children[0] && node.children[0].flags & ALIGN) at = align4(at);
    } else if (isArray(node)) {
      const arr = node.children[0];
      const n = buf.readInt32LE(at);
      at += 4;
      const el = arr.children[1];
      if (el.size === 1 && !el.children.length) {
        v = buf.subarray(at, at + n);
        at += n;
      } else {
        v = new Array(n);
        for (let k = 0; k < n; k++) v[k] = val(el);
      }
      if (arr.flags & ALIGN) at = align4(at);
    } else if (node.type === 'TypelessData') {
      const n = buf.readInt32LE(at);
      v = buf.subarray(at + 4, at + 4 + n);
      at += 4 + n;
    } else if (node.children.length) {
      v = {};
      for (const c of node.children) v[c.name] = val(c);
    } else {
      const s = node.size;
      const signed = SIGNED.has(node.type);
      if (node.type === 'float') v = buf.readFloatLE(at);
      else if (node.type === 'double') v = buf.readDoubleLE(at);
      else if (s === 1) v = signed ? buf.readInt8(at) : buf[at];
      else if (s === 2) v = signed ? buf.readInt16LE(at) : buf.readUInt16LE(at);
      else if (s === 4) v = signed || node.type !== 'unsigned int' && node.type !== 'UInt32' ? buf.readInt32LE(at) : buf.readUInt32LE(at);
      else if (s === 8) v = String(signed ? buf.readBigInt64LE(at) : buf.readBigUInt64LE(at));
      else v = null;
      at += Math.max(0, s);
    }
    if (node.flags & ALIGN) at = align4(at);
    return v;
  }
  return val(obj.root);
}

/** The bytes of `value` (as read() returns it) serialized with type tree `root`. */
function write(root, value) {
  const parts = [];
  let size = 0;
  const push = (b) => {
    parts.push(b);
    size += b.length;
  };
  const pad = () => {
    const n = align4(size) - size;
    if (n) push(Buffer.alloc(n));
  };
  const i32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeInt32LE(n);
    return b;
  };
  function put(node, v) {
    if (node.type === 'string') {
      const b = Buffer.from(v, 'utf8');
      push(i32(b.length));
      push(b);
      if (node.children[0] && node.children[0].flags & ALIGN) pad();
    } else if (isArray(node)) {
      const arr = node.children[0];
      const el = arr.children[1];
      push(i32(v.length));
      if (el.size === 1 && !el.children.length) push(Buffer.from(v));
      else for (const x of v) put(el, x);
      if (arr.flags & ALIGN) pad();
    } else if (node.type === 'TypelessData') {
      push(i32(v.length));
      push(Buffer.from(v));
    } else if (node.children.length) {
      for (const c of node.children) put(c, v[c.name]);
    } else {
      const s = node.size;
      const b = Buffer.alloc(Math.max(0, s));
      const signed = SIGNED.has(node.type);
      if (node.type === 'float') b.writeFloatLE(v);
      else if (node.type === 'double') b.writeDoubleLE(v);
      else if (s === 1) signed ? b.writeInt8(v) : (b[0] = v);
      else if (s === 2) signed ? b.writeInt16LE(v) : b.writeUInt16LE(v);
      else if (s === 4) b.writeUInt32LE(v >>> 0);
      else if (s === 8) signed ? b.writeBigInt64LE(BigInt(v)) : b.writeBigUInt64LE(BigInt(v));
      push(b);
    }
    if (node.flags & ALIGN) pad();
  }
  put(root, value);
  return Buffer.concat(parts, size);
}

/** A copy of the file with the objects in `changed` (pathId -> bytes) replaced; later objects move (8-byte aligned). */
function withObjects(buf, changed) {
  const list = objects(buf);
  const ordered = [...list].sort((a, b) => a.at - b.at);
  const head = Buffer.from(buf.subarray(0, list.dataAt));
  const chunks = [];
  let offset = 0;
  for (const o of ordered) {
    const pad = (8 - (offset % 8)) % 8;
    if (pad) chunks.push(Buffer.alloc(pad));
    offset += pad;
    const data = changed.has(o.pathId) ? changed.get(o.pathId) : buf.subarray(o.at, o.at + o.size);
    head.writeBigUInt64LE(BigInt(offset), o.entry + 8);
    head.writeUInt32LE(data.length, o.entry + 16);
    chunks.push(data);
    offset += data.length;
  }
  const out = Buffer.concat([head, ...chunks]);
  out.writeBigUInt64BE(BigInt(out.length), 24);
  return out;
}

module.exports = { SHARED, objects, read, write, withObjects };
