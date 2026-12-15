import { Nostalgist } from 'https://cdn.jsdelivr.net/npm/nostalgist@0.23.0/dist/nostalgist.js';
import * as store from './store.js';
import * as region from './region.js';

const $ = (sel) => document.querySelector(sel);

// BIOS file names the PCSX ReARMed core looks for in its system folder.
// A BIOS with any other file name is stored under the first free name so it is still found.
const KNOWN_BIOS = ['scph5501', 'scph1001', 'scph7001', 'scph5500', 'scph5502', 'scph101', 'psxonpsp660'];
const BIOS_SIZE = 512 * 1024;

const MAIN_EXT = ['m3u', 'cue', 'chd', 'pbp', 'iso', 'img', 'exe', 'bin'];
const GAME_EXT = ['m3u', 'cue', 'chd', 'pbp', 'iso', 'img', 'bin']; // what we keep from a ZIP
const SINGLE_EXT = ['chd', 'pbp', 'iso', 'img']; // one file = one game
const UNSUPPORTED_ARCHIVES = ['7z', 'rar', 'gz', 'xz', 'tgz', 'tar', 'bz2', 'zst'];

// RetroArch keyboard bindings. Also used by Nostalgist.pressDown() for the touch controls,
// so every on-screen button needs a binding here. Two layouts: arrow keys (default) or WASD.
const KEY_LAYOUTS = {
  arrows: {
    input_player1_up: 'up',
    input_player1_down: 'down',
    input_player1_left: 'left',
    input_player1_right: 'right',
    input_player1_b: 'z', // ✕
    input_player1_a: 'x', // ○
    input_player1_y: 'a', // □
    input_player1_x: 's', // △
    input_player1_l: 'q',
    input_player1_r: 'w',
    input_player1_l2: 'e',
    input_player1_r2: 'r',
    input_player1_start: 'enter',
    input_player1_select: 'rshift',
    input_menu_toggle: 'nul',
  },
  // WASD moves; the face buttons sit under the right hand (I/J/K/L), shoulders on Q/E and U/O.
  wasd: {
    input_player1_up: 'w',
    input_player1_down: 's',
    input_player1_left: 'a',
    input_player1_right: 'd',
    input_player1_b: 'k', // ✕
    input_player1_a: 'l', // ○
    input_player1_y: 'j', // □
    input_player1_x: 'i', // △
    input_player1_l: 'q',
    input_player1_r: 'e',
    input_player1_l2: 'u',
    input_player1_r2: 'o',
    input_player1_start: 'enter',
    input_player1_select: 'rshift',
    input_menu_toggle: 'nul',
  },
};
const KEY_HELP = {
  arrows: [['D-pad', ['↑', '↓', '←', '→']], ['✕ / ○ / □ / △', ['Z', 'X', 'A', 'S']], ['L1 / R1', ['Q', 'W']], ['L2 / R2', ['E', 'R']], ['Start / Select', ['Enter', 'Right Shift']]],
  wasd: [['D-pad', ['W', 'A', 'S', 'D']], ['✕ / ○ / □ / △', ['K', 'L', 'J', 'I']], ['L1 / R1', ['Q', 'E']], ['L2 / R2', ['U', 'O']], ['Start / Select', ['Enter', 'Right Shift']]],
};

const state = {
  biosList: [], // [{ name, original, size, blob }]
  game: [], // File[], main file first
  emu: null,
  gameKey: '',
  paused: false,
  sramTimer: 0,
  wakeLock: null,
  token: '', // optional GitHub token
  gameInfo: null, // { region, serial, source } of the game chosen from this device
  bootLogo: true, // show the PlayStation boot animation (needs a real BIOS)
  keyLayout: 'arrows', // 'arrows' or 'wasd'
  lowEnd: true, // low-end device mode (see LOW_END_*)
  psxSpeed: 'default', // PS1 CPU clock: 'default' or a percentage for pcsx_rearmed_psxclock
  proxy: '', // download proxy for GitHub release files ('' = off)
};

// ---------- Low-end device mode ----------
// Settings that cut CPU/GPU work and memory with little visible difference. On by default.
const LOW_END_RETROARCH = {
  audio_resampler: 'nearest', // the default "sinc" resampler costs noticeable CPU
  video_smooth: false, // no bilinear filtering pass
  savestate_thumbnail_enable: false, // no screenshot (extra memory and work) with each save state
  audio_latency: 128, // a bigger audio buffer avoids crackling when the device is busy
  video_font_enable: false,
};
const LOW_END_CORE = {
  pcsx_rearmed_frameskip_type: 'auto', // skip drawing a frame only when the device falls behind
  pcsx_rearmed_spu_reverb: 'disabled', // reverb effect is the most expensive part of the sound chip
  pcsx_rearmed_spu_interpolation: 'off',
  pcsx_rearmed_dithering: 'disabled',
};

// Default download proxy (a Cloudflare Worker). Users can change it, reset it or turn it off in the BIOS tab.
// Repository the GitHub tab starts with (editable in the tab).
const DEFAULT_GAME_REPO = 'https://github.com/ueiokasdj/p1g';
const DEFAULT_PROXY = 'https://p1relay.shlawgisnot90.workers.dev/?url={url}';
// Built-in download relays, tried after the one in the BIOS tab when it fails. The Vercel one
// passes school filters that block workers.dev.
const BUILTIN_PROXIES = [DEFAULT_PROXY, 'https://gh-relay-ten.vercel.app/?url={url}'];

// ---------- Helpers ----------
const ext = (name) => name.split('.').pop().toLowerCase();
const baseName = (name) => name.replace(/\.[^.]+$/, '');

function formatSize(bytes) {
  if (bytes > 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes > 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1e3)} KB`;
}

function showError(sel, msg) {
  const el = $(sel);
  el.textContent = msg;
  el.hidden = false;
}
function hideError(sel) {
  $(sel).hidden = true;
}
function setPill(sel, text, ok = false) {
  const el = $(sel);
  el.textContent = text;
  el.classList.toggle('ok', ok);
}

// ---------- Audio on iOS/Android ----------
// An AudioContext created after an async step can stay "suspended".
// Keep every instance and wake them up when the screen is touched.
const audioContexts = [];
for (const name of ['AudioContext', 'webkitAudioContext']) {
  const Base = window[name];
  if (!Base) continue;
  window[name] = class extends Base {
    constructor(...args) {
      super(...args);
      audioContexts.push(this);
    }
  };
}
document.addEventListener(
  'pointerdown',
  () => audioContexts.forEach((ctx) => ctx.state === 'suspended' && ctx.resume()),
  true,
);

// ---------- Screens and tabs ----------
function showScreen(name) {
  $('#firstRun').hidden = name !== 'firstRun';
  $('#setup').hidden = name !== 'setup';
}

function setTab(name) {
  for (const b of document.querySelectorAll('.tab')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  if (name === 'github') refreshInstalledMarks();
}
$('.tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) setTab(tab.dataset.tab);
});

// ---------- BIOS files ----------
// files: File[]. errSel: element that shows problems (optional). source: where they came from (optional).
// Returns the list of problems (empty when everything was added).
async function addBiosFiles(files, errSel, source) {
  if (errSel) hideError(errSel);
  const list = [...state.biosList];
  const problems = [];
  for (const file of files) {
    if (file.size !== BIOS_SIZE) {
      problems.push(`"${file.name}" is ${formatSize(file.size)}. A PS1 BIOS must be exactly 512 KB, so this file is probably not a BIOS.`);
      continue;
    }
    const base = file.name.toLowerCase().replace(/\.(bin|rom)$/, '');
    const buf = await file.arrayBuffer();
    const info = region.biosInfo(buf, file.name); // { region, version } read from the BIOS itself
    // A BIOS with an unknown file name is stored under a name that fits its region.
    const order = [...(region.BIOS_NAMES_BY_REGION[info.region] ?? []), ...KNOWN_BIOS]
      .filter((n, i, a) => a.indexOf(n) === i)
      .map((n) => `${n}.bin`);
    const name = KNOWN_BIOS.includes(base) ? `${base}.bin` : order.find((n) => !list.some((b) => b.name === n));
    if (!name) {
      problems.push(`No free BIOS slot for "${file.name}". Remove one first.`);
      continue;
    }
    // Store a plain Blob so it can still be read after the page is refreshed.
    const entry = { name, original: file.name, size: file.size, region: info.region, version: info.version, blob: new Blob([buf]) };
    if (source) entry.source = source;
    const i = list.findIndex((b) => b.name === name);
    if (i >= 0) list[i] = entry;
    else list.push(entry);
  }
  state.biosList = list;
  renderBios();
  try {
    await store.set('biosList', list);
  } catch {
    problems.push('The BIOS files work for this session, but the browser refused to store them (private mode?). Add them again after a reload.');
  }
  if (problems.length && errSel) showError(errSel, problems.join(' '));
  return problems;
}

function fillBiosList(ul) {
  ul.replaceChildren(
    ...state.biosList.map((b) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const fileLabel = b.original && b.original.toLowerCase() !== b.name ? `${b.original} → ${b.name}` : b.name;
      const regionLabel = b.region === 'ANY' ? 'any region' : b.region || 'region unknown';
      label.textContent = `${fileLabel} · ${regionLabel}${b.version ? ` · v${b.version}` : ''}`;
      const right = document.createElement('span');
      right.textContent = formatSize(b.size ?? b.blob.size);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'rm';
      rm.dataset.rmBios = b.name;
      rm.setAttribute('aria-label', `Remove ${b.name}`);
      rm.textContent = '✕';
      right.append(rm);
      li.append(label, right);
      return li;
    }),
  );
}

function renderBios() {
  const n = state.biosList.length;
  const text = n ? `${n} file${n === 1 ? '' : 's'}` : 'None yet';
  setPill('#biosStatus', text, n > 0);
  setPill('#frBiosStatus', text, n > 0);
  fillBiosList($('#biosList'));
  fillBiosList($('#frBiosList'));
  $('#frContinue').textContent = n ? 'Continue' : 'Skip for now';
  refreshInstalledMarks(); // keeps the GitHub list's BIOS "Installed" marks in sync
}

$('#biosInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await addBiosFiles(files, '#biosError');
});
$('#frBiosInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await addBiosFiles(files, '#frError');
});
for (const sel of ['#biosList', '#frBiosList']) {
  $(sel).addEventListener('click', async (e) => {
    const name = e.target.closest('[data-rm-bios]')?.dataset.rmBios;
    if (!name) return;
    state.biosList = state.biosList.filter((b) => b.name !== name);
    renderBios();
    await store.set('biosList', state.biosList).catch(() => {});
  });
}

// First-run screen: shown only once.
$('#frContinue').addEventListener('click', async () => {
  await store.set('setupDone', true).catch(() => {});
  showScreen('setup');
  setTab('games');
});

// Boot animation toggle
$('#lowEnd').addEventListener('change', async (e) => {
  state.lowEnd = e.target.checked;
  await store.set('lowEnd', state.lowEnd).catch(() => {});
});
$('#psxSpeed').addEventListener('change', async (e) => {
  state.psxSpeed = e.target.value;
  await store.set('psxSpeed', state.psxSpeed).catch(() => {});
});
$('#bootLogo').addEventListener('change', async (e) => {
  state.bootLogo = e.target.checked;
  await store.set('bootLogo', state.bootLogo).catch(() => {});
});

// Keyboard layout: arrow keys or WASD for the D-pad. Used from the next game start.
function renderKeyHelp() {
  $('#keyTable').replaceChildren(
    ...KEY_HELP[state.keyLayout].map(([what, keys]) => {
      const tr = document.createElement('tr');
      const a = document.createElement('td');
      a.textContent = what;
      const b = document.createElement('td');
      for (const k of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = k;
        b.append(kbd, ' ');
      }
      tr.append(a, b);
      return tr;
    }),
  );
  $('#wasd').checked = state.keyLayout === 'wasd';
}
$('#wasd').addEventListener('change', async (e) => {
  state.keyLayout = e.target.checked ? 'wasd' : 'arrows';
  renderKeyHelp();
  await store.set('keyLayout', state.keyLayout).catch(() => {});
});

// ---------- Download proxy ----------
// GitHub's release file host sends no CORS headers, so a browser cannot download release
// files directly. A proxy the user controls (e.g. a Cloudflare Worker) adds those headers.
function renderProxy() {
  const isDefault = state.proxy === DEFAULT_PROXY;
  setPill('#proxyStatus', !state.proxy ? 'Off' : isDefault ? 'Default' : 'Custom', Boolean(state.proxy));
  $('#proxyReset').hidden = isDefault;
  $('#proxyInput').value = state.proxy;
}
// The relays to try, the one that worked last time first ('' in the BIOS tab = no relay).
function proxyList() {
  if (!state.proxy) return [];
  const list = [...new Set([state.proxy, ...BUILTIN_PROXIES])];
  const good = sessionStorage.getItem('p1-good-proxy');
  return good && list.includes(good) ? [good, ...list.filter((x) => x !== good)] : list;
}
function proxyUrl(target, p = state.proxy) {
  if (p.includes('{url}')) return p.replace('{url}', encodeURIComponent(target));
  return `${p}${p.includes('?') ? '&' : '?'}url=${encodeURIComponent(target)}`;
}
$('#proxySave').addEventListener('click', async () => {
  hideError('#proxyError');
  const value = $('#proxyInput').value.trim();
  if (value && !/^https:\/\//i.test(value) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(value)) {
    return showError('#proxyError', 'The proxy address must start with https://');
  }
  state.proxy = value; // an empty value turns the proxy off
  await store.set('dlProxy', value).catch(() => {});
  renderProxy();
});
$('#proxyReset').addEventListener('click', async () => {
  hideError('#proxyError');
  state.proxy = DEFAULT_PROXY;
  await store.del('dlProxy').catch(() => {}); // nothing stored = use the default
  renderProxy();
});

// ---------- GitHub token ----------
function renderToken() {
  const has = Boolean(state.token);
  setPill('#tokenStatus', has ? 'Saved' : 'Not set', has);
  $('#tokenClear').hidden = !has;
  $('#tokenInput').value = '';
  $('#tokenInput').placeholder = has ? '•••••••• (saved)' : 'ghp_… or github_pat_…';
}
$('#tokenSave').addEventListener('click', async () => {
  const value = $('#tokenInput').value.trim();
  if (!value) return;
  state.token = value;
  await store.set('ghToken', value).catch(() => {});
  renderToken();
});
$('#tokenClear').addEventListener('click', async () => {
  state.token = '';
  await store.del('ghToken').catch(() => {});
  renderToken();
});

// ---------- Games tab: files from this device ----------
function orderGameFiles(files) {
  const list = [...files];
  for (const e of MAIN_EXT) {
    const i = list.findIndex((f) => ext(f.name) === e);
    if (i >= 0) {
      const [main] = list.splice(i, 1);
      return [main, ...list];
    }
  }
  return [];
}

function renderGame() {
  const ul = $('#gameFiles');
  ul.replaceChildren(
    ...state.game.map((f, i) => {
      const li = document.createElement('li');
      li.className = i === 0 ? 'main' : '';
      const name = document.createElement('span');
      name.textContent = f.name;
      const size = document.createElement('span');
      size.textContent = formatSize(f.size);
      li.append(name, size);
      return li;
    }),
  );
  setPill('#gameStatus', state.game.length ? baseName(state.game[0].name) : 'Nothing selected', state.game.length > 0);
  $('#startBtn').disabled = state.game.length === 0;
}

$('#gameInput').addEventListener('change', (e) => {
  hideError('#setupError');
  const files = [...e.target.files];
  e.target.value = '';
  state.game = orderGameFiles(files);
  state.gameInfo = null;
  showGameRegion();
  if (files.length && !state.game.length) {
    showError('#setupError', 'No game files recognized. Choose .chd, .pbp, .iso, or a .cue together with its .bin files.');
  } else if (ext(state.game[0]?.name ?? '') === 'cue' && state.game.length === 1) {
    showError('#setupError', 'A .cue file needs its .bin files too. Select the .cue and all .bin files at once (multi-select).');
  }
  renderGame();
});

$('#startBtn').addEventListener('click', () => start(state.game, null, state.gameInfo));

// Region line under the chosen files (read from the disc image, or from the file name for CHD).
async function showGameRegion() {
  const el = $('#gameRegion');
  const files = state.game;
  if (!files.length) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.textContent = 'Checking region…';
  const info = await region.detectGame(files);
  if (state.game !== files) return; // another selection was made meanwhile
  state.gameInfo = info;
  el.textContent = info.region
    ? `Region: ${region.REGION_LABEL[info.region]}${info.serial ? ` · ${info.serial}` : ''}. ${biosNote(info.region)}`
    : 'Region could not be detected (CHD files without a region tag in the name). Any BIOS will be used.';
}

// Which BIOS files are given to the emulator for a game of this region.
function planBios(gameRegion) {
  const all = state.biosList;
  if (!all.length) return { use: [], mismatch: false };
  const use = all.filter((b) => region.biosFits(b, gameRegion));
  return { use, mismatch: Boolean(gameRegion) && use.length === 0 };
}

function biosNote(gameRegion) {
  if (!state.biosList.length) return 'No BIOS added, so the built-in BIOS will be used.';
  const plan = planBios(gameRegion);
  if (plan.mismatch) return `None of your BIOS files is for this region, so you will be asked before starting. Add one in the BIOS tab.`;
  return `BIOS: ${plan.use.map((b) => b.name).join(', ')}.`;
}

// ---------- Play ----------
// files: File[] with the main file first. libraryId: set when started from the saved games list.
async function start(files, libraryId, known) {
  hideError('#setupError');
  const main = files[0];
  if (!main) return;

  // Region check: only a BIOS for the game's region (or a region-free one) is given to the emulator.
  const info = known?.region ? known : await region.detectGame(files);
  const plan = planBios(info.region);
  if (plan.mismatch) {
    const have = [...new Set(state.biosList.map((b) => b.region || 'unknown'))].join(', ');
    const ok = confirm(
      `This game is from ${region.REGION_LABEL[info.region]}, but none of your BIOS files is for that region (you have: ${have}).\n\n` +
        'A BIOS from another region can cause wrong speed, wrong video mode or games that will not boot.\n\n' +
        'OK = start with the built-in BIOS instead (no boot animation)\nCancel = go back (add a matching BIOS in the BIOS tab)',
    );
    if (!ok) return;
  }
  const biosToUse = plan.mismatch ? [] : plan.use;
  state.gameKey = baseName(main.name);

  $('#setup').hidden = true;
  $('#player').hidden = false;
  $('#gameTitle').textContent = state.gameKey;
  $('#loading').hidden = false;
  $('#loadingText').textContent = 'Downloading emulator & loading game…';
  setPadVisible(isTouch() || localStorageGet('pad') === '1');

  const canvas = document.createElement('canvas');
  $('#screen').append(canvas);

  let disc = null;
  try {
    // The game is not loaded into memory: the emulator reads it straight from the stored file, 1 MB
    // at a time, when it needs it (see openGameFiles). Older browsers fall back to 8 MB pieces in memory.
    disc = await openGameFiles(files, (frac) => {
      $('#loadingText').textContent = `Loading game into memory… ${Math.round(frac * 100)}%`;
    });
    $('#loadingText').textContent = 'Starting emulator…';
    const sram = await store.get(`sram:${state.gameKey}`);
    state.emu = await Nostalgist.launch({
      element: canvas,
      core: 'pcsx_rearmed',
      // Tiny stand-ins; the real data is attached in beforeLaunch without extra copies.
      rom: files.map((f) => ({ fileName: f.name, fileContent: new Blob([new Uint8Array(1)]) })),
      bios: biosToUse.length ? biosToUse.map((b) => ({ fileName: b.name, fileContent: b.blob })) : undefined,
      sram: sram instanceof Blob ? sram : undefined,
      retroarchConfig: { ...(state.lowEnd ? LOW_END_RETROARCH : {}), ...(KEY_LAYOUTS[state.keyLayout] ?? KEY_LAYOUTS.arrows) },
      retroarchCoreConfig: {
        ...(state.lowEnd ? LOW_END_CORE : {}),
        ...(state.psxSpeed !== 'default' ? { pcsx_rearmed_psxclock: state.psxSpeed } : {}),
        // The PCSX ReARMed core skips the BIOS intro by default; this turns it back on.
        pcsx_rearmed_show_bios_bootlogo: state.bootLogo ? 'enabled' : 'disabled',
      },
      size: screenSize(),
      beforeLaunch: (nostalgist) => attachGameFiles(nostalgist, disc),
    });
  } catch (err) {
    console.error(err);
    closeGameFiles(disc);
    disc = null;
    canvas.remove();
    backToSetup();
    setTab('games');
    const size = files.reduce((n, f) => n + asBlob(f).size, 0);
    showError('#setupError', isOutOfMemory(err) ? outOfMemoryText(size) : `Could not start the game: ${err?.message || err}`);
    return;
  }

  $('#loading').hidden = true;
  state.paused = false;
  updateMenuLabels();
  resizeObserver.observe($('#screen'));
  state.sramTimer = setInterval(persistSram, 60_000);
  requestWakeLock();
  if (!biosToUse.length) {
    toast(plan.mismatch ? `No ${info.region} BIOS: using the built-in BIOS` : 'Running with the built-in HLE BIOS. If the game hangs, add a real BIOS.');
  } else if (info.region) {
    toast(`${info.region} game: using ${biosToUse.map((b) => b.name).join(', ')}`);
  }

  // Only save to the library once the game has proven it can run.
  if (libraryId) updateLibraryEntry(libraryId, { lastPlayed: Date.now(), region: info.region, serial: info.serial });
  else if ($('#saveToLibrary').checked) saveToLibrary(files, info);
}

// ---------- Low-memory game loading ----------
// The emulator reads the game through its in-memory file system. Nostalgist would copy the whole file
// into memory several times ("Array buffer allocation failed" on Chromebooks), so we give it tiny
// stand-in files and make the file node read from the real file instead:
// - normally straight from the stored file (Blob) with synchronous 1 MB range reads, keeping only the
//   last 24 MB in memory, so a 700 MB game costs ~25 MB instead of 700 MB;
// - if the browser can't do that, the game is read into 8 MB pieces (memory ≈ game size).
const CHUNK_SIZE = 8 * 1024 * 1024;
const BLOCK_SIZE = 1024 * 1024;
const CACHE_BLOCKS = 24;

function syncRange(url, start, end) {
  const x = new XMLHttpRequest();
  x.open('GET', url, false); // synchronous: the emulator's file reads can't wait for a Promise
  x.overrideMimeType('text/plain; charset=x-user-defined'); // bytes come back 1:1 as chars
  x.setRequestHeader('Range', `bytes=${start}-${end}`);
  x.send();
  return x;
}

function openLazyFile(f) {
  const blob = asBlob(f);
  const url = URL.createObjectURL(blob);
  const cache = new Map();
  const file = { name: f.name, size: blob.size, url, lazy: true };
  file.block = (i) => {
    let b = cache.get(i);
    if (b) {
      cache.delete(i); // most recently used goes last
      cache.set(i, b);
      return b;
    }
    const start = i * BLOCK_SIZE;
    const end = Math.min(blob.size, start + BLOCK_SIZE) - 1;
    const x = syncRange(url, start, end);
    const text = x.responseText;
    if (x.status !== 206 || text.length !== end - start + 1) throw new Error(`could not read the game file (HTTP ${x.status})`);
    b = new Uint8Array(text.length);
    for (let k = 0; k < text.length; k++) b[k] = text.charCodeAt(k) & 255;
    cache.set(i, b);
    if (cache.size > CACHE_BLOCKS) cache.delete(cache.keys().next().value);
    return b;
  };
  return file;
}

// Checks once that synchronous range reads from a Blob work here (Chrome, Edge, Firefox, Safari do).
let lazyOk = null;
function lazyReadsWork() {
  if (lazyOk !== null) return lazyOk;
  try {
    const probe = new Blob([new Uint8Array([1, 2, 3, 250, 5, 6])]);
    const url = URL.createObjectURL(probe);
    const x = syncRange(url, 2, 4);
    URL.revokeObjectURL(url);
    const t = x.responseText;
    lazyOk = x.status === 206 && t.length === 3 && (t.charCodeAt(0) & 255) === 3 && (t.charCodeAt(1) & 255) === 250;
  } catch {
    lazyOk = false;
  }
  return lazyOk;
}

async function openGameFiles(files, onProgress) {
  if (lazyReadsWork()) return files.map(openLazyFile);
  return readGameChunks(files, onProgress);
}

function closeGameFiles(disc) {
  for (const f of disc ?? []) if (f.url) URL.revokeObjectURL(f.url);
}

async function readGameChunks(files, onProgress) {
  const total = files.reduce((n, f) => n + asBlob(f).size, 0) || 1;
  let done = 0;
  const out = [];
  for (const f of files) {
    const blob = asBlob(f);
    const chunks = [];
    for (let p = 0; p < blob.size; p += CHUNK_SIZE) {
      chunks.push(new Uint8Array(await blob.slice(p, p + CHUNK_SIZE).arrayBuffer()));
      done += Math.min(CHUNK_SIZE, blob.size - p);
      onProgress?.(done / total);
    }
    out.push({ name: f.name, size: blob.size, chunks });
  }
  return out;
}

function chunkedRead(file, buffer, offset, length, position) {
  if (position >= file.size) return 0;
  const n = Math.min(length, file.size - position);
  const size = file.lazy ? BLOCK_SIZE : CHUNK_SIZE;
  let done = 0;
  while (done < n) {
    const p = position + done;
    const i = Math.floor(p / size);
    const from = p - i * size;
    const k = Math.min(n - done, size - from);
    const piece = file.lazy ? file.block(i) : file.chunks[i];
    buffer.set(piece.subarray(from, from + k), offset + done);
    done += k;
  }
  readStats.bytes += n; // visible as window.__play1ReadStats, handy for debugging
  readStats.lazy = !!file.lazy;
  return n;
}
const readStats = (window.__play1ReadStats = { bytes: 0 });
window.__play1 = { state }; // test hook

// Swaps the stand-in files Nostalgist wrote for nodes that read from the pieces.
function attachGameFiles(nostalgist, disc) {
  const FS = nostalgist.getEmscriptenFS();
  const roms = nostalgist.getEmulator().getOptions().rom; // same order as the files we passed
  const dir = '/home/web_user/retroarch/userdata/content';
  disc.forEach((file, i) => {
    const name = roms[i]?.name ?? file.name;
    const path = `${dir}/${name}`;
    try {
      FS.unlink(path);
    } catch {
      // not there yet
    }
    FS.writeFile(path, new Uint8Array(0));
    const node = FS.lookupPath(path).node;
    node.usedBytes = file.size; // MEMFS reports this as the file size
    node.stream_ops = {
      ...node.stream_ops,
      read: (stream, buffer, offset, length, position) => chunkedRead(file, buffer, offset, length, position),
      write: (stream, buffer, offset, length) => length, // the game file is read-only; ignore writes
    };
  });
}

const isOutOfMemory = (err) =>
  err instanceof RangeError || /allocation failed|out of memory|memory access out of bounds|Cannot enlarge memory/i.test(String(err?.message ?? err));

function outOfMemoryText(size) {
  const ram = navigator.deviceMemory ? ` (this device reports about ${navigator.deviceMemory} GB of RAM)` : '';
  return (
    `Not enough memory to load this game (${formatSize(size)})${ram}. ` +
    'Close other tabs and apps, then try again. If it still fails, use a smaller copy of the game: ' +
    'a .chd file is usually 40-60% smaller than .bin/.iso, and .pbp is also compressed.'
  );
}

function backToSetup() {
  $('#player').hidden = true;
  $('#setup').hidden = false;
  $('#menu').hidden = true;
  renderLibrary();
}

// ---------- Saved games (library) ----------
// Metadata lives under the key 'library'; the files live under 'gamedata:<id>' so the list
// can be shown without touching the big game files.
const gameId = (files) => `${baseName(files[0].name)}|${files.reduce((n, f) => n + f.size, 0)}`;
const loadLibrary = async () => (await store.get('library')) ?? [];
const asBlob = (f) => f.blob ?? f; // File (device) or { name, blob } (download)

// Stores the files and the list entry. Throws (e.g. QuotaExceededError) after cleaning up.
async function addToLibrary(id, files, meta = {}) {
  await navigator.storage?.persist?.().catch(() => {});
  try {
    await store.set(`gamedata:${id}`, files.map((f) => ({ name: f.name, blob: asBlob(f) })));
    const sizes = files.map((f) => asBlob(f).size);
    const entry = {
      id,
      title: meta.title ?? baseName(files[0].name),
      size: sizes.reduce((n, s) => n + s, 0),
      files: files.map((f, i) => ({ name: f.name, size: sizes[i] })),
      addedAt: Date.now(),
      lastPlayed: meta.lastPlayed ?? 0,
      source: meta.source,
      region: meta.region ?? null,
      serial: meta.serial ?? null,
    };
    await store.set('library', [entry, ...(await loadLibrary()).filter((g) => g.id !== id)]);
    return entry;
  } catch (err) {
    await store.del(`gamedata:${id}`).catch(() => {});
    throw err;
  }
}

async function saveToLibrary(files, info = {}) {
  const id = gameId(files);
  if ((await loadLibrary()).some((g) => g.id === id)) {
    await updateLibraryEntry(id, { lastPlayed: Date.now() });
    return;
  }
  toast('Saving game to your library…');
  try {
    await addToLibrary(id, files, { lastPlayed: Date.now(), region: info.region, serial: info.serial });
    toast('Game saved, next time just tap it');
  } catch (err) {
    console.warn(err);
    toast(err?.name === 'QuotaExceededError' ? 'Browser storage is full, game not saved' : 'Could not save the game');
  }
  if (!$('#setup').hidden) renderLibrary();
}

async function updateLibraryEntry(id, patch) {
  const lib = await loadLibrary();
  await store.set('library', lib.map((g) => (g.id === id ? { ...g, ...patch } : g))).catch(() => {});
}

async function removeFromLibrary(id) {
  await store.del(`gamedata:${id}`).catch(() => {});
  await store.set('library', (await loadLibrary()).filter((g) => g.id !== id)).catch(() => {});
  renderLibrary();
}

async function playFromLibrary(id) {
  hideError('#setupError');
  const files = await store.get(`gamedata:${id}`);
  if (!files?.length) {
    setTab('games');
    showError('#setupError', 'This game is no longer stored in the browser (the browser may have cleared it to free space). Add it again.');
    removeFromLibrary(id);
    return;
  }
  const entry = (await loadLibrary()).find((g) => g.id === id);
  start(files.map((f) => new File([f.blob], f.name)), id, entry && { region: entry.region, serial: entry.serial });
}

const relTime = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
function timeAgo(ts) {
  const min = Math.round((ts - Date.now()) / 60000);
  if (min > -60) return relTime.format(min, 'minute');
  if (min > -1440) return relTime.format(Math.round(min / 60), 'hour');
  return relTime.format(Math.round(min / 1440), 'day');
}
const whenText = (g) => (g.lastPlayed ? `played ${timeAgo(g.lastPlayed)}` : `added ${timeAgo(g.addedAt)}`);

async function renderLibrary() {
  const lib = (await loadLibrary()).sort((a, b) => (b.lastPlayed || b.addedAt || 0) - (a.lastPlayed || a.addedAt || 0));
  $('#librarySection').hidden = lib.length === 0;
  $('#library').replaceChildren(
    ...lib.map((g) => {
      const li = document.createElement('li');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'lib-play';
      open.dataset.open = g.id;
      const text = document.createElement('span');
      text.className = 'lib-text';
      const title = document.createElement('span');
      title.className = 'lib-title';
      title.textContent = g.title;
      const meta = document.createElement('span');
      meta.className = 'lib-meta';
      meta.textContent = `${formatSize(g.size)}${g.region ? ` · ${g.region}` : ''} · ${whenText(g)}${g.source ? ' · GitHub' : ''}`;
      text.append(title, meta);
      open.append(text);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'lib-del';
      del.dataset.del = g.id;
      del.setAttribute('aria-label', `Delete ${g.title}`);
      del.textContent = '✕';
      li.append(open, del);
      return li;
    }),
  );
  const est = await navigator.storage?.estimate?.().catch(() => null);
  $('#storageInfo').textContent = est ? `${formatSize(est.usage)} used` : '';
  refreshInstalledMarks();
}

$('#library').addEventListener('click', async (e) => {
  const openId = e.target.closest('[data-open]')?.dataset.open;
  if (openId) return openSheet(openId);
  const delId = e.target.closest('[data-del]')?.dataset.del;
  if (!delId) return;
  const g = (await loadLibrary()).find((x) => x.id === delId);
  if (confirm(`Delete "${g?.title ?? delId}" from your library? Its save states and memory card are kept.`)) removeFromLibrary(delId);
});

// ---------- Game sheet: tap a saved game, then press Play ----------
let sheetId = null;

async function openSheet(id) {
  const g = (await loadLibrary()).find((x) => x.id === id);
  if (!g) return;
  sheetId = id;
  $('#sheetTitle').textContent = g.title;
  const bits = [formatSize(g.size), whenText(g)];
  if (g.source) bits.push(`from ${g.source.repo} (${g.source.tag})`);
  $('#sheetMeta').textContent = bits.join(' · ');
  $('#sheetRegion').textContent = g.region
    ? `Region: ${region.REGION_LABEL[g.region]}${g.serial ? ` · ${g.serial}` : ''}. ${biosNote(g.region)}`
    : 'Region: not detected yet. It is checked when you press Play.';
  $('#sheetFiles').replaceChildren(
    ...(g.files ?? []).map((f, i) => {
      const li = document.createElement('li');
      li.className = i === 0 ? 'main' : '';
      const name = document.createElement('span');
      name.textContent = f.name;
      const size = document.createElement('span');
      size.textContent = formatSize(f.size);
      li.append(name, size);
      return li;
    }),
  );
  $('#sheet').hidden = false;
  $('#sheetPlay').focus();
}

function closeSheet() {
  $('#sheet').hidden = true;
  sheetId = null;
}

$('#sheetPlay').addEventListener('click', () => {
  const id = sheetId;
  closeSheet();
  if (id) playFromLibrary(id);
});
$('#sheetDelete').addEventListener('click', async () => {
  const id = sheetId;
  if (!id) return;
  const g = (await loadLibrary()).find((x) => x.id === id);
  if (confirm(`Delete "${g?.title ?? id}" from the cache? Its save states and memory card are kept.`)) {
    closeSheet();
    removeFromLibrary(id);
  }
});
$('#sheetClose').addEventListener('click', closeSheet);
$('#sheet').addEventListener('click', (e) => {
  if (e.target === $('#sheet')) closeSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet();
});

// ---------- GitHub releases ----------
let ghGames = new Map(); // game id -> game
let installing = null; // { id, abort }

function parseRepo(input) {
  const s = input.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  let m;
  if (/^github\.com\//i.test(s)) m = s.match(/^github\.com\/([\w.-]+)\/([\w.-]+)/i);
  else m = s.match(/^([\w.-]+)\/([\w.-]+)(?:[/?#].*)?$/);
  return m ? `${m[1]}/${m[2].replace(/\.git$/i, '')}` : null;
}

const ghAuth = () => (state.token ? { Authorization: `Bearer ${state.token}` } : {});

async function ghError(res) {
  if (res.status === 401) return new Error('GitHub rejected the token. Check it in the BIOS tab.');
  if (res.status === 404) {
    return new Error('Repository not found, or it has no public releases. Private repos need a token (BIOS tab).');
  }
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    const when = reset ? new Date(reset).toLocaleTimeString() : 'later';
    return new Error(`GitHub API rate limit reached. It resets around ${when}. Adding a token (BIOS tab) raises the limit.`);
  }
  return new Error(`GitHub returned HTTP ${res.status}.`);
}

// GitHub's API: straight, or through the download relays when the network blocks api.github.com.
async function ghApi(url) {
  const headers = { Accept: 'application/vnd.github+json', ...ghAuth() };
  try {
    return await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  } catch (err) {
    console.warn('[Play-1] GitHub API blocked, trying the relays', err?.message);
  }
  for (const p of proxyList()) {
    try {
      const res = await fetch(proxyUrl(url, p), { headers, signal: AbortSignal.timeout(15000) });
      if (res.status < 500) return res;
    } catch {}
  }
  throw new Error('This network blocks GitHub and every download relay. Try another network, or set a relay that works here in the BIOS tab.');
}

// Walks all release pages (up to 500 releases).
async function fetchReleasesFromApi(repo, onPage, viaRelays = true) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const url = `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`;
    const res = viaRelays ? await ghApi(url) : await fetch(url, { headers: { Accept: 'application/vnd.github+json', ...ghAuth() }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw await ghError(res);
    const batch = await res.json();
    all.push(...batch);
    onPage?.(all.length);
    if (batch.length < 100) break;
  }
  return all;
}

// ---------- School-network mirror ----------
// Filters that block GitHub's release-file host and every relay still let raw.githubusercontent.com
// through: it is where the chat fetches Geometry Dash and Snow Rider from. The games repo's
// "Mirror releases" workflow copies every release file into its `mirror` branch in 16 MB parts
// with an index.json; the page reads those parts from raw (or jsDelivr, which serves files up to
// 20 MB) with plain fetch(), the same way the chat loads those games.
const mirrorBases = (repo) => [
  `https://raw.githubusercontent.com/${repo}/mirror/`,
  `https://cdn.jsdelivr.net/gh/${repo}@mirror/`,
];
const notAPage = (res) => !/text\/html/i.test(res.headers.get('content-type') || '');

async function fetchMirrorIndex(repo) {
  for (const base of mirrorBases(repo)) {
    try {
      const res = await fetch(`${base}index.json`, { signal: AbortSignal.timeout(10000), cache: 'no-cache' });
      if (!res.ok || !notAPage(res)) continue;
      const index = await res.json();
      if (index?.format === 'gh-mirror-1' && Array.isArray(index.releases)) return index;
    } catch {}
  }
  return null;
}

// Gives each asset that the mirror holds a `mirror` entry ({ repo, dir, parts, part_size }).
function attachMirror(repo, releases, index) {
  if (!index) return releases;
  const byId = new Map();
  for (const r of index.releases) for (const a of r.assets ?? []) if (a.mirror) byId.set(a.id, a.mirror);
  for (const r of releases) for (const a of r.assets ?? []) {
    const m = byId.get(a.id);
    if (m && (!m.size || m.size === a.size)) a.mirror = { ...m, repo };
  }
  return releases;
}

// The release list: from GitHub's API when it answers, else from the mirror's index.json.
async function fetchReleases(repo, onPage) {
  const index = await fetchMirrorIndex(repo);
  try {
    // with a mirror, don't wait on the relays: the index already has the list
    return attachMirror(repo, await fetchReleasesFromApi(repo, onPage, !index), index);
  } catch (err) {
    if (!index) throw err;
    console.warn('[Play-1] GitHub API unavailable, using the mirror list', err?.message);
    onPage?.(index.releases.length);
    return attachMirror(repo, structuredClone(index.releases), index);
  }
}

// Downloads a mirrored asset part by part (4 at a time) from raw.githubusercontent.com, falling
// back to jsDelivr per part. Throws if a part can't be had from either.
async function downloadFromMirror(asset, onProgress, signal) {
  const m = asset.mirror;
  const size = asset.size;
  const partSize = m.part_size || 16 * 1024 * 1024;
  const bases = mirrorBases(m.repo);
  const got = new Array(m.parts).fill(0);
  const report = () => onProgress(got.reduce((a, b) => a + b, 0));
  const blobs = new Array(m.parts);
  let lastError = '';
  async function part(k) {
    const want = k === m.parts - 1 ? size - partSize * k : partSize;
    for (let round = 0; round < 3; round++) {
      for (const base of bases) {
        try {
          const res = await fetch(`${base}${m.dir}/${String(k).padStart(3, '0')}.part`, { signal });
          if (!res.ok || !notAPage(res)) { lastError = res.ok ? 'blocked (a web page came back)' : `HTTP ${res.status}`; res.body?.cancel?.(); continue; }
          const blob = await readBody(res, 0, (n) => { got[k] = n; report(); });
          if (blob.size === want) return blob;
          lastError = 'a part ended early';
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          lastError = err?.message ?? 'network error';
        }
        got[k] = 0;
      }
    }
    throw new Error(`part ${k + 1} of ${m.parts} failed (${lastError})`);
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, m.parts) }, async () => {
    while (next < m.parts) {
      const k = next++;
      blobs[k] = await part(k);
    }
  }));
  const blob = new Blob(blobs);
  if (blob.size !== size) throw new Error('the mirrored file has the wrong size');
  return blob;
}

function makeGame(repo, rel, title, kind, assets, problem = '', mode = 'game') {
  return {
    id: `${mode === 'bios' ? 'bios' : 'gh'}:${repo.toLowerCase()}:${rel.tag_name}:${assets[0].name}`,
    mode,
    repo,
    title,
    kind,
    assets,
    size: assets.reduce((n, a) => n + (a.size || 0), 0),
    problem,
    release: {
      tag: rel.tag_name,
      name: rel.name || rel.tag_name,
      date: rel.published_at || rel.created_at,
      prerelease: Boolean(rel.prerelease),
    },
  };
}

// Turns release assets into installable games: one file per game (chd, pbp, iso, img, bin),
// a .cue plus its .bin files, or a .zip that is unpacked on install.
function findGames(repo, releases) {
  const games = [];
  for (const rel of releases) {
    if (rel.draft) continue;
    const assets = rel.assets ?? [];
    const used = new Set();
    const cues = assets.filter((a) => ext(a.name) === 'cue');
    const bins = assets.filter((a) => ext(a.name) === 'bin');
    for (const cue of cues) {
      const stem = baseName(cue.name).toLowerCase();
      let mine = bins.filter((b) => !used.has(b) && baseName(b.name).toLowerCase().startsWith(stem));
      if (!mine.length && cues.length === 1) mine = bins.filter((b) => !used.has(b));
      mine.forEach((b) => used.add(b));
      used.add(cue);
      games.push(makeGame(repo, rel, baseName(cue.name), 'cuebin', [cue, ...mine], mine.length ? '' : 'No matching .bin files in this release.'));
    }
    for (const a of assets) {
      if (used.has(a)) continue;
      const e = ext(a.name);
      if (SINGLE_EXT.includes(e) || e === 'bin') games.push(makeGame(repo, rel, baseName(a.name), e, [a]));
      else if (e === 'zip') games.push(makeGame(repo, rel, baseName(a.name), 'zip', [a]));
      else if (UNSUPPORTED_ARCHIVES.includes(e)) {
        games.push(makeGame(repo, rel, baseName(a.name), 'archive', [a], `.${e} archives can't be opened in the browser. Use CHD or ZIP.`));
      }
    }
  }
  return games;
}

// BIOS files in releases: an exactly-512 KB .bin/.rom, or a .zip whose name looks like a BIOS pack.
function findBios(repo, releases) {
  const out = [];
  for (const rel of releases) {
    if (rel.draft) continue;
    for (const a of rel.assets ?? []) {
      const e = ext(a.name);
      const base = baseName(a.name).toLowerCase();
      if ((e === 'bin' || e === 'rom') && a.size === BIOS_SIZE) out.push(makeGame(repo, rel, baseName(a.name), e, [a], '', 'bios'));
      else if (e === 'zip' && /bios|scph|psx|playstation/.test(base)) out.push(makeGame(repo, rel, baseName(a.name), 'zip', [a], '', 'bios'));
    }
  }
  return out;
}

const biosSource = (g) => ({ repo: g.repo, tag: g.release.tag, asset: g.assets[0].name });
const biosInstalled = (g) => state.biosList.some((b) => b.source && b.source.repo === g.repo && b.source.tag === g.release.tag && b.source.asset === g.assets[0].name);

const KIND_LABEL = { chd: 'CHD', pbp: 'PBP', iso: 'ISO', img: 'IMG', bin: 'BIN', cuebin: 'CUE+BIN', zip: 'ZIP', archive: 'ARCHIVE' };

function gameItem(g) {
  const li = document.createElement('li');
  li.className = 'gh-item';
  li.dataset.gid = g.id;
  const info = document.createElement('div');
  info.className = 'gh-info';
  const title = document.createElement('span');
  title.className = 'lib-title';
  title.textContent = g.title;
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = g.mode === 'bios' ? (g.kind === 'zip' ? 'BIOS ZIP' : 'BIOS') : (KIND_LABEL[g.kind] ?? g.kind.toUpperCase());
  title.append(badge);
  const hint = g.mode === 'bios' ? region.biosRegionFromName(g.assets[0].name) : region.regionFromName(g.assets[0].name);
  if (hint) {
    const rb = document.createElement('span');
    rb.className = 'badge';
    rb.textContent = hint === 'ANY' ? 'ANY REGION' : hint;
    title.append(rb);
  }
  const meta = document.createElement('span');
  meta.className = 'lib-meta';
  meta.textContent = `${formatSize(g.size)}${g.assets.length > 1 ? ` · ${g.assets.length} files` : ''}`;
  info.append(title, meta);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small';
  btn.dataset.act = 'install';
  btn.textContent = 'Install';
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.hidden = true;
  bar.append(document.createElement('i'));
  const msg = document.createElement('div');
  msg.className = 'msg';
  msg.hidden = !g.problem;
  msg.textContent = g.problem;
  // Shown when a download is blocked: plain links plus a picker to add the downloaded files by hand.
  const manual = document.createElement('div');
  manual.className = 'manual';
  manual.hidden = true;
  const lead = document.createElement('span');
  lead.textContent = 'Download by hand:';
  manual.append(lead);
  for (const a of g.assets) {
    const link = document.createElement('a');
    link.href = a.browser_download_url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = a.name;
    manual.append(link);
  }
  const pick = document.createElement('label');
  pick.className = 'btn small';
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.dataset.manual = '1';
  pick.append(input, document.createTextNode('Add downloaded file(s)'));
  manual.append(pick);
  li.append(info, btn, bar, msg, manual);
  return li;
}

function renderResults(repo, games, releaseCount, mode = 'games') {
  ghGames = new Map(games.map((g) => [g.id, g]));
  const root = $('#ghResults');
  if (!games.length) {
    const card = document.createElement('section');
    card.className = 'card';
    const p = document.createElement('p');
    p.className = 'hint';
    p.style.margin = '0';
    const what = mode === 'bios' ? '512 KB BIOS files' : 'PS1 game files';
    p.textContent = releaseCount
      ? `No ${what} found in the ${releaseCount} release${releaseCount === 1 ? '' : 's'} of ${repo}.`
      : `${repo} has no releases.`;
    card.append(p);
    root.replaceChildren(card);
    return;
  }
  const byRelease = new Map();
  for (const g of games) {
    if (!byRelease.has(g.release.tag)) byRelease.set(g.release.tag, []);
    byRelease.get(g.release.tag).push(g);
  }
  root.replaceChildren(
    ...[...byRelease.values()].map((list) => {
      const rel = list[0].release;
      const section = document.createElement('section');
      section.className = 'card rel';
      const head = document.createElement('div');
      head.className = 'rel-head';
      const h3 = document.createElement('h3');
      h3.textContent = rel.name + (rel.prerelease ? ' (pre-release)' : '');
      const date = document.createElement('span');
      date.textContent = rel.date ? new Date(rel.date).toLocaleDateString() : '';
      head.append(h3, date);
      const ul = document.createElement('ul');
      ul.className = 'gh-list';
      ul.append(...list.map(gameItem));
      section.append(head, ul);
      return section;
    }),
  );
  refreshInstalledMarks();
}

// Updates each row: Install / Open (already installed) / Cancel (installing) / disabled.
async function refreshInstalledMarks() {
  const rows = document.querySelectorAll('#ghResults .gh-item');
  if (!rows.length) return;
  const ids = new Set((await loadLibrary()).map((g) => g.id));
  for (const li of rows) {
    const g = ghGames.get(li.dataset.gid);
    const btn = li.querySelector('[data-act]');
    if (!g || !btn) continue;
    const badge = li.querySelector('.badge.ok');
    if (li.dataset.busy) {
      btn.textContent = 'Cancel';
      btn.dataset.act = 'cancel';
      btn.disabled = false;
    } else if (g.mode === 'bios' && biosInstalled(g)) {
      li.querySelector('.manual').hidden = true;
      btn.textContent = 'Installed';
      btn.dataset.act = 'none';
      btn.disabled = true;
    } else if (g.mode !== 'bios' && ids.has(g.id)) {
      li.querySelector('.manual').hidden = true;
      btn.textContent = 'Open';
      btn.dataset.act = 'open';
      btn.disabled = false;
      if (!badge) {
        const b = document.createElement('span');
        b.className = 'badge ok';
        b.textContent = 'Installed';
        li.querySelector('.lib-title').append(b);
      }
    } else {
      badge?.remove();
      const unavailable = Boolean(g.problem) || g.kind === 'archive';
      btn.textContent = unavailable ? 'Unavailable' : 'Install';
      btn.dataset.act = 'install';
      btn.disabled = unavailable || Boolean(installing);
    }
  }
}

// What the GitHub tab looks for: PS1 games or BIOS files. The fetched releases are kept so
// switching mode doesn't cost another API call.
let ghMode = 'games';
let ghCache = null; // { repo, releases }

function renderForMode() {
  if (!ghCache) return;
  const { repo, releases } = ghCache;
  const found = ghMode === 'bios' ? findBios(repo, releases) : findGames(repo, releases);
  renderResults(repo, found, releases.length, ghMode);
  const noun = ghMode === 'bios' ? 'BIOS file' : 'game';
  setPill('#ghStatus', `${found.length} ${noun}${found.length === 1 ? '' : 's'}`, found.length > 0);
}

function setGhMode(mode) {
  ghMode = mode;
  for (const b of document.querySelectorAll('.seg-btn')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('#ghHint').innerHTML =
    mode === 'bios'
      ? 'Paste a GitHub repository (<code>owner/repo</code> or its URL). Play-1 looks in every release for 512 KB BIOS files (<code>scph5501.bin</code> and similar) or ZIPs that contain them, and installs them into your BIOS list. Only use repos that legally host the files.'
      : 'Paste a GitHub repository (<code>owner/repo</code> or its URL). Play-1 searches every release for PS1 games (<code>.chd</code>, <code>.pbp</code>, <code>.iso</code>, <code>.cue</code> + <code>.bin</code>, or <code>.zip</code>). Only use repos that legally host the files.';
  hideError('#ghError');
  if (ghCache) renderForMode();
  else $('#ghResults').replaceChildren();
}
$('.seg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]');
  if (b) setGhMode(b.dataset.mode);
});

async function goGithub(mode) {
  await store.set('setupDone', true).catch(() => {});
  showScreen('setup');
  setTab('github');
  setGhMode(mode);
  $('#ghRepo').focus();
}
$('#frFromGh').addEventListener('click', () => goGithub('bios'));
$('#biosFromGh').addEventListener('click', () => goGithub('bios'));

async function searchRepo() {
  hideError('#ghError');
  if (installing) return showError('#ghError', 'Wait for the current install to finish (or cancel it) before searching again.');
  const repo = parseRepo($('#ghRepo').value);
  if (!repo) {
    return showError('#ghError', 'Enter a repository like owner/repo or https://github.com/owner/repo.');
  }
  $('#ghRepo').value = repo;
  store.set('lastRepo2', repo).catch(() => {});
  const btn = $('#ghSearch');
  btn.disabled = true;
  setPill('#ghStatus', 'Searching…');
  $('#ghResults').replaceChildren();
  try {
    ghCache = { repo, releases: await fetchReleases(repo, (n) => setPill('#ghStatus', `${n} releases…`)) };
    renderForMode();
  } catch (err) {
    console.error(err);
    ghCache = null;
    setPill('#ghStatus', 'Failed');
    showError('#ghError', err?.message || String(err));
  } finally {
    btn.disabled = false;
  }
}
$('#ghSearch').addEventListener('click', searchRepo);
$('#ghRepo').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') searchRepo();
});

$('#ghResults').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const li = btn.closest('.gh-item');
  const g = ghGames.get(li.dataset.gid);
  if (!g) return;
  if (btn.dataset.act === 'install') installGame(g, li);
  else if (btn.dataset.act === 'cancel') installing?.abort.abort();
  else if (btn.dataset.act === 'open') openSheet(g.id);
});

$('#ghResults').addEventListener('change', (e) => {
  const input = e.target.closest('input[data-manual]');
  if (!input) return;
  const li = input.closest('.gh-item');
  const g = ghGames.get(li.dataset.gid);
  const files = [...input.files];
  input.value = '';
  if (g && files.length) importManual(g, li, files);
});

// Adds files the user downloaded by hand (CHD/PBP/ISO, CUE + BIN, or a ZIP) as this game.
async function importManual(game, li, picked) {
  const msg = li.querySelector('.msg');
  msg.hidden = false;
  msg.classList.remove('err');
  msg.textContent = 'Adding files…';
  try {
    if (game.mode === 'bios') {
      const found = picked.length === 1 && ext(picked[0].name) === 'zip' ? await extractBiosZip(picked[0]) : picked;
      if (!found.length) throw new Error('No 512 KB BIOS files were found in what you selected.');
      const problems = await addBiosFiles(found, null, biosSource(game));
      if (problems.length) throw new Error(problems.join(' '));
      msg.hidden = true;
      return;
    }
    let files = picked.map((f) => ({ name: f.name, blob: f }));
    if (files.length === 1 && ext(files[0].name) === 'zip') files = await extractGameZip(files[0].blob);
    files = orderGameFiles(files);
    if (!files.length) throw new Error('No PS1 game files found. Choose the .chd, .pbp, .iso, .cue (with its .bin files) or the .zip.');
    if (ext(files[0].name) === 'cue' && files.length === 1) throw new Error('A .cue needs its .bin files. Select them all together.');
    const info = await region.detectGame(files);
    await addToLibrary(game.id, files, { title: game.title, source: { type: 'github', repo: game.repo, tag: game.release.tag }, region: info.region, serial: info.serial });
    msg.hidden = true;
  } catch (err) {
    console.error(err);
    msg.classList.add('err');
    msg.textContent = err?.name === 'QuotaExceededError' ? 'Browser storage is full. Delete a game or free disk space, then try again.' : err?.message || String(err);
  } finally {
    renderLibrary();
  }
}

// Streams the response into Blobs in 8 MB steps so a 700 MB game never sits in one big array.
async function readBody(res, expected, onProgress) {
  if (!res.body) {
    const b = await res.blob();
    onProgress(b.size);
    return b;
  }
  const reader = res.body.getReader();
  let blob = new Blob([]);
  let pending = [];
  let pendingSize = 0;
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingSize += value.byteLength;
    got += value.byteLength;
    if (pendingSize >= 8 * 1024 * 1024) {
      blob = new Blob([blob, ...pending]);
      pending = [];
      pendingSize = 0;
    }
    onProgress(got);
  }
  if (pending.length) blob = new Blob([blob, ...pending]);
  if (expected && blob.size < expected * 0.99) throw new Error('The download ended early. Try again.');
  return blob;
}

// Downloads one release asset. With a download proxy configured it goes through the proxy
// (which follows GitHub's redirect and adds CORS headers). The direct attempts are kept as a
// fallback, but browsers normally cannot read GitHub's release file host directly.
// Downloads through the relays in 8 MB pieces (Range requests), 4 at a time: each piece is a
// short call any relay can serve, a failed piece is asked again (from the next relay if needed)
// and the rest is kept. Returns null if no relay could start it. A relay that ignores ranges is
// read whole. A filter's block page (HTML instead of the file) counts as a failure.
const PIECE = 8 * 1024 * 1024;
const PARALLEL = 4;
async function downloadByPieces(asset, onProgress, signal, failures) {
  const size = asset.size;
  const targets = [];
  if (state.token && asset.url) targets.push({ url: asset.url, headers: { Accept: 'application/octet-stream', ...ghAuth() } });
  targets.push({ url: asset.browser_download_url, headers: {} });
  const routes = [];
  for (const p of proxyList()) for (const t of targets) if (t.url) routes.push({ p, t });
  if (!routes.length || !size) return null;
  let ri = 0;
  const done = new Map(); // piece start -> bytes so far
  const report = () => { let n = 0; for (const v of done.values()) n += v; onProgress(n); };
  async function piece(start, end, first) {
    for (let n = 0; n < routes.length * 2; n++) {
      const i = (ri + n) % routes.length;
      const r = routes[i];
      try {
        const res = await fetch(proxyUrl(r.t.url, r.p), { headers: { ...r.t.headers, Range: `bytes=${start}-${end}` }, signal });
        if (/text\/html/i.test(res.headers.get('content-type') || '')) {
          failures.push({ via: 'proxy', text: 'blocked (a web page came back)', network: false });
          res.body?.cancel?.();
          continue;
        }
        if (res.status === 200 && first) {
          const whole = await readBody(res, size, (got) => { done.set(0, got); report(); });
          ri = i;
          sessionStorage.setItem('p1-good-proxy', r.p);
          return { whole };
        }
        if (res.status !== 206) {
          failures.push({ via: 'proxy', text: res.status === 403 || res.status === 429 ? 'GitHub rate limit reached' : `HTTP ${res.status}`, network: false });
          res.body?.cancel?.();
          continue;
        }
        const blob = await readBody(res, 0, (got) => { done.set(start, got); report(); });
        if (blob.size !== end - start + 1) { failures.push({ via: 'proxy', text: 'a piece ended early', network: false }); done.set(start, 0); continue; }
        ri = i;
        sessionStorage.setItem('p1-good-proxy', r.p);
        return { blob };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        done.set(start, 0);
        failures.push({ via: 'proxy', text: err?.message ?? 'network error', network: err instanceof TypeError });
      }
    }
    return null;
  }
  const firstEnd = Math.min(size, PIECE) - 1;
  const head = await piece(0, firstEnd, true);
  if (!head) return null;
  if (head.whole) return head.whole;
  const starts = [];
  for (let st = firstEnd + 1; st < size; st += PIECE) starts.push(st);
  const parts = new Array(starts.length);
  let next = 0;
  let broken = false;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, starts.length) }, async () => {
    while (next < starts.length && !broken) {
      const k = next++;
      const got = await piece(starts[k], Math.min(size, starts[k] + PIECE) - 1, false);
      if (!got) { broken = true; return; }
      parts[k] = got.blob;
    }
  }));
  if (broken) throw Object.assign(new Error('The download stopped: every download relay failed partway. Try again.'), { manual: true });
  return new Blob([head.blob, ...parts]);
}

async function downloadAsset(asset, onProgress, signal) {
  const auth = { Accept: 'application/octet-stream', ...ghAuth() };
  const failures = []; // { via, text, network }
  if (asset.mirror) {
    try {
      return await downloadFromMirror(asset, onProgress, signal);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      console.warn('[Play-1] mirror download failed, trying the relays', err?.message);
      failures.push({ via: 'mirror', text: err?.message ?? 'failed', network: false });
      onProgress(0);
    }
  }
  const viaRelay = await downloadByPieces(asset, onProgress, signal, failures);
  if (viaRelay) return viaRelay;
  const attempts = [];
  attempts.push({ via: 'direct', url: asset.url, headers: auth });
  attempts.push({ via: 'direct', url: asset.browser_download_url, headers: {} });

  for (const at of attempts) {
    if (!at.url) continue;
    try {
      const res = await fetch(at.url, { headers: at.headers, signal });
      if (!res.ok) {
        const text = res.status === 403 || res.status === 429 ? 'GitHub rate limit reached' : `HTTP ${res.status}`;
        failures.push({ via: at.via, text, network: false });
        continue;
      }
      return await readBody(res, asset.size, onProgress);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      failures.push({ via: at.via, text: err?.message ?? 'network error', network: err instanceof TypeError });
    }
  }
  const proxyFails = failures.filter((f) => f.via === 'proxy');
  const directFails = failures.filter((f) => f.via === 'direct');
  let text;
  if (proxyFails.length) {
    text = `Every download relay failed (${[...new Set(proxyFails.map((f) => f.text))].slice(-3).join(' / ')}). This network may block them: set one that works here in the BIOS tab, or download the file by hand with the link below.`;
  } else if (directFails.length && directFails.every((f) => f.network)) {
    text = "GitHub doesn't let web pages download release files directly (its file host sends no CORS headers). Set a download proxy in the BIOS tab, or download the file yourself with the link below and add it here.";
  } else {
    text = `Download failed (${[...new Set(directFails.map((f) => f.text))].join(' / ') || 'unknown error'}). Use the link below to download it by hand and add it here.`;
  }
  const mirrorFail = failures.find((f) => f.via === 'mirror');
  if (mirrorFail) text = `The school-network copy failed too (${mirrorFail.text}). ${text}`;
  else if (!asset.mirror) text += " On school networks: add the 'Mirror releases' workflow to the games repo so its files can come from raw.githubusercontent.com.";
  const error = new Error(text);
  error.manual = true;
  throw error;
}

async function installGame(game, li) {
  if (installing) return;
  const abort = new AbortController();
  installing = { id: game.id, abort };
  li.dataset.busy = '1';
  const bar = li.querySelector('.bar');
  const fill = bar.firstElementChild;
  const msg = li.querySelector('.msg');
  bar.hidden = false;
  msg.hidden = false;
  msg.classList.remove('err');
  const progress = (frac, text) => {
    fill.style.width = `${Math.round(Math.min(1, frac) * 100)}%`;
    msg.textContent = text;
  };
  progress(0, 'Starting…');
  refreshInstalledMarks();
  try {
    await navigator.storage?.persist?.().catch(() => {});
    const total = game.size || 1;
    let done = 0;
    let files = [];
    for (const asset of game.assets) {
      const blob = await downloadAsset(
        asset,
        (got) => progress((done + got) / total, `Downloading ${asset.name}… ${formatSize(done + got)} / ${formatSize(total)}`),
        abort.signal,
      );
      done += asset.size || blob.size;
      files.push({ name: asset.name, blob });
    }
    if (game.mode === 'bios') {
      progress(1, 'Saving BIOS…');
      const found = game.kind === 'zip' ? await extractBiosZip(files[0].blob) : files.map((f) => new File([f.blob], f.name));
      if (!found.length) throw new Error('No 512 KB BIOS files were found in this download.');
      const problems = await addBiosFiles(found, null, biosSource(game));
      if (problems.length) throw new Error(problems.join(' '));
      bar.hidden = true;
      msg.hidden = true;
      return;
    }
    if (game.kind === 'zip') {
      progress(1, 'Extracting ZIP…');
      files = await extractGameZip(files[0].blob);
      if (!files.length) throw new Error('No PS1 game files (.chd, .pbp, .iso, .cue, .bin) were found inside this ZIP.');
    }
    files = orderGameFiles(files).length ? orderGameFiles(files) : files;
    progress(1, 'Checking region and saving…');
    const info = await region.detectGame(files);
    await addToLibrary(game.id, files, { title: game.title, source: { type: 'github', repo: game.repo, tag: game.release.tag }, region: info.region, serial: info.serial });
    bar.hidden = true;
    msg.hidden = true;
  } catch (err) {
    bar.hidden = true;
    msg.hidden = false;
    if (err?.name === 'AbortError') msg.textContent = 'Cancelled.';
    else {
      console.error(err);
      msg.classList.add('err');
      msg.textContent = err?.name === 'QuotaExceededError' ? 'Browser storage is full. Delete a game or free disk space, then try again.' : err?.message || String(err);
      if (err?.manual) li.querySelector('.manual').hidden = false;
    }
  } finally {
    delete li.dataset.busy;
    installing = null;
    renderLibrary(); // also refreshes the Install / Open buttons
  }
}

// ---------- ZIP reader (stored + deflate, no ZIP64) ----------
async function listZip(blob) {
  const tailSize = Math.min(blob.size, 65557);
  const tail = new DataView(await blob.slice(blob.size - tailSize).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('This file is not a valid ZIP archive.');
  const count = tail.getUint16(eocd + 10, true);
  const cdSize = tail.getUint32(eocd + 12, true);
  const cdOffset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported. Use a CHD file or a regular ZIP.');
  const cd = new DataView(await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const entries = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    const csize = cd.getUint32(p + 20, true);
    const usize = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    const offset = cd.getUint32(p + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(cd.buffer, p + 46, nameLen));
    if (csize === 0xffffffff || usize === 0xffffffff) throw new Error('ZIP64 archives are not supported. Use a CHD file or a regular ZIP.');
    if (flags & 1) throw new Error('Password-protected ZIP files are not supported.');
    entries.push({ name, method, csize, usize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipEntry(zip, en) {
  const head = new DataView(await zip.slice(en.offset, en.offset + 30).arrayBuffer());
  if (head.getUint32(0, true) !== 0x04034b50) throw new Error('Corrupt ZIP (bad file header).');
  const start = en.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const data = zip.slice(start, start + en.csize);
  if (en.method === 0) return data;
  if (en.method === 8) {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unzip files. Use a newer browser or a CHD file.');
    return new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
  }
  throw new Error(`Unsupported ZIP compression (method ${en.method}).`);
}

// Only exact-size BIOS dumps (512 KB .bin/.rom) are taken out of a ZIP.
async function extractBiosZip(blob) {
  const out = [];
  for (const en of await listZip(blob)) {
    const name = en.name.split('/').pop();
    if (en.name.endsWith('/') || name.startsWith('._') || !['bin', 'rom'].includes(ext(name)) || en.usize !== BIOS_SIZE) continue;
    out.push(new File([await readZipEntry(blob, en)], name));
  }
  return out;
}

async function extractGameZip(blob) {
  const out = [];
  for (const en of await listZip(blob)) {
    if (en.name.endsWith('/') || /(^|\/)(__MACOSX\/|\._)/.test(en.name)) continue;
    const name = en.name.split('/').pop();
    if (!GAME_EXT.includes(ext(name))) continue;
    out.push({ name, blob: await readZipEntry(blob, en) });
  }
  return out;
}

// ---------- Player ----------
async function exitGame() {
  await persistSram();
  clearInterval(state.sramTimer);
  resizeObserver.disconnect();
  releaseAll();
  try {
    state.emu?.exit({ removeCanvas: true });
  } catch (err) {
    console.warn(err);
  }
  state.emu = null;
  $('#screen canvas')?.remove();
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  backToSetup();
}

// The memory card (SRAM) is saved regularly so progress isn't lost when the tab closes.
async function persistSram() {
  const emu = state.emu;
  if (!emu) return;
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
    const blob = await Promise.race([emu.saveSRAM(), timeout]);
    if (blob?.size) await store.set(`sram:${state.gameKey}`, blob);
  } catch (err) {
    console.warn('Could not save the memory card', err);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!state.emu) return;
  if (document.visibilityState === 'hidden') {
    releaseAll();
    persistSram();
  } else {
    requestWakeLock();
  }
});

async function requestWakeLock() {
  try {
    state.wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    // not supported or denied, ignore
  }
}

// ---------- Screen size ----------
// RetroArch sizes its drawing surface to the element's on-screen size itself, so this only reports it.
function screenSize() {
  const el = $('#screen');
  return { width: Math.max(1, el.clientWidth), height: Math.max(1, el.clientHeight) };
}
const resizeObserver = new ResizeObserver(() => state.emu?.resize(screenSize()));

// ---------- In-game menu ----------
$('#menuBtn').addEventListener('click', () => toggleMenu());
function toggleMenu(force) {
  const menu = $('#menu');
  const open = force ?? menu.hidden;
  menu.hidden = !open;
  $('#menuBtn').setAttribute('aria-expanded', String(open));
}

$('#menu').addEventListener('click', async (e) => {
  const cmd = e.target.closest('[data-cmd]')?.dataset.cmd;
  if (!cmd || !state.emu) return;
  toggleMenu(false);
  const emu = state.emu;
  try {
    switch (cmd) {
      case 'save': {
        toast('Saving…');
        const { state: blob } = await emu.saveState();
        await store.set(`state:${state.gameKey}`, { blob, time: Date.now() });
        await persistSram();
        toast('State saved');
        break;
      }
      case 'load': {
        const saved = await store.get(`state:${state.gameKey}`);
        if (!saved) {
          toast('No saved state yet');
          break;
        }
        await emu.loadState(saved.blob);
        toast(`State loaded (${new Date(saved.time).toLocaleTimeString()})`);
        break;
      }
      case 'pause':
        state.paused ? emu.resume() : emu.pause();
        state.paused = !state.paused;
        break;
      case 'reset':
        emu.restart();
        state.paused = false;
        break;
      case 'fullscreen':
        if (document.fullscreenElement) await document.exitFullscreen();
        else await $('#player').requestFullscreen?.({ navigationUI: 'hide' });
        break;
      case 'pad':
        setPadVisible($('#player').classList.contains('pad-off'));
        localStorageSet('pad', $('#player').classList.contains('pad-off') ? '0' : '1');
        break;
      case 'exit':
        await exitGame();
        break;
    }
  } catch (err) {
    console.error(err);
    toast(`Failed: ${err?.message || err}`);
  }
  updateMenuLabels();
});

function updateMenuLabels() {
  $('[data-cmd="pause"]').textContent = state.paused ? '▶ Resume' : '⏸ Pause';
  $('[data-cmd="pad"]').textContent = $('#player').classList.contains('pad-off') ? '🎮 Show controls' : '🎮 Hide controls';
  $('[data-cmd="fullscreen"]').hidden = !document.fullscreenEnabled;
}

function setPadVisible(visible) {
  $('#player').classList.toggle('pad-off', !visible);
  updateMenuLabels();
}

let toastTimer = 0;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

// ---------- Touch controls ----------
// Every finger is tracked. A finger that starts on the D-pad stays a D-pad finger (direction
// comes from its position relative to the center, diagonals included). A finger on another
// button may slide to the next one, e.g. from ✕ to ○, without lifting.
const pad = $('#pad');
const dpad = $('#dpad');
const pointers = new Map(); // pointerId -> { kind, x, y }
let held = new Set();
// A tap shorter than a few frames can be missed by the emulator,
// so releasing a button is delayed until at least MIN_HOLD_MS has passed.
const MIN_HOLD_MS = 80;
const pressedAt = new Map(); // button -> timestamp
const releaseTimers = new Map(); // button -> timeout id

function emuDown(b) {
  clearTimeout(releaseTimers.get(b));
  if (releaseTimers.delete(b)) return; // still held from the previous tap
  pressedAt.set(b, performance.now());
  state.emu?.pressDown(b);
}

function emuUp(b) {
  const wait = MIN_HOLD_MS - (performance.now() - (pressedAt.get(b) ?? 0));
  const release = () => {
    releaseTimers.delete(b);
    state.emu?.pressUp(b);
  };
  if (wait > 0) releaseTimers.set(b, setTimeout(release, wait));
  else release();
}

function dpadDirections(x, y) {
  const r = dpad.getBoundingClientRect();
  const dx = (x - (r.left + r.width / 2)) / (r.width / 2);
  const dy = (y - (r.top + r.height / 2)) / (r.height / 2);
  if (Math.hypot(dx, dy) < 0.22) return [];
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI; // 0 = right, 90 = down
  const dirs = [];
  if (angle > -67.5 && angle < 67.5) dirs.push('right');
  if (angle > 112.5 || angle < -112.5) dirs.push('left');
  if (angle > 22.5 && angle < 157.5) dirs.push('down');
  if (angle < -22.5 && angle > -157.5) dirs.push('up');
  return dirs;
}

function buttonsFor(p) {
  if (p.kind === 'dpad') return dpadDirections(p.x, p.y);
  const btn = document.elementFromPoint(p.x, p.y)?.closest('[data-btn]');
  return btn && pad.contains(btn) ? [btn.dataset.btn] : [];
}

function syncButtons() {
  const next = new Set();
  for (const p of pointers.values()) for (const b of buttonsFor(p)) next.add(b);

  let pressedNew = false;
  for (const b of next) {
    if (!held.has(b)) {
      emuDown(b);
      pressedNew = true;
    }
  }
  for (const b of held) if (!next.has(b)) emuUp(b);
  held = next;

  for (const el of pad.querySelectorAll('[data-btn]')) el.classList.toggle('on', held.has(el.dataset.btn));
  for (const dir of ['up', 'down', 'left', 'right']) dpad.querySelector(`.${dir}`).classList.toggle('on', held.has(dir));
  if (pressedNew) navigator.vibrate?.(8);
}

function releaseAll() {
  pointers.clear();
  syncButtons();
}

pad.addEventListener('pointerdown', (e) => {
  const kind = e.target.closest('[data-dpad]') ? 'dpad' : e.target.closest('[data-btn]') ? 'btn' : null;
  if (!kind) return;
  e.preventDefault();
  try {
    e.target.setPointerCapture(e.pointerId);
  } catch {
    // capture is optional
  }
  pointers.set(e.pointerId, { kind, x: e.clientX, y: e.clientY });
  syncButtons();
});

pad.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  p.x = e.clientX;
  p.y = e.clientY;
  syncButtons();
});

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  pad.addEventListener(type, (e) => {
    if (pointers.delete(e.pointerId)) syncButtons();
  });
}

// Prevent double-tap zoom, the long-press menu and scrolling while playing.
pad.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
$('#player').addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('blur', releaseAll);

// ---------- Util ----------
function isTouch() {
  return matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
}
function localStorageGet(key) {
  try {
    return localStorage.getItem(`play-1:${key}`);
  } catch {
    return null;
  }
}
function localStorageSet(key, value) {
  try {
    localStorage.setItem(`play-1:${key}`, value);
  } catch {
    // ignore
  }
}

// ---------- Init ----------
(async () => {
  state.token = (await store.get('ghToken')) || '';
  const savedProxy = await store.get('dlProxy'); // undefined = never changed -> default
  state.proxy = savedProxy === undefined ? DEFAULT_PROXY : savedProxy;
  state.bootLogo = (await store.get('bootLogo')) !== false; // on by default
  $('#bootLogo').checked = state.bootLogo;
  state.lowEnd = (await store.get('lowEnd')) !== false; // on by default
  $('#lowEnd').checked = state.lowEnd;
  state.psxSpeed = (await store.get('psxSpeed')) || 'default';
  $('#psxSpeed').value = state.psxSpeed;
  state.keyLayout = (await store.get('keyLayout')) === 'wasd' ? 'wasd' : 'arrows';
  renderKeyHelp();

  let list = (await store.get('biosList')) ?? [];
  if (!list.length) {
    // Migrate the single BIOS saved by the previous version.
    const old = await store.get('bios');
    if (old?.blob) {
      list = [{ name: old.name, original: old.original, size: old.blob.size, blob: old.blob }];
      await store.set('biosList', list).catch(() => {});
      await store.del('bios').catch(() => {});
    }
  }
  // BIOS files saved before region detection existed: read their region now.
  if (list.some((b) => b.region === undefined)) {
    for (const b of list) {
      if (b.region !== undefined) continue;
      const info = region.biosInfo(await b.blob.arrayBuffer(), b.original || b.name);
      b.region = info.region;
      b.version = info.version;
    }
    await store.set('biosList', list).catch(() => {});
  }
  state.biosList = list;

  renderBios();
  renderToken();
  renderProxy();
  renderGame();
  // Starts on DEFAULT_GAME_REPO; a repo searched since then is remembered (key 'lastRepo2', so a repo
  // remembered by older versions doesn't hide the new default).
  $('#ghRepo').value = (await store.get('lastRepo2')) || DEFAULT_GAME_REPO;

  // First-run screen only when nothing was ever set up (no BIOS, no games, never continued).
  const setupDone = await store.get('setupDone');
  const hasGames = (await loadLibrary()).length > 0;
  if (!setupDone && !list.length && !hasGames) {
    showScreen('firstRun');
  } else {
    if (!setupDone) store.set('setupDone', true).catch(() => {});
    showScreen('setup');
  }
  setTab('games');
  setGhMode('games');
  renderLibrary();
})();
