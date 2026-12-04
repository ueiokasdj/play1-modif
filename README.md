# Play-1

A PlayStation 1 emulator that runs in your browser (desktop and mobile).
Powered by [Nostalgist.js](https://nostalgist.js.org) with the libretro **PCSX ReARMed** core (WebAssembly), loaded from the jsDelivr CDN. No build step, just static files.

## What's new in this version

- **First-run setup.** The first time you open the app it asks you to add BIOS files (several at once). They are stored in the browser (IndexedDB), reused every time, and managed later in the **BIOS** tab.
- **GitHub tab.** Paste a repository (`owner/repo` or its URL). Play-1 reads every release of that repo and lists the PS1 games it finds: `.chd`, `.pbp`, `.iso`, `.img`, a `.cue` with its `.bin` files, a lone `.bin`, or a `.zip` (unpacked in the browser). **Install** downloads a game (through your download proxy, see below) with a progress bar and keeps it in the browser cache; if downloads are blocked you can add the file by hand.
- **BIOS from GitHub releases.** In the **GitHub** tab, switch from *Games* to *BIOS files* and search a repo the same way. Play-1 lists exact-512 KB `.bin`/`.rom` files (and ZIPs named like BIOS packs; only 512 KB files are taken out of them) and **Install** adds them to your BIOS list, using the same download proxy and manual fallback as games. The first-run screen and the BIOS tab have shortcuts to it.
- **Saved games.** Tap an installed (or previously played) game to open its page, then press **Play** to load the files and start it. **Delete from cache** frees the space; save states and memory cards are kept.
- Optional PlayStation boot animation (needs a real BIOS) and a download proxy setting, both in the BIOS tab.
- Everything is in English.
- **Big games on low-memory devices.** The game is not loaded into memory: the emulator reads it straight from the stored file, 1 MB at a time, when it needs it (only the last 24 MB are kept). A 700 MB game now adds about 260 MB of browser memory, against 1 GB with the previous fix and more than 3 GB originally ("Array buffer allocation failed" on Chromebooks). Browsers that can't do this fall back to loading the game in 8 MB pieces. If memory still runs out, a clear message suggests closing tabs or using a smaller `.chd` / `.pbp` copy.
- **WASD option** for the D-pad (see *Keyboard*).

## Using it

1. Open the page (see *Running* below).
2. First run: add your BIOS files (512 KB dumps from your own console, e.g. `scph5501.bin`, `scph1001.bin`, `scph7001.bin`) or press **Skip for now** to use the built-in HLE BIOS.
3. **Games** tab: choose a game file from your device, or use the **GitHub** tab to install one from a repo's releases.
4. Tap the game, press **Play**. The ☰ menu has save/load state, pause, reset, fullscreen, show/hide touch controls, and exit.

### GitHub notes

- Only use repos that legally host the files you download.
- GitHub allows about 60 API calls per hour without login. An optional token (BIOS tab) raises that to 5,000 and allows private repos you can access. It is stored only in your browser and sent only to GitHub.
- **Release files can't be downloaded by a web page directly.** GitHub's file host sends no CORS headers, so the browser blocks the download. Two ways around it:
  1. **Download proxy (in-app installs).** Deploy the small worker below and put its address in the BIOS tab, e.g. `https://your-worker.workers.dev/?url={url}`. Installs then work with a progress bar. The app ships with a default address (`DEFAULT_PROXY` at the top of `app.js`); change it there for your own copy. In the BIOS tab you can replace it, reset to the default, or turn it off.
  2. **By hand (no server).** If an install fails, the row shows the download link(s) and an **Add downloaded file(s)** button. Download the file in your browser, then pick it there; it is cached like any other install. ZIPs are unpacked.
- `.7z`, `.rar` and `.tar.*` archives can't be opened in the browser; use CHD or ZIP. ZIP64 and password-protected ZIPs are not supported.
- Big games (e.g. 700 MB) need that much free browser storage. On mobile prefer `.chd` / `.pbp`.

#### Download proxy (Cloudflare Worker)

Create a free Cloudflare Worker, paste this in, and deploy. It only forwards requests to GitHub hosts and adds the CORS headers the browser needs. You control it, so nobody else sees what you download.

```js
export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Accept',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const target = new URL(request.url).searchParams.get('url');
    let u;
    try { u = new URL(target); } catch { return new Response('Bad url', { status: 400, headers: cors }); }
    const allowed = u.protocol === 'https:' &&
      (u.hostname === 'github.com' || u.hostname === 'api.github.com' || u.hostname.endsWith('.githubusercontent.com'));
    if (!allowed) return new Response('Only GitHub URLs are allowed', { status: 403, headers: cors });

    const headers = new Headers();
    for (const h of ['Authorization', 'Accept']) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
    const upstream = await fetch(u, { headers, redirect: 'follow' });

    const out = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(cors)) out.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
```

If you leave out `{url}`, Play-1 appends `?url=<encoded address>` to the proxy address.

## Low-end devices

Settings, Performance:

- **Low-end mode** (on by default): cheaper audio resampling, no reverb or sound interpolation,
  no dithering, no bilinear smoothing, no save-state thumbnails, and frames are skipped only when
  the device falls behind. In our test CPU use went from about 66% to about 61%.
- **PS1 CPU speed**: Default / 45 / 35 (pcsx_rearmed_psxclock). Lower values cut CPU a little
  more (about 58-60% at 45) but some games run slower.
- Tried and dropped: capping the drawing size at 480p. RetroArch resizes its canvas to the
  on-screen size by itself, so the cap had no effect.

## Keyboard

Two layouts, switch in the **BIOS tab → Keyboard & gamepad controls** ("Use WASD…"). The change applies to the next game you start.

| PS1 | Arrow layout (default) | WASD layout |
| --- | --- | --- |
| D-pad | Arrow keys | `W` `A` `S` `D` |
| ✕ / ○ / □ / △ | `Z` / `X` / `A` / `S` | `K` / `L` / `J` / `I` |
| L1 / R1 | `Q` / `W` | `Q` / `E` |
| L2 / R2 | `E` / `R` | `U` / `O` |
| Start / Select | `Enter` / `Right Shift` | `Enter` / `Right Shift` |

USB/Bluetooth gamepads work through the Gamepad API.

## Running

The files must be served over HTTP (not `file://`) because of ES modules:

```bash
python -m http.server 8775
```

Then open `http://localhost:8775`, or host the folder on GitHub Pages. `play-1.html` is the same app as one self-contained file.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | First-run screen, tabs (Games / GitHub / BIOS), game sheet, player and touch controls |
| `style.css` | Styling |
| `app.js` | Emulator, BIOS manager, GitHub release search + installer, ZIP reader, touch controls |
| `store.js` | IndexedDB helper |

## Legal

This project includes **no BIOS or games**. The PS1 BIOS is Sony's copyright. Use only BIOS files and games you dumped from your own console and discs, or that are legally distributed.
