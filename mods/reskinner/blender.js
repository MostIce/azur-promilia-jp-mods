'use strict';
// Finding Blender for Edit in Blender (main process, reskinner.js). Every candidate is checked by
// running it with --version before it is used, and only Blender MIN or newer is accepted.
//
// In order:
//   1. the blender.exe the player picked (Locate Blender…), kept in data\reskinner\blender.json;
//   2. Blender installed on this computer, newest first (installedCandidates: Program Files,
//      installed programs, the .blend file association, Steam libraries, the Microsoft Store alias);
//   3. the Blender that LUK.GG Studio installs for its editor (Components\Editor\blender\app), run
//      with --factory-startup as the Studio runs it.
// Portable copies and other folders are found through 1 (or 2 when they open .blend files).
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const MIN = [3, 6]; // oldest Blender accepted (the glTF import and export the custom outfits use)
const EXE = /^blender\.exe$/i;

const env = (name) => process.env[name] || '';
const exists = (f) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    // a Microsoft Store app alias is a reparse point that stat cannot follow (--version checks it)
    try {
      return !fs.lstatSync(f).isDirectory();
    } catch {
      return false;
    }
  }
};
const dirs = (root) => {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name));
  } catch {
    return [];
  }
};

/** blender-launcher.exe (what .blend files open with) -> the blender.exe beside it. */
function exeOf(file) {
  if (!file) return null;
  const f = path.resolve(String(file).trim().replace(/^"|"$/g, ''));
  if (EXE.test(path.basename(f))) return f;
  if (/^blender-launcher\.exe$/i.test(path.basename(f))) return path.join(path.dirname(f), 'blender.exe');
  return null;
}

function run(file, args, timeout) {
  return new Promise((resolve) => {
    childProcess.execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout) => resolve({ error, stdout: String(stdout || '') }));
  });
}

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
 * Every installed blender.exe (unchecked). The launcher is a 32-bit program: its %ProgramFiles%
 * is "Program Files (x86)" and it sees the 32-bit registry, so the 64-bit folders and registry
 * view are asked for explicitly.
 */
function installedCandidates() {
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
  return [...exes].map((file) => ({ file, source: 'installed' }));
}

/** LUK.GG Studio's own Blender: where the Studio says it is installed, else its default folder. */
function studioCandidates() {
  const roots = new Set();
  const local = env('LOCALAPPDATA');
  if (local) {
    try {
      const exe = JSON.parse(fs.readFileSync(path.join(local, 'LUK.GG Studio', 'studio.json'), 'utf8')).executable;
      if (typeof exe === 'string' && /LUK\.GG\.exe$/i.test(exe)) roots.add(path.dirname(exe));
    } catch {}
    roots.add(path.join(local, 'Programs', 'LUK.GG Studio'));
  }
  return [...roots].flatMap((r) => dirs(path.join(r, 'Components', 'Editor', 'blender', 'app')).map((d) => path.join(d, 'blender.exe')));
}

const checked = new Map(); // file|size|mtime -> Promise<version | null>

/** The Blender version of `file` ([major, minor, patch]), or null when it is not a working Blender. */
function versionOf(file) {
  let key = file.toLowerCase();
  try {
    const st = fs.statSync(file);
    key += `|${st.size}|${st.mtimeMs}`;
  } catch {}
  if (!checked.has(key)) {
    checked.set(
      key,
      run(file, ['--factory-startup', '--version'], 60000).then(({ error, stdout }) => {
        const m = /^Blender (\d+)\.(\d+)(?:\.(\d+))?/m.exec(stdout);
        if (error && !m) return null;
        return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
      }),
    );
  }
  return checked.get(key);
}

const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
};
const compatible = (v) => Boolean(v) && newer(v, MIN) >= 0;
const versionText = (v) => v.join('.');

/** Check a blender.exe: { file, version } or throws why it cannot be used. */
async function validate(file) {
  const exe = exeOf(file);
  if (!exe || !exists(exe)) throw new Error('That is not blender.exe. Choose blender.exe in the folder Blender is installed or unpacked in.');
  const v = await versionOf(exe);
  if (!v) throw new Error(`${exe} did not start as Blender.`);
  if (!compatible(v)) throw new Error(`Blender ${versionText(v)} is too old. Blender ${MIN.join('.')} or newer is needed.`);
  return { file: exe, version: versionText(v) };
}

const choiceFile = (own) => path.join(own, 'blender.json');

/** The blender.exe the player picked (null when none or when it no longer works). */
async function picked(own) {
  let file = null;
  try {
    file = JSON.parse(fs.readFileSync(choiceFile(own), 'utf8')).file;
  } catch {}
  if (typeof file !== 'string' || !file) return null;
  try {
    return { ...(await validate(file)), source: 'chosen' };
  } catch {
    return null;
  }
}

/**
 * The Blender to use: { file, version, source, factory } or null. `factory`: start it with
 * --factory-startup (the Studio's Blender keeps its own settings untouched).
 */
// a Blender inside LUK.GG Studio's editor component (found or located): run as the Studio runs it
const studioOwned = (file) => /[\\/]Components[\\/]Editor[\\/]blender[\\/]app[\\/]/i.test(file);

async function find(own) {
  const chosen = await picked(own);
  if (chosen) return { ...chosen, factory: studioOwned(chosen.file) };
  const seen = new Set();
  const check = async (list) => {
    const unique = list.filter((c) => {
      const exe = exeOf(c.file);
      const k = exe && exe.toLowerCase();
      if (!exe || seen.has(k) || !exists(exe)) return false;
      seen.add(k);
      c.file = exe;
      return true;
    });
    const versions = await Promise.all(unique.map((c) => versionOf(c.file)));
    return unique.map((c, i) => ({ ...c, v: versions[i] })).filter((c) => compatible(c.v)).sort((a, b) => newer(b.v, a.v));
  };
  const installed = await check(installedCandidates());
  if (installed.length) return { file: installed[0].file, version: versionText(installed[0].v), source: installed[0].source, factory: false };
  const studio = await check(studioCandidates().map((file) => ({ file, source: 'LUK.GG Studio' })));
  if (studio.length) return { file: studio[0].file, version: versionText(studio[0].v), source: studio[0].source, factory: true };
  return null;
}

/** Remember the player's blender.exe (checked first). */
async function choose(own, file) {
  const r = await validate(file);
  fs.mkdirSync(own, { recursive: true });
  const tmp = `${choiceFile(own)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ file: r.file, version: r.version }, null, 1));
  fs.renameSync(tmp, choiceFile(own));
  return { ...r, source: 'chosen', factory: studioOwned(r.file) };
}

module.exports = { find, choose, validate, MIN };
