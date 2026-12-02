# Contributing

Short rules so a pull request can be merged as it is. If you use an AI assistant, give it this
file first.

## Keep it small

- **One feature or fix per pull request.** Small diffs get merged; large ones get rewritten.
- **Edit existing files before adding new ones.** A new file is only right for a new mod
  (`mods/<id>/`) or a new game file format (`core/formats/<format>.js`).
- **No new top-level folders**, no `tests/`, `scripts/`, `docs/`, `examples/` or notes.
- **No dependencies.** No `package.json`, no `node_modules`. Plain CommonJS JavaScript.

## Where things go

```
windows-/linux-install-azuprojp-mods   set up the mods (download -> %LOCALAPPDATA%\luk-mods\azur-promilia-jp)
windows-/linux-remove-azuprojp-mods    remove them
core/launcher/     inside the launcher: entry point, Mods button and popup, game start, updates
core/game-files/   build: originals -> every mod's edits -> each game file written once; backups
core/formats/      the game's file formats (string pool, tables, bundles, manifests, labels, camera)
core/install/      what the install / remove scripts run
core/system/       finding the launcher and game, signed updates, the mod folder
mods/<id>/         one folder per mod: mod.json + one .js
maintainer-tools/  update-translations, sign-release, check-release, create-signing-key, set-repository
```

| Change | File |
|---|---|
| A new mod | `mods/<id>/mod.json` + one entry `.js` (see *Writing a mod*) |
| Reading/writing a game file format | `core/formats/` |
| Building, originals, backups | `core/game-files/` |
| The Mods button and popup | `core/launcher/mods-window.js` (+ `page-bridge.js` for a new call) |
| Inside the launcher (game start, updates) | `core/launcher/launcher-hooks.js` |
| English text | `mods/localization/translations/en.csv` (see *Translations*) |

## Writing a mod

`mods/<id>/mod.json` (the folder name is the id):

```json
{
 "id": "camera",
 "name": "Camera",
 "section": "Graphics",
 "order": 20,
 "version": "0.4.0",
 "entry": "camera.js",
 "edits": ["camera-config"],
 "settings": [
  { "key": "cells", "type": "matrix", "label": "Camera", "simpleOnly": true,
    "simple": [{ "label": "Disable fading for players, mounts, and NPCs",
                 "cols": ["noPlayerPitchFade", "noPlayerDistanceFade", "noMountFade", "noNpcFade"] }],
    "rows": [{ "value": "pre_worldVirtualCamera.prefab", "label": "World" }],
    "cols": [{ "value": "noPitchClamp", "label": "No Pitch Clamp",
               "hint": "m_VerticalAxis.m_MinValue / m_MaxValue…" }],
    "default": {} }
 ]
}
```

Settings are `toggle` (checkbox), `choice` (radios for two options, a list for more), `range`
(a slider: `min`, `max`, `step`, optional `prefix`, `suffix`, `offLabel`) or `matrix` (a table
of checkboxes: `rows` x `cols`, a cell off when unset; the value is
`{ <row>: { <col>: true } }`). A matrix with a `simple` list gets a Simple / Advanced switch
in its section heading: the Simple form is one checkbox per group, each covering every row of
the group's `cols` — the same value as the table. Set `"simpleOnly": true` to always show
the grouped checkboxes and hide the switch. The Mods popup draws the settings in the
collapsible `section` (sections sorted by `order`), so a mod has no UI code. A setting alone
in its section shows no label (the section title says it) unless it has `"labelled": true`.
A setting's `"hint"` is the tooltip over its row (`\n` starts a new line).
Changes are staged and built together when the player clicks Apply changes. The entry file exports:

| Export | Does |
|---|---|
| `edits({ settings, inputs, game, log })` | returns `{ '<game file>': (editor) => stats }`; nothing to change: `{}` |
| `prepare({ settings, dir, fetch, log })` | optional, runs before a build: download what it needs (`fetch('translations/en.csv')` gets `mods/<id>/translations/en.csv`, signature checked); returns `{ inputs, fingerprint }` |
| `options(key, { dir })` | optional: the choices of a `choice` setting, `[{ value, label }]` |
| `active({ settings, dir })` | optional: whether the mod is on; without it, while its `enabled` setting is |
| `brief(...)`, `badge(...)` | optional: a few words for its collapsed section ("No-fade"; empty when off) and for the line above the game version |
| `window({ electron, modDir, dataDir, dir, settings, log })` | only with `"window": true` in mod.json: runs in a window process of its own (`core/launcher/mod-window.js`) while the mod is on; returns `{ reload() }`, called when settings change |
| `calls: { <name>(ctx, ...args) }` | optional: what the mod's page script may ask for (`ctx`: `{ settings, dir, modDir, dataDir, gameDir, electron, log }`); runs in the launcher |

A setting type of the mod's own: mod.json `"page": "<file>.js"` (also listed in `"always"`) is
injected into the launcher page before the popup and registers it,
`window.lukModsFields[<type>] = ({ mod, setting, value, busy, labelled, stage, call }) => element`.
`stage(value)` stages a new value (any JSON) for Apply changes; `call(name, ...args)` runs the mod's
`calls.<name>`. `mods/reskinner/` does this for its character and outfit lists.

A mod with `"edits": []` changes no game files, so its settings never start a build (e.g.
`mods/wiki/`, a search window that reads the game's tables).

**Downloads.** An install starts as a shell: core, and for each mod its `mod.json`, its entry file
and the files listed in mod.json `"always"` (e.g. `"always": ["translations/languages.json"]`, what
`options()` reads). The rest of a mod downloads when the player turns it on and clicks Apply
changes; its CSV files when `prepare()` fetches them. So the entry file must not `require` the
mod's other files when it loads, only inside the functions that run once the mod is on (as
`mods/wiki/wiki.js` does). Update checks cover the shell and the files already downloaded.

Game files and their editors (add a new one in `core/game-files/build-game-files.js`):

- `string-pool`: all game text. `count`, `bytes(id)`, `text(id)`, `set(id, text)`.
- `static-text-config`: the fixed menu labels. `entries`, `get(key)`, `set(key, text)`.
- `camera-config`: the game's camera prefabs, keyed by asset file name (confirmed in-game: `pre_worldVirtualCamera.prefab` for normal gameplay, `pre_photoCamera.prefab` for photo mode; more join after they are identified in-game). Each `cameras.<name>` has `get(path)` / `set(path, value)`, where path is a fade field (`void_start_angle`, `void_distance` …) or the pitch clamp (`m_VerticalAxis.m_MinValue` / `m_VerticalAxis.m_MaxValue`).
- `asset-packs`: whole packs another program staged. `add(<folder>)` takes a folder with
  `plan.json` (`files: [{ path, sha256_original, sha256_new }]`, paths relative to the game folder)
  and those files, as the Reskinner stages them. Each pack replaces its original; the staged
  manifests' bundle and asset records are merged into the core's. Every file must have been
  built from the originals the core keeps, or the build stops without changing anything.
- `game.tables()` gives the decoded table file (read only); `core/formats/table-data.js`
  `table()` reads any table in it, `texts()` its Japanese text keys.

`mods/camera/` is a small complete example.

## Never commit

- Anything in `release/`: maintainers sign releases (see *Publishing translations*).
- `core/config.json`'s `version`, `publicKey` or `translationKeys`: the publisher changes these.
- `mods/localization/translations/master.csv` (generated) and `translations/todo/`.
- Game files, extracted assets, backups, `data/`, `log.txt`, keys, `.env`, editor settings.

## Rules for the code

- **It runs in the launcher's Electron 22 (Node.js 16).** No newer Node APIs (no global `fetch`,
  no `structuredClone`), no ES modules, no TypeScript.
- **Mods never write game files.** A mod's `edits()` returns functions that change the editor it
  is given; the core writes each file once and can always put the original back.
- **Never hard-code byte offsets** into game files. Find data through the game's manifests and the
  file's own structure, and fail with a clear message when it doesn't match.
- **Await the async core functions** (`originalOf`, `build`, `readOriginalText` …).
- Don't touch login, accounts or the launcher's own network traffic.
- Match the surrounding style: `'use strict'`, 2-space indent, short comments that say *why*.

## Translations

`mods/localization/translations/`: `en.csv` has two columns, `jp,translation`, one row per
Japanese text, used wherever the game shows it. Keep `{placeholders}` and `<tags>` exactly. UTF-8.
`master.csv` lists every Japanese text in the game (generated, don't edit); `languages.json` the
languages offered in the launcher.

Edit `en.csv` directly, or let the script find what's missing:

```
node maintainer-tools/update-translations.js
```

1. merges finished lines from `translations/todo/en.csv` into `en.csv` (and flags lines whose
   placeholders or tags differ from the Japanese),
2. rebuilds `master.csv` from the installed game (`--no-game` skips this),
3. writes a new `translations/todo/en.csv` with what is still untranslated and shows the progress,
4. signs the translations when they changed and this computer has a signing key the release
   trusts (see *Publishing translations*). In a fork there is none: open a pull request instead.

Fill in the todo file, run it again. To add a language: `translations/<code>.csv` and an entry in
`languages.json`.

## Before opening a pull request

1. `node --check` every `.js` file you changed.
2. Try it: run `windows-install-azuprojp-mods.bat` from your checkout (it installs from that
   folder and keeps updating from it), use the feature in the launcher, then **Remove all mods**
   and check the game is back to normal.
3. Describe in the pull request, in a few lines: what it does, why, which files it touches, and
   how you tested it.

The **Release signature** check on your pull request will warn that files are not signed. That is
expected: code and mod changes are signed by the publisher (LUK.GG) after review, translations by a
translator, once merged. On main the same check fails until they are signed.

## Publishing translations

Translators with a translation key can publish `mods/localization/translations/` themselves:

```
node maintainer-tools/update-translations.js    # merges, then signs with your key when needed
git add mods/localization/translations release && git commit -m "Update translations" && git push
```

After merging someone's translation pull request, `node maintainer-tools/sign-release.js` signs
without the other steps.

Your key only signs `release/translations.json`. If the script lists other files as waiting,
someone changed code: players get those only after the publisher signs, and fresh installs fail
until then, so tell the publisher. First time: `node maintainer-tools/create-signing-key.js
--translator` (the private key stays in `~/.luk-mods/`; keep it secret and backed up) and send the
printed public key to the publisher.

## For maintainers

```
node maintainer-tools/sign-release.js    # after every change: signs every part of release/
git add -A && git commit && git push
```

Players only get files that match a signed list in `release/`: `code.json` (everything except
the translations, publisher key only) and `translations.json` (publisher or a translator key).
`manifest.json` is the same in one list, for installs from before the two-part release.
First time: `create-signing-key.js` (key in `~/.luk-mods/`, keep it secret and backed up) and
`set-repository.js <user>/<repo>`. Bump `version` in `core/config.json` for a new release; an
installed copy never accepts an older version.

Translator keys: `create-signing-key.js --add-translator <name> <public key>`, then sign. To revoke
one, delete its entry in `core/config.json` `translationKeys` and sign; its signatures stop
counting with that release.

Development switches: `LUKMODS_SOURCE=<folder>` (install/update from a checkout),
`LUKMODS_HOME=<folder>` (another mod folder), `LUKMODS_LAUNCHER=<exe>` (another launcher copy),
`LUKMODS_TEST_USERDATA=<folder>`, `LUKMODS_DEV_SKIP_PROCESS_CHECK`, `LUKMODS_DEV_NO_START`.
