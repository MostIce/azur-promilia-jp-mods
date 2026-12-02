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
// this computer: it makes a custom copy of the outfit ("Custom 1", data\reskinner\customs), and
// saving in Blender saves that copy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const APPEARANCE = /^[A-Za-z0-9_.-]{1,120}$/;
const OUTFIT = /^(?:v:[A-Za-z0-9_.-]{1,120}|e:[A-Za-z0-9_.-]{1,120}#\d{1,4})$/; // e: a custom version, <variant>#<n>
const CATALOG_VERSION = 3; // bump when catalog.js changes what it lists
const MODEL_VERSION = 2; // bump when models.js changes the previews (2: 256 px textures)
const MODELS_CAP = 100 * 1024 * 1024; // preview files kept (least recently shown removed first)
const PREVIEW_IDLE = 60 * 1000; // preview workers close this long after the last request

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

/** The game build the catalog and previews depend on (names are translated when read: catalog.labels). */
function gameKey(modDir, gameDir) {
  let builds = null;
  try {
    builds = require(path.join(modDir, 'core', 'game-files', 'locate-game-files')).manifestBuilds(gameDir);
  } catch {}
  return JSON.stringify([builds]);
}

const labelled = (dir, catalog) => require('./catalog').labels(catalog.appearances, where(dir).modDir);

let queue = Promise.resolve();
/** One job at a time (they read the same large files); `queued` false runs it at once. */
function work(dir, job, data, log = () => {}, queued = true) {
  const { modDir, gameDir } = where(dir);
  const run = () =>
    new Promise((resolve, reject) => {
      if (!gameDir) throw new Error('The game folder is not known yet. Start the launcher once with the game installed.');
      const { Worker } = require('worker_threads');
      const w = new Worker(path.join(dir, 'worker.js'), { workerData: { job, modDir, gameDir, ...data } });
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      w.on('message', (m) => {
        if (m.log) log(m.log);
        if (m.done !== undefined) done(resolve, m.done);
        if (m.error) {
          if (m.stack) log(`Reskinner ${job}: ${m.stack}`);
          done(reject, new Error(m.error));
        }
      });
      w.on('error', (e) => done(reject, e));
      // an exit before { done } or { error } (even a clean one) ends the job
      w.on('exit', (code) => done(reject, new Error(`The Reskinner stopped unexpectedly (${code}).`)));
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
  const list = reskins(settings).map(({ character, outfit, from, to }) => ({ character, outfit, from, to }));
  const { modDir, gameDir, own } = where(dir);
  // a Reskinner user (a reskin, or the section opened before): get the lists and index ready in
  // worker threads now, so the first preview is quick; anyone else pays nothing
  if (!priming && (list.length || fs.existsSync(path.join(own, USED)))) prime(dir, log);
  if (!list.length) return {};
  const out = path.join(own, 'stage');
  const lastFile = path.join(own, 'last-stage.json');
  const key = JSON.stringify([list.map((r) => [r.character, r.outfit]), gameKey(modDir, gameDir), CATALOG_VERSION]);
  try {
    const last = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
    const plan = fs.readFileSync(path.join(out, 'plan.json'));
    if (last.key === key && last.plan === sha(plan)) return { inputs: { stage: out }, fingerprint: last.plan };
  } catch {}
  const catalog = await catalogOf(dir, log);
  const r = await work(dir, 'stage', { reskins: list, rows: labelled(dir, catalog).appearances, out }, log);
  if (!r.stage) return {};
  const planSha = sha(fs.readFileSync(path.join(out, 'plan.json')));
  fs.writeFileSync(lastFile, JSON.stringify({ key, plan: planSha }));
  log(`Reskinner: ${list.length} reskin${list.length > 1 ? 's' : ''} staged (${r.changed} unit table cells).`);
  return { inputs: { stage: out }, fingerprint: planSha };
}

// ---------------------------------------------------------------- previews (data\reskinner)
//
// Nothing runs for a player who never opens the Reskinner section: its first catalog call writes
// data\reskinner\used, and from then on each launcher start (prepare) gets the lists ready. The
// first time per game version the game's files are indexed (the CAB index) by a few worker
// threads at once. Previews are exported when they are asked for, by one or two workers that stay
// open for a minute after the last request; the newest request goes first and requests the page
// no longer waits for are dropped. models\ keeps the latest ~100 MB of previews.

const USED = 'used'; // data\reskinner\used: the player has opened the Reskinner section

let priming = null;
function prime(dir, log) {
  if (priming) return priming;
  priming = (async () => {
    const catalog = await catalogOf(dir, log);
    await ensureIndex(dir, log);
    await calls.icons({ dir, log }, [...new Set(catalog.appearances.map((r) => r.id))]);
  })();
  priming.catch((e) => {
    log(`Reskinner: preparing the lists stopped: ${e.message}`);
    priming = null; // tried again next time
  });
  return priming;
}

const status = { phase: 'idle' }; // what the preview pane shows while it waits ('index': the first time)

/** The CAB index file this game build needs (data\reskinner\cab-index-<build>.bin), or null. */
function indexPath(dir) {
  const { modDir, gameDir, own } = where(dir);
  try {
    const manifest = require(path.join(modDir, 'core', 'formats', 'yooasset-manifest'));
    const files = require(path.join(modDir, 'core', 'game-files', 'locate-game-files'));
    const m = manifest.manifestFile(files.resDir(gameDir), 'default_package');
    return m ? path.join(own, `cab-index-${path.basename(m, '.bytes')}.bin`) : null;
  } catch {
    return null;
  }
}

/** Index the game's files once per game version, in a few worker threads at once. */
let indexing = null;
function ensureIndex(dir, log) {
  const file = indexPath(dir);
  if (file && fs.existsSync(file)) return Promise.resolve();
  if (indexing) return indexing;
  indexing = (async () => {
    status.phase = 'index';
    const started = Date.now();
    const of = Math.max(1, Math.min(3, require('os').cpus().length - 1));
    const parts = await Promise.all(Array.from({ length: of }, (_, part) => work(dir, 'index-part', { part, of }, log, false)));
    const made = parts.filter((p) => p.entries);
    if (made.length === of) {
      require('./game-assets').writeIndexFile(made[0].file, made[0].count, made.map((p) => Buffer.from(p.entries.buffer, p.entries.byteOffset, p.entries.byteLength)));
      log(`Reskinner: indexed the game's files in ${((Date.now() - started) / 1000).toFixed(1)} s (${of} workers).`);
    }
  })();
  indexing
    .catch((e) => log(`Reskinner: indexing the game's files stopped: ${e.message}`))
    .finally(() => {
      indexing = null;
      status.phase = 'idle';
    });
  return indexing;
}

const previews = { workers: [], queue: [], idle: 0 }; // queue: [{ out, parts, waiters: [[resolve, reject]] }]

/** The preview file of `variant`, exported now if it is not there yet. */
async function unpacked(dir, variant, log) {
  const { modDir, gameDir } = where(dir);
  const file = modelPath(dir, modDir, gameDir, variant);
  if (fs.existsSync(file)) return file;
  if (priming) await priming.catch(() => {});
  await ensureIndex(dir, log);
  if (fs.existsSync(file)) return file;
  const row = (await catalogOf(dir, log)).appearances.find((r) => r.variant === variant);
  if (!row) throw new Error('That outfit is no longer in the game.');
  return new Promise((resolve, reject) => {
    const busy = previews.workers.find((w) => w.job && w.job.out === file);
    const queued = previews.queue.find((j) => j.out === file);
    if (busy || queued) {
      (busy ? busy.job : queued).waiters.push([resolve, reject]);
      return;
    }
    // the newest request wins: requests not started yet are dropped (the page moved on)
    for (const j of previews.queue.splice(0)) for (const [, no] of j.waiters) no(new Error('Skipped for a newer preview.'));
    previews.queue.push({ out: file, parts: row.parts, waiters: [[resolve, reject]] });
    pump(dir, log);
  });
}

function pump(dir, log) {
  clearTimeout(previews.idle);
  const { modDir, gameDir } = where(dir);
  const most = Math.max(1, Math.min(2, require('os').cpus().length - 1));
  // a worker for a waiting request when every open one is busy
  if (previews.queue.length && previews.workers.every((w) => w.job) && previews.workers.length < most) {
    const { Worker } = require('worker_threads');
    const w = { worker: new Worker(path.join(dir, 'worker.js'), { workerData: { job: 'previews', modDir, gameDir } }), ready: false, job: null };
    previews.workers.push(w);
    const settle = (error) => {
      const job = w.job;
      w.job = null;
      if (!job) return;
      for (const [yes, no] of job.waiters) error ? no(error) : yes(job.out);
    };
    w.worker.on('message', (m) => {
      if (m.ready) w.ready = true;
      else if (m.made) {
        settle(null);
        tidyModels(dir, m.made);
      } else if (m.failed) {
        log(`Reskinner: no preview for ${path.basename(m.failed)}: ${m.error}`);
        settle(new Error(m.error));
      }
      pump(dir, log);
    });
    const gone = (e) => {
      previews.workers = previews.workers.filter((x) => x !== w);
      settle(e || new Error('The preview could not be made.'));
      pump(dir, log);
    };
    w.worker.on('error', (e) => {
      log(`Reskinner: a preview worker stopped: ${e.message}`);
      gone(e);
    });
    w.worker.on('exit', () => gone(null));
  }
  for (const w of previews.workers) {
    if (!w.ready || w.job || !previews.queue.length) continue;
    w.job = previews.queue.shift();
    w.worker.postMessage({ parts: w.job.parts, out: w.job.out });
  }
  // close the workers a minute after the last request (each holds the game's file list)
  if (!previews.queue.length && previews.workers.every((w) => !w.job)) {
    previews.idle = setTimeout(() => {
      for (const w of previews.workers) if (!w.job) w.worker.terminate();
    }, PREVIEW_IDLE);
    if (previews.idle.unref) previews.idle.unref();
  }
}

/** After a preview is written: drop other game versions' previews, then the least recently shown above MODELS_CAP. */
function tidyModels(dir, keep) {
  const { modDir, gameDir, own } = where(dir);
  const models = path.join(own, 'models');
  const tag = path.basename(modelPath(dir, modDir, gameDir, 'x')).slice(2); // "-<tag>.glb"
  let list = [];
  try {
    list = fs.readdirSync(models).map((n) => {
      const f = path.join(models, n);
      const st = fs.statSync(f);
      return { f, n, size: st.size, time: st.mtimeMs };
    });
  } catch {
    return;
  }
  for (const x of list) {
    // another worker may be writing a .writing file now: only an old one is left from a crash
    if (x.n.endsWith('.writing') ? Date.now() - x.time > 5 * 60 * 1000 : !x.n.endsWith(tag)) fs.rmSync(x.f, { force: true });
  }
  list = list.filter((x) => x.n.endsWith(tag)).sort((a, b) => a.time - b.time);
  let total = list.reduce((t, x) => t + x.size, 0);
  for (const x of list) {
    if (total <= MODELS_CAP) break;
    if (path.resolve(x.f) === path.resolve(keep)) continue;
    fs.rmSync(x.f, { force: true });
    total -= x.size;
  }
}

/** The staged files, written by the core with the other mods' edits. */
const edits = ({ inputs }) => (inputs && inputs.stage ? { 'asset-packs': (editor) => editor.add(inputs.stage) } : {});

// ---------------------------------------------------------------- Blender

// Which Blender: blender.js (installed, Steam, Microsoft Store, LUK.GG Studio's, or the one the
// player located), checked with --version before it is used.
const blenders = require('./blender');

// Run by Blender with: -- <custom .glb> <its .blend> <ready file> build|open. Two steps, as
// LUK.GG Studio does it (a windowed Blender has no usable context while its start-up script runs,
// so the glTF importer fails there):
//   build (Blender --background, a new custom version): the rigged .glb (models.js exportRigged)
//     becomes an edit project set up as Studio's open_character.py does (MIT): the armature
//     "Skeleton" drawn as sticks, meshes named after the game's meshes, textured view framed on
//     the character, saved as the .blend beside the .glb (so Ctrl+S needs no file dialog);
//   open (the windowed Blender, started on that .blend): every save of the .blend (not Save As
//     Copy) exports the scene (armature, weights and mesh extras) back into the .glb, which the
//     preview and lists show; a failed export says so in Blender and keeps the last good .glb.
// The ready file says "ok" once the step is done, or "error <why>".
const BLENDER_SCRIPT = String.raw`
import bpy, math, os, sys, traceback
from mathutils import Euler, Vector
args = sys.argv[sys.argv.index("--") + 1:]
glb, blend, ready = args[0], args[1], args[2]
fresh = "build" in args[3:]

def tell(text):
    tmp = ready + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, ready)

def setup():
    for coll in list(bpy.data.collections):
        if coll.name.startswith("glTF_not_exported"):
            for obj in list(coll.objects):
                bpy.data.objects.remove(obj, do_unlink=True)
            bpy.data.collections.remove(coll)
    for arm in [o for o in bpy.data.objects if o.type == "ARMATURE"]:
        arm.name = "Skeleton"
        arm.data.display_type = "STICK"
        arm.show_in_front = True
        for pb in arm.pose.bones:
            pb.custom_shape = None
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    for obj in meshes:
        obj.name = obj.name.split(":")[-1]
    # transparency stays as the glTF importer set it from each material's alphaMode
    if not meshes:
        return
    try:
        corners = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
        lo = Vector([min(c[i] for c in corners) for i in range(3)])
        hi = Vector([max(c[i] for c in corners) for i in range(3)])
        front = Euler((math.radians(85), 0, 0)).to_quaternion()
        for screen in bpy.data.screens:
            for area in screen.areas:
                if area.type != "VIEW_3D":
                    continue
                for space in area.spaces:
                    if space.type == "VIEW_3D":
                        space.shading.type = "MATERIAL"
                        r3d = space.region_3d
                        if r3d is None:
                            continue
                        r3d.view_location = (lo + hi) / 2
                        r3d.view_rotation = front
                        r3d.view_distance = (hi.z - lo.z) * 1.6
                        r3d.view_perspective = "PERSP"
    except Exception:
        traceback.print_exc()  # only the starting view

def same(a, b):
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))

def notify(title, text):
    print("LUK.GG Reskinner:", title, "-", text)
    try:
        def draw(self, _):
            self.layout.label(text=text)
        bpy.context.window_manager.popup_menu(draw, title=title, icon="ERROR")
    except Exception:
        pass

@bpy.app.handlers.persistent
def lukgg_reskinner_save(*hargs):
    # the file just written (Blender passes it; Save As Copy passes the copy's path)
    dest = hargs[0] if hargs and isinstance(hargs[0], str) and hargs[0] else bpy.data.filepath
    if not dest or not same(dest, blend):
        return
    tmp = "%s.%d.writing.glb" % (glb, os.getpid())
    try:
        try:
            result = bpy.ops.export_scene.gltf(filepath=tmp, export_format="GLB", export_extras=True)
        except TypeError:
            result = bpy.ops.export_scene.gltf(filepath=tmp, export_format="GLB")
        if "FINISHED" not in result:
            raise RuntimeError("the glTF export did not finish")
        os.replace(tmp, glb)
        print("LUK.GG Reskinner: saved the custom outfit", glb)
    except Exception as e:
        notify("Custom outfit not updated", "The .blend is saved, but the outfit could not be exported: %s" % e)
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass

try:
    if fresh:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if "FINISHED" not in bpy.ops.import_scene.gltf(filepath=glb):
            raise RuntimeError("the outfit could not be imported")
        setup()
        if "FINISHED" not in bpy.ops.wm.save_as_mainfile(filepath=blend):
            raise RuntimeError("the project could not be saved")
    else:
        if not same(bpy.data.filepath or "", blend):
            raise RuntimeError("the custom outfit's project did not open")
        for h in list(bpy.app.handlers.save_post):
            if getattr(h, "__name__", "") == "lukgg_reskinner_save":
                bpy.app.handlers.save_post.remove(h)
        bpy.app.handlers.save_post.append(lukgg_reskinner_save)
    tell("ok")
except Exception as e:
    traceback.print_exc()
    tell("error %s" % e)
`;

// ---------------------------------------------------------------- custom versions (data\reskinner\customs)
//
// customs\<variant>\<n>.glb    the outfit as last saved in Blender (first a copy of its preview)
// customs\<variant>\<n>.blend  the Blender file it is saved from

const customsDir = (dir) => path.join(where(dir).own, 'customs');

/** A custom outfit value 'e:<variant>#<n>' as { variant, n, glb, blend }, else null. */
function customOf(dir, outfit) {
  const m = /^e:([A-Za-z0-9_.-]{1,120})#(\d{1,4})$/.exec(outfit || '');
  if (!m || !APPEARANCE.test(m[1]) || /^\.+$/.test(m[1])) return null;
  const base = path.join(customsDir(dir), m[1], String(Number(m[2])));
  return { variant: m[1], n: Number(m[2]), glb: `${base}.glb`, blend: `${base}.blend` };
}

// Custom versions being opened in Blender for the first time: until Blender has saved their .blend
// they are only listed while their Blender runs (one that fails to start removes its copy).
const opening = new Set(); // .glb paths
const STALE = 10 * 60 * 1000; // a copy without .blend, not opening, this old, is left from a failed start

/** Every custom version: { <variant>: [{ n, stamp }] } (stamp: when it was last saved). */
function customs(dir) {
  const out = {};
  let variants = [];
  try {
    variants = fs.readdirSync(customsDir(dir)).filter((v) => APPEARANCE.test(v));
  } catch {}
  for (const v of variants) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(customsDir(dir), v));
    } catch {}
    const list = [];
    for (const name of names) {
      const m = /^(\d{1,4})\.glb$/.exec(name);
      if (!m) continue;
      const glb = path.join(customsDir(dir), v, name);
      try {
        const st = fs.statSync(glb);
        if (!fs.existsSync(glb.replace(/\.glb$/, '.blend')) && !opening.has(glb)) {
          if (Date.now() - st.mtimeMs > STALE) fs.rmSync(glb, { force: true }); // a failed start
          continue;
        }
        list.push({ n: Number(m[1]), stamp: String(Math.round(st.mtimeMs)) });
      } catch {}
    }
    if (list.length) out[v] = list.sort((a, b) => a.n - b.n);
  }
  return out;
}

const NO_BLENDER = `Blender was not found. Install Blender ${blenders.MIN.join('.')} or newer (blender.org, Steam or the Microsoft Store), or use Locate Blender… to choose blender.exe.`;

/** Remove a new custom version whose Blender never saved it (failed or closed before importing). */
function dropUnsaved(custom, log) {
  opening.delete(custom.glb);
  try {
    fs.rmSync(`${custom.glb}.writing`, { force: true });
    if (fs.existsSync(custom.blend) || !fs.existsSync(custom.glb)) return;
    fs.rmSync(custom.glb, { force: true });
    try {
      fs.rmdirSync(path.dirname(custom.glb)); // only when it is empty
    } catch {}
    log(`Custom outfit ${custom.variant} #${custom.n} was removed: Blender did not save it.`);
  } catch (e) {
    log(`Custom outfit ${custom.variant} #${custom.n} could not be removed yet: ${e.message}`); // listed as stale later
  }
}

// One Blender per custom version: a second one would save over the first one's edits.
const sessions = new Map(); // custom .glb -> Blender process id
const READY_WAIT = 3 * 60 * 1000; // how long Blender may take to open a project

/**
 * Run one Blender step (arguments passed as a list, never through a shell) and wait for its ready
 * file. `window`: the windowed editor, left running (detached) once it reports "ok"; else a
 * background step that must report "ok" and exit. Resolves { slow } (true: the window is still
 * starting after READY_WAIT); rejects when Blender cannot start, reports an error or ends first.
 * `onExit(code)`: when that Blender process ends.
 */
function blenderStep(blender, args, ready, { window, onExit }) {
  fs.rmSync(ready, { force: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = 0;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      try {
        fs.rmSync(ready, { force: true });
      } catch {}
      error ? reject(error) : resolve(value);
    };
    const report = () => {
      try {
        return fs.readFileSync(ready, 'utf8');
      } catch {
        return null;
      }
    };
    let child;
    try {
      child = childProcess.spawn(blender.file, args, { detached: Boolean(window), stdio: 'ignore', windowsHide: !window, shell: false });
    } catch (e) {
      finish(e);
      return;
    }
    child.once('error', (e) => finish(new Error(`Blender could not be started (${blender.file}): ${e.message}`)));
    child.once('exit', (code) => {
      const text = report();
      if (text === 'ok' && (window || !code)) finish(null, { slow: false }); // a window may report and close between two looks
      else if (text && text.startsWith('error')) finish(new Error(text.replace(/^error\s*/, '')));
      else finish(new Error(window ? 'Blender closed before the outfit was open.' : `Blender stopped while preparing the outfit (${code}).`));
      if (onExit) onExit(code);
    });
    child.once('spawn', () => {
      if (!window) return; // a background step reports when it exits
      const started = Date.now();
      timer = setInterval(() => {
        const text = report();
        if (text === 'ok') finish(null, { slow: false });
        else if (text && text.startsWith('error')) finish(new Error(text.replace(/^error\s*/, '')));
        else if (Date.now() - started > READY_WAIT) finish(null, { slow: true });
      }, 250);
    });
    if (window) child.unref();
  });
}

/**
 * Open a custom version in Blender. A new one (`fresh`, or one without its .blend yet) is first
 * built into its .blend by a background Blender; then the windowed Blender opens that .blend with
 * the save hook. Resolves { slow }; rejects with what went wrong. A new copy that never got its
 * .blend is removed again.
 */
async function launch(dir, log, blender, custom, fresh) {
  const script = path.join(where(dir).own, 'blender-custom.py');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, BLENDER_SCRIPT);
  const ready = `${custom.glb}.ready`;
  const name = `custom outfit ${custom.variant} #${custom.n}`;
  sessions.set(custom.glb, true);
  if (fresh) opening.add(custom.glb);
  let open = false;
  try {
    if (fresh || !fs.existsSync(custom.blend)) {
      try {
        await blenderStep(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python', script, '--', custom.glb, custom.blend, ready, 'build'], ready, {});
      } catch (e) {
        log(`Blender could not prepare ${name}: ${e.message}`);
        throw new Error(`Blender could not prepare the outfit: ${e.message}`);
      }
      if (!fs.existsSync(custom.blend)) throw new Error('Blender did not save the outfit project.');
    }
    opening.delete(custom.glb); // it has its .blend now: a custom version even if the window fails
    const args = [
      ...(blender.factory ? ['--factory-startup'] : []),
      // OpenGL, as LUK.GG Studio starts its editor: Blender's Vulkan start-up crashes some drivers
      '--gpu-backend', 'opengl',
      '--disable-autoexec',
      custom.blend,
      '--python', script, '--', custom.glb, custom.blend, ready, 'open',
    ];
    let r;
    try {
      r = await blenderStep(blender, args, ready, { window: true, onExit: () => sessions.delete(custom.glb) });
    } catch (e) {
      log(`Blender could not open ${name}: ${e.message}`);
      throw new Error(`Blender could not open the outfit: ${e.message}`);
    }
    open = true;
    log(r.slow ? `Blender is still opening ${name}.` : `Opened ${name} in Blender ${blender.version} (${blender.file}).`);
    return r;
  } finally {
    if (!open) {
      // the window ends the session when it closes (onExit); a failed step ends it here
      sessions.delete(custom.glb);
      if (fresh) dropUnsaved(custom, log);
    }
  }
}

const creating = new Set(); // variants getting a new custom version (one at a time)

// ---------------------------------------------------------------- calls from reskinner-page.js

const calls = {
  /** Every complete appearance: [{ variant, id, name, label, kind, targets, ... }]. */
  async catalog({ dir, log }) {
    // the player opened the Reskinner section: from now on the launcher gets it ready at start
    const { own } = where(dir);
    if (!fs.existsSync(path.join(own, USED))) {
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, USED), new Date().toISOString());
    }
    const c = await catalogOf(dir, log);
    prime(dir, log); // when the launcher started without a build
    const { language, appearances } = labelled(dir, c);
    const custom = customs(dir);
    return {
      language, // the game text language of the names
      appearances: appearances.map(({ variant, id, name, label, sub, kind, skin, targets }) => ({ variant, id, name, label, sub, kind, skin, targets, customs: custom[variant] || [] })),
    };
  },

  /** Character icons (face close-ups) as PNG bytes, { <character id>: bytes | null }, made once from the game. */
  async icons({ dir, log }, ids) {
    const { own } = where(dir);
    const out = path.join(own, 'faces');
    const wanted = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d{1,12}$/.test(id));
    const missing = wanted.filter((id) => !fs.existsSync(path.join(out, `${id}.png`)) && !fs.existsSync(path.join(out, `${id}.none`)));
    if (missing.length) {
      fs.rmSync(path.join(own, 'icons'), { recursive: true, force: true }); // the earlier bust icons
      await work(dir, 'icons', { ids: missing, out }, log);
    }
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
    const bytes = fs.readFileSync(file);
    if (!customOf(dir, outfit)) {
      try {
        const now = new Date();
        fs.utimesSync(file, now, now); // recently shown: kept longest under MODELS_CAP
      } catch {}
    }
    return bytes;
  },

  /** What the preview pane says while it waits: { phase: 'idle' | 'index' (the first time), ready }.
   *  ready: the game's files are indexed (Edit in Blender then exports the shown outfit). */
  unpacking({ dir }) {
    const file = indexPath(dir);
    return { ...status, ready: Boolean(file && fs.existsSync(file)) && !indexing };
  },

  /**
   * Edit in Blender. A game outfit ('v:'): a new custom version, exported from the game with its
   * skeleton and skin weights (worker job 'rigged'), opened in Blender as an edit project. A
   * custom version ('e:'): its project opened again. Saving in Blender saves the custom version.
   * Returns { outfit: the custom version, message }.
   */
  async edit({ dir, log }, outfit) {
    if (!OUTFIT.test(outfit || '')) throw new Error('Unknown outfit.');
    const blender = await blenders.find(where(dir).own);
    if (!blender) return { needBlender: true, message: NO_BLENDER };
    const opened = (r, text) => (r.slow ? 'Blender is still opening the outfit; it can take a while for large outfits. Save there (Ctrl+S) to update it.' : text);
    const existing = customOf(dir, outfit);
    if (existing) {
      if (!fs.existsSync(existing.glb)) throw new Error('This custom outfit was deleted.');
      if (sessions.has(existing.glb)) {
        return { outfit, open: true, message: `Custom ${existing.n} is already open in Blender. Save there (Ctrl+S); close that Blender before opening it again.` };
      }
      const r = await launch(dir, log, blender, existing, false);
      return { outfit, blender: blender.version, message: opened(r, `Opened in Blender ${blender.version}. Save in Blender (Ctrl+S) to update this custom outfit.`) };
    }
    const variant = outfit.slice(2);
    const { modDir, gameDir } = where(dir);
    const source = modelPath(dir, modDir, gameDir, variant);
    if (!fs.existsSync(source)) throw new Error('The outfit is still being unpacked. Try again in a moment.');
    if (creating.has(variant)) throw new Error('A custom copy of this outfit is being made. Wait for Blender to open.');
    creating.add(variant);
    try {
      // the next number after every copy on disk (saved or still opening)
      let taken = [];
      try {
        taken = fs.readdirSync(path.join(customsDir(dir), variant)).map((f) => /^(\d{1,4})\.(?:glb|blend)$/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
      } catch {}
      const n = Math.max(0, ...taken) + 1;
      const custom = customOf(dir, `e:${variant}#${n}`);
      const row = (await catalogOf(dir, log)).appearances.find((r) => r.variant === variant);
      if (!row) throw new Error('That outfit is no longer in the game.');
      opening.add(custom.glb);
      let r;
      try {
        await work(dir, 'rigged', { parts: row.parts, out: custom.glb }, log); // written whole or not at all
        r = await launch(dir, log, blender, custom, true);
      } catch (e) {
        if (!sessions.has(custom.glb)) dropUnsaved(custom, log); // else when its Blender ends
        throw e;
      }
      return { outfit: `e:${variant}#${n}`, blender: blender.version, message: opened(r, `Custom ${n} made and opened in Blender ${blender.version}. Save in Blender (Ctrl+S) to update it.`) };
    } finally {
      creating.delete(variant);
    }
  },

  /** Choose blender.exe (Locate Blender…): a file dialog, then the file is checked and remembered. */
  async locateBlender({ dir, electron }) {
    const { dialog, BrowserWindow } = electron;
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const r = await dialog.showOpenDialog(win, {
      title: 'Locate blender.exe',
      buttonLabel: 'Use this Blender',
      filters: [{ name: 'Blender', extensions: ['exe'] }],
      properties: ['openFile', 'dontAddToRecent'],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    const chosen = await blenders.choose(where(dir).own, r.filePaths[0]);
    return { file: chosen.file, version: chosen.version, message: `Blender ${chosen.version} will be used: ${chosen.file}` };
  },

  /** Delete a custom version (its .glb and .blend). */
  async deleteCustom({ dir, settings, log }, outfit) {
    const custom = customOf(dir, outfit);
    if (!custom) throw new Error('Only custom outfits can be deleted.');
    if (reskins(settings).some((r) => r.outfit === outfit)) throw new Error('A reskin uses this custom outfit. Remove that reskin first.');
    if (sessions.has(custom.glb)) throw new Error('This custom outfit is open in Blender. Close that Blender first.');
    opening.delete(custom.glb);
    for (const f of [custom.glb, custom.blend, `${custom.blend}1`]) fs.rmSync(f, { force: true });
    try {
      fs.rmdirSync(path.dirname(custom.glb)); // only when it is empty
    } catch {}
    log(`Deleted custom outfit ${custom.variant} #${custom.n}.`);
    return { deleted: outfit };
  },
};

/** Where an outfit's preview is kept: models\<appearance>-<game version tag>.glb. */
function modelPath(dir, modDir, gameDir, variant) {
  const tag = sha(JSON.stringify([MODEL_VERSION, gameKey(modDir, gameDir)])).slice(0, 12);
  return path.join(where(dir).own, 'models', `${variant}-${tag}.glb`);
}

async function modelFile(dir, outfit, log) {
  if (!OUTFIT.test(outfit || '')) throw new Error('Unknown outfit.');
  const custom = customOf(dir, outfit);
  if (custom) {
    if (!fs.existsSync(custom.glb)) throw new Error('This custom outfit was deleted.');
    return custom.glb;
  }
  return unpacked(dir, outfit.slice(2), log);
}

module.exports = { active, brief, badge, prepare, edits, calls };
