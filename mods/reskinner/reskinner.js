'use strict';
// Reskinner: show another outfit (or another character's outfit) in place of a character's
// default outfit. The setting is a list of reskins, drawn by reskinner-page.js in the Mods popup:
//   [{ character, outfit, from, to }]
//   character  the default outfit to replace (an appearance id: its prefab name, e.g. pre_1_04_101003)
//   outfit     'v:<appearance id>', the outfit shown instead
//   from, to   their names, for the section's brief
//
// Everything is read from the installed game (game-assets.js, catalog.js, models.js; in worker
// threads, worker.js). prepare() stages the patched unit table (build.js), and edits() hands it to
// the core ('asset-packs'), which writes it like every other mod's edits: kept until switched off,
// and put back by Remove all mods. Edit in Blender opens the outfit in the Blender installed on
// this computer.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const APPEARANCE = /^[A-Za-z0-9_.-]{1,120}$/;
const OUTFIT = /^[ve]:[A-Za-z0-9_.-]{1,120}$/;
const CATALOG_VERSION = 2; // bump when catalog.js changes what it lists
const MODEL_VERSION = 1; // bump when models.js changes the previews

// ---------------------------------------------------------------- the setting

/** The valid reskins of a settings value, one per character. */
function reskins(settings) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(settings.reskins) ? settings.reskins : []) {
    if (!r || !APPEARANCE.test(r.character) || !OUTFIT.test(r.outfit) || seen.has(r.character)) continue;
    seen.add(r.character);
    out.push({ character: r.character, outfit: r.outfit, from: String(r.from || r.character).slice(0, 80), to: String(r.to || r.outfit).slice(0, 120) });
  }
  return out;
}

const active = ({ settings }) => reskins(settings).length > 0;
const brief = ({ settings }) => {
  const list = reskins(settings);
  return list.length === 1 ? `${list[0].from} → ${list[0].to}` : list.length ? `${list.length} reskins` : '';
};
const badge = ({ settings }) => (reskins(settings).length ? `Reskins: ${reskins(settings).length}` : '');

// ---------------------------------------------------------------- work in worker threads

const where = (dir) => {
  const modDir = path.resolve(dir, '..', '..');
  const folder = require(path.join(modDir, 'core', 'system', 'mod-folder'));
  const gameDir = folder.loadSettings(modDir).gameDir || null;
  return { modDir, gameDir, own: path.join(folder.dataDir(modDir), 'reskinner') };
};

const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');

/** The game build and translation the catalog and previews depend on. */
function gameKey(modDir, gameDir) {
  let builds = null;
  try {
    builds = require(path.join(modDir, 'core', 'game-files', 'locate-game-files')).manifestBuilds(gameDir);
  } catch {}
  let translation = null;
  try {
    const st = fs.statSync(path.join(modDir, 'mods', 'localization', 'translations', 'en.csv'));
    translation = [st.size, st.mtimeMs];
  } catch {}
  return JSON.stringify([builds, translation]);
}

let queue = Promise.resolve();
/** One job at a time (they read the same large files); `queued` false runs it at once. */
function work(dir, job, data, log = () => {}, queued = true) {
  const { modDir, gameDir } = where(dir);
  const run = () =>
    new Promise((resolve, reject) => {
      if (!gameDir) throw new Error('The game folder is not known yet. Start the launcher once with the game installed.');
      const { Worker } = require('worker_threads');
      const w = new Worker(path.join(dir, 'worker.js'), { workerData: { job, modDir, gameDir, ...data } });
      w.on('message', (m) => {
        if (m.log) log(m.log);
        if (m.done !== undefined) resolve(m.done);
        if (m.error) {
          if (m.stack) log(`Reskinner ${job}: ${m.stack}`);
          reject(new Error(m.error));
        }
      });
      w.on('error', reject);
      w.on('exit', (code) => code && reject(new Error(`The Reskinner stopped unexpectedly (${code}).`)));
    });
  if (!queued) return run();
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

/** The catalog, made once per game build and translation (data\reskinner\catalog.json). */
async function catalogOf(dir, log) {
  const { modDir, gameDir, own } = where(dir);
  const file = path.join(own, 'catalog.json');
  const key = JSON.stringify([CATALOG_VERSION, gameKey(modDir, gameDir)]);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.key === key) return saved.catalog;
  } catch {}
  const catalog = await work(dir, 'catalog', {}, log);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ key, catalog }));
  return catalog;
}

// ---------------------------------------------------------------- building

/**
 * Before a build: stage the unit table with the reskins (data\reskinner\stage). A launcher or game
 * start with the same reskins and game reuses the staged files.
 */
async function prepare({ settings, dir, log }) {
  // the launcher has started: index the game in a worker thread now, so the first preview is quick
  if (!priming) prime(dir, log);
  const list = reskins(settings).map(({ character, outfit, from, to }) => ({ character, outfit, from, to }));
  if (!list.length) return {};
  const { modDir, gameDir, own } = where(dir);
  const out = path.join(own, 'stage');
  const lastFile = path.join(own, 'last-stage.json');
  const key = JSON.stringify([list.map((r) => [r.character, r.outfit]), gameKey(modDir, gameDir), CATALOG_VERSION]);
  try {
    const last = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
    const plan = fs.readFileSync(path.join(out, 'plan.json'));
    if (last.key === key && last.plan === sha(plan)) return { inputs: { stage: out }, fingerprint: last.plan };
  } catch {}
  const catalog = await catalogOf(dir, log);
  const r = await work(dir, 'stage', { reskins: list, rows: catalog.appearances, out }, log);
  if (!r.stage) return {};
  const planSha = sha(fs.readFileSync(path.join(out, 'plan.json')));
  fs.writeFileSync(lastFile, JSON.stringify({ key, plan: planSha }));
  log(`Reskinner: ${list.length} reskin${list.length > 1 ? 's' : ''} staged (${r.changed} unit table cells).`);
  return { inputs: { stage: out }, fingerprint: planSha };
}

// ---------------------------------------------------------------- unpacking (data\reskinner)
//
// At launcher start (the first prepare()), a worker thread lists the outfits, makes the icons and
// indexes the game's files (the slow step, once per game version). The preview models are
// unpacked when the player first asks for a preview: all of them, by a few workers at once, the
// one being looked at first. Later previews read the unpacked files.

let priming = null;
function prime(dir, log) {
  if (priming) return priming;
  priming = (async () => {
    status.phase = 'index';
    const catalog = await catalogOf(dir, log);
    await work(dir, 'prime', {}, log, false); // beside the queue: a build never waits for it
    await calls.icons({ dir, log }, [...new Set(catalog.appearances.map((r) => r.id))]);
  })();
  priming
    .catch((e) => {
      log(`Reskinner: preparing the lists stopped: ${e.message}`);
      priming = null; // tried again next time
    })
    .finally(() => {
      if (status.phase === 'index') status.phase = 'idle';
    });
  return priming;
}

const status = { phase: 'idle', done: 0, total: 0 }; // what the preview pane shows while unpacking
let pool = null; // { queue: [{ variant, out, parts }], waiting: Map(out -> [resolve, reject]) }

/** The preview file of `variant`, unpacking every missing preview first if needed. */
async function unpacked(dir, variant, log) {
  const { modDir, gameDir } = where(dir);
  const file = modelPath(dir, modDir, gameDir, variant);
  if (fs.existsSync(file)) return file;
  if (priming) await priming.catch(() => {});
  if (!pool) startPool(dir, await catalogOf(dir, log), log);
  if (fs.existsSync(file)) return file;
  // this one next
  const at = pool.queue.findIndex((j) => j.out === file);
  if (at > 0) pool.queue.unshift(...pool.queue.splice(at, 1));
  if (at < 0 && !pool.waiting.has(file)) throw new Error('That outfit is no longer in the game.');
  return new Promise((resolve, reject) => {
    if (!pool.waiting.has(file)) pool.waiting.set(file, []);
    pool.waiting.get(file).push([resolve, reject]);
  });
}

function startPool(dir, catalog, log) {
  const { modDir, gameDir, own } = where(dir);
  const models = path.join(own, 'models');
  const jobs = catalog.appearances
    .map((r) => ({ variant: r.variant, parts: r.parts, out: modelPath(dir, modDir, gameDir, r.variant) }))
    .filter((j) => !fs.existsSync(j.out));
  // previews of an older game version
  const current = new Set(catalog.appearances.map((r) => path.basename(modelPath(dir, modDir, gameDir, r.variant))));
  try {
    for (const n of fs.readdirSync(models)) if (!current.has(n)) fs.rmSync(path.join(models, n), { force: true });
  } catch {}
  pool = { queue: jobs, waiting: new Map() };
  const p = pool;
  status.phase = 'models';
  status.done = 0;
  status.total = jobs.length;
  const started = Date.now();
  // a few workers (each holds the game's file list, ~150 MB), leaving the launcher a core
  const count = Math.max(1, Math.min(3, require('os').cpus().length - 1, jobs.length));
  const { Worker } = require('worker_threads');
  let running = count;
  const settle = (out, error) => {
    for (const [resolve, reject] of p.waiting.get(out) || []) error ? reject(error) : resolve(out);
    p.waiting.delete(out);
  };
  const finish = () => {
    if (--running) return;
    for (const out of [...p.waiting.keys()]) settle(out, new Error('The preview could not be made.'));
    status.phase = 'idle';
    log(`Reskinner: unpacked ${status.done} outfit previews in ${Math.round((Date.now() - started) / 1000)} s.`);
    pool = null;
  };
  for (let i = 0; i < count; i++) {
    const w = new Worker(path.join(dir, 'worker.js'), { workerData: { job: 'previews', modDir, gameDir } });
    const next = () => {
      const job = p.queue.shift();
      if (!job) {
        w.terminate();
        return;
      }
      w.postMessage({ parts: job.parts, out: job.out });
    };
    w.on('message', (m) => {
      if (m.ready) return next();
      if (m.made) {
        status.done++;
        settle(m.made);
      } else if (m.failed) {
        status.done++;
        log(`Reskinner: no preview for ${path.basename(m.failed)}: ${m.error}`);
        settle(m.failed, new Error(m.error));
      }
      next();
    });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      finish();
    };
    w.on('error', (e) => {
      log(`Reskinner: a preview worker stopped: ${e.message}`);
      end();
    });
    w.on('exit', end);
  }
}

/** The staged files, written by the core with the other mods' edits. */
const edits = ({ inputs }) => (inputs && inputs.stage ? { 'asset-packs': (editor) => editor.add(inputs.stage) } : {});

// ---------------------------------------------------------------- Blender

/** Values named `name` under a registry key and its subkeys (reg.exe; `view` 64 or 32). */
function regValues(key, name, view) {
  try {
    const out = childProcess.execFileSync('reg.exe', ['query', key, '/s', '/v', name, `/reg:${view}`], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).map((l) => /^\s+\S+\s+REG_(?:EXPAND_)?SZ\s+(.+)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());
  } catch {
    return [];
  }
}

/**
 * The newest installed Blender (blender.exe), or null. The launcher is a 32-bit program: its
 * %ProgramFiles% is "Program Files (x86)" and it sees the 32-bit registry, so the 64-bit folders
 * and registry view are asked for explicitly.
 */
function findBlender() {
  const env = process.env;
  const exes = new Set();
  const add = (p) => p && exes.add(path.normalize(p.replace(/^"|"$/g, '')));
  // Blender's installer: <Program Files>\Blender Foundation\Blender <version>\blender.exe
  const roots = [env.ProgramW6432, 'C:\\Program Files', env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')];
  for (const root of new Set(roots.filter(Boolean))) {
    const base = path.join(root, 'Blender Foundation');
    let names = [];
    try {
      names = fs.readdirSync(base);
    } catch {}
    for (const n of names) add(path.join(base, n, 'blender.exe'));
  }
  // installed programs (any folder the user chose) and the .blend file association
  for (const view of [64, 32]) {
    for (const hive of ['HKLM', 'HKCU']) {
      const uninstall = `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall`;
      for (const loc of regValues(uninstall, 'InstallLocation', view)) if (/blender/i.test(loc)) add(path.join(loc, 'blender.exe'));
    }
    for (const cmd of regValues('HKCR\\blendfile\\shell\\open\\command', '', view)) {
      const m = /^"?([^"]*?blender(?:-launcher)?\.exe)"?/i.exec(cmd);
      if (m) add(m[1].replace(/blender-launcher\.exe$/i, 'blender.exe'));
    }
  }
  // Steam (every library) and the Microsoft Store's command alias
  const steamRoots = new Set(['C:\\Program Files (x86)\\Steam', ...regValues('HKCU\\Software\\Valve\\Steam', 'SteamPath', 64)]);
  for (const s of [...steamRoots]) {
    try {
      const vdf = fs.readFileSync(path.join(s, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) steamRoots.add(m[1].replace(/\\\\/g, '\\'));
    } catch {}
  }
  for (const s of steamRoots) add(path.join(s, 'steamapps', 'common', 'Blender', 'blender.exe'));
  if (env.LOCALAPPDATA) add(path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'blender.exe'));

  const found = [...exes].filter((exe) => fs.existsSync(exe)).map((exe) => ({ exe, version: (/Blender\s*([\d.]+)/i.exec(exe) || [0, '0'])[1] }));
  const v = (s) => s.split('.').map(Number);
  found.sort((a, b) => {
    const x = v(a.version);
    const y = v(b.version);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  });
  return found.length ? found[0].exe : null;
}

const IMPORT = [
  'import bpy, sys',
  'glb = sys.argv[sys.argv.index("--") + 1]',
  'bpy.ops.wm.read_factory_settings(use_empty=True)',
  'bpy.ops.import_scene.gltf(filepath=glb)',
].join('\n');

// ---------------------------------------------------------------- calls from reskinner-page.js

const calls = {
  /** Every complete appearance: [{ variant, id, name, label, kind, targets, ... }]. */
  async catalog({ dir, log }) {
    const c = await catalogOf(dir, log);
    prime(dir, log); // when the launcher started without a build
    return { appearances: c.appearances.map(({ variant, id, name, label, sub, kind, skin, targets }) => ({ variant, id, name, label, sub, kind, skin, targets, edit: '' })) };
  },

  /** Character icons as PNG bytes, { <character id>: bytes | null }, made once from the game. */
  async icons({ dir, log }, ids) {
    const { own } = where(dir);
    const out = path.join(own, 'icons');
    const wanted = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d{1,12}$/.test(id));
    const missing = wanted.filter((id) => !fs.existsSync(path.join(out, `${id}.png`)) && !fs.existsSync(path.join(out, `${id}.none`)));
    if (missing.length) await work(dir, 'icons', { ids: missing, out }, log);
    const result = {};
    for (const id of wanted) {
      try {
        result[id] = fs.readFileSync(path.join(out, `${id}.png`));
      } catch {
        result[id] = null;
      }
    }
    return result;
  },

  /** An outfit as .glb bytes for the preview (unpacked once per game version). */
  async model({ dir, log }, outfit) {
    const file = await modelFile(dir, outfit, log);
    return fs.readFileSync(file);
  },

  /** What the preview pane says while it waits: { phase: 'idle' | 'index' | 'models', done, total }. */
  unpacking() {
    return { ...status };
  },

  /** Open an outfit in the installed Blender. */
  async edit({ dir, log }, outfit) {
    const blender = findBlender();
    if (!blender) throw new Error('Blender was not found. Install Blender from blender.org (or the Microsoft Store / Steam), then try again.');
    const file = await modelFile(dir, outfit, log);
    const { own } = where(dir);
    const script = path.join(own, 'blender-import.py');
    fs.writeFileSync(script, IMPORT);
    childProcess.spawn(blender, ['--python', script, '--', file], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    log(`Opened ${outfit} in ${blender}.`);
    return { message: 'Opened in Blender. Saving changes back into the game comes in a later update.' };
  },
};

/** Where an outfit's preview is kept: models\<appearance>-<game version tag>.glb. */
function modelPath(dir, modDir, gameDir, variant) {
  const tag = sha(JSON.stringify([MODEL_VERSION, gameKey(modDir, gameDir)])).slice(0, 12);
  return path.join(where(dir).own, 'models', `${variant}-${tag}.glb`);
}

async function modelFile(dir, outfit, log) {
  if (!OUTFIT.test(outfit || '') || !outfit.startsWith('v:')) throw new Error('Unknown outfit.');
  return unpacked(dir, outfit.slice(2), log);
}

module.exports = { active, brief, badge, prepare, edits, calls };
