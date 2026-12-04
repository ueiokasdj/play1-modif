// Region helpers: work out which region a PS1 game and a PS1 BIOS belong to,
// so Play-1 can start a game with a matching BIOS and avoid region mismatches.
//
// Regions: 'NTSC-U' (USA / Canada), 'PAL' (Europe / Australia), 'NTSC-J' (Japan / Asia),
// plus 'ANY' for region-free BIOS files. null = unknown.

export const REGION_LABEL = {
  'NTSC-U': 'USA / Canada (NTSC-U)',
  PAL: 'Europe / Australia (PAL)',
  'NTSC-J': 'Japan / Asia (NTSC-J)',
  ANY: 'Any region',
};

const lower = (s) => s.toLowerCase();
const extOf = (name) => (name.includes('.') ? lower(name.split('.').pop()) : '');

// ---------- Game serial -> region ----------
const SERIAL_PREFIX = {
  'NTSC-U': ['SLUS', 'SCUS', 'SLUD', 'SCUD', 'PUPX'],
  PAL: ['SLES', 'SCES', 'SLED', 'SCED', 'PEPX'],
  'NTSC-J': ['SLPS', 'SCPS', 'SLPM', 'SCPM', 'SIPS', 'SLPH', 'SCAJ', 'SLAJ', 'SLKA', 'SCKA', 'PAPX', 'PCPX', 'ESPM'],
};

// 'SLUS_006.91;1' / 'SLUS-00691' / 'SLUS00691' -> 'SLUS-00691'
export function normalizeSerial(text) {
  const m = /([A-Z]{4})[-_ ]?(\d{3})[._]?(\d{2})/i.exec(text ?? '');
  return m ? `${m[1].toUpperCase()}-${m[2]}${m[3]}` : null;
}

export function serialRegion(serial) {
  const prefix = (serial ?? '').slice(0, 4).toUpperCase();
  if (prefix.length < 4) return null;
  for (const [region, list] of Object.entries(SERIAL_PREFIX)) if (list.includes(prefix)) return region;
  // Unlisted prefixes: the third letter of S?xx codes names the region (U / E / P,A,K,J).
  if (prefix[0] === 'S') {
    if (prefix[2] === 'U') return 'NTSC-U';
    if (prefix[2] === 'E') return 'PAL';
    if ('PAKJ'.includes(prefix[2])) return 'NTSC-J';
  }
  return null;
}

// ---------- File-name hints: "(Europe)", "[SLES-01234]" ----------
const NAME_TAGS = [
  ['NTSC-U', /\((?:[^)]*\b)?(?:USA|US|NTSC-U|North America|Canada)\b[^)]*\)/i],
  ['PAL', /\((?:[^)]*\b)?(?:Europe|EUR?|PAL|Australia|Germany|France|Spain|Italy|Netherlands|Sweden|Norway|Denmark|Finland|UK|United Kingdom|Russia|Scandinavia)\b[^)]*\)/i],
  ['NTSC-J', /\((?:[^)]*\b)?(?:Japan|JP|JPN|NTSC-J|Asia|Korea|Taiwan|China|Hong Kong)\b[^)]*\)/i],
];

export function regionFromName(name) {
  const serial = normalizeSerial(/\[([^\]]+)\]/.exec(name)?.[1] ?? '');
  const bySerial = serialRegion(serial);
  if (bySerial) return bySerial;
  const found = NAME_TAGS.filter(([, re]) => re.test(name)).map(([r]) => r);
  return found.length === 1 ? found[0] : null; // "(USA, Europe)" is ambiguous -> unknown
}

// ---------- Reading a disc image ----------
const SYNC = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];

async function bytes(blob, start, length) {
  return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
}
const ascii = (arr, from, to) => String.fromCharCode(...arr.subarray(from, to));
const u32 = (arr, i) => (arr[i] | (arr[i + 1] << 8) | (arr[i + 2] << 16) | (arr[i + 3] << 24)) >>> 0;

// Returns a function that reads the 2048 data bytes of a sector, for .iso (2048-byte sectors)
// and .bin/.img (2352-byte raw sectors), or null if the layout isn't recognised.
async function openDisc(blob) {
  const iso = await bytes(blob, 16 * 2048, 8);
  if (ascii(iso, 1, 6) === 'CD001') return (lba) => bytes(blob, lba * 2048, 2048);

  const head = await bytes(blob, 0, 16);
  if (head.length === 16 && SYNC.every((v, i) => head[i] === v)) {
    const dataOffset = head[15] === 2 ? 24 : 16; // Mode 2 (XA) has an 8-byte sub-header
    const pvd = await bytes(blob, 16 * 2352 + dataOffset, 8);
    if (ascii(pvd, 1, 6) === 'CD001') return (lba) => bytes(blob, lba * 2352 + dataOffset, 2048);
  }
  return null;
}

async function serialFromDisc(read) {
  const pvd = await read(16);
  const rootLba = u32(pvd, 156 + 2);
  const rootLen = u32(pvd, 156 + 10);
  let dir = new Uint8Array(0);
  for (let i = 0; i < Math.min(8, Math.ceil(rootLen / 2048)); i++) {
    const sector = await read(rootLba + i);
    const merged = new Uint8Array(dir.length + sector.length);
    merged.set(dir);
    merged.set(sector, dir.length);
    dir = merged;
  }
  let p = 0;
  while (p < dir.length && p < rootLen) {
    const len = dir[p];
    if (!len) {
      p = (Math.floor(p / 2048) + 1) * 2048; // records never straddle a sector
      continue;
    }
    const name = ascii(dir, p + 33, p + 33 + dir[p + 32]).toUpperCase();
    if (name.startsWith('SYSTEM.CNF')) {
      const file = await read(u32(dir, p + 2));
      const text = ascii(file, 0, Math.min(file.length, u32(dir, p + 10) || 2048));
      const boot = /BOOT\d?\s*=\s*cdrom:?\\?([^;\s\r\n]+)/i.exec(text);
      return boot ? normalizeSerial(boot[1]) : null;
    }
    p += len;
  }
  return null;
}

// The licence area of the disc (system area, sector 4) carries the region lock text.
async function licenseRegion(read) {
  const text = ascii(await read(4), 0, 2048).replace(/[^\x20-\x7e]+/g, ' ');
  const m = /Entertainment\s+(Inc|Amer|Euro)/i.exec(text);
  if (!m) return null;
  return { inc: 'NTSC-J', amer: 'NTSC-U', euro: 'PAL' }[m[1].toLowerCase()];
}

// PSP "EBOOT.PBP" files carry a PARAM.SFO with the disc id (e.g. SLUS00693).
async function serialFromPbp(blob) {
  const head = await bytes(blob, 0, 0x28);
  if (ascii(head, 1, 4) !== 'PBP') return null;
  const start = u32(head, 8);
  const end = u32(head, 12);
  if (!start || end <= start || end - start > 65536) return null;
  const sfo = await bytes(blob, start, end - start);
  if (ascii(sfo, 1, 4) !== 'PSF') return null;
  const keyTable = u32(sfo, 8);
  const dataTable = u32(sfo, 12);
  const count = u32(sfo, 16);
  for (let i = 0; i < count; i++) {
    const e = 20 + i * 16;
    const keyStart = keyTable + (sfo[e] | (sfo[e + 1] << 8));
    let keyEnd = keyStart;
    while (keyEnd < sfo.length && sfo[keyEnd]) keyEnd++;
    if (ascii(sfo, keyStart, keyEnd) === 'DISC_ID') {
      const at = dataTable + u32(sfo, e + 12);
      return normalizeSerial(ascii(sfo, at, at + u32(sfo, e + 4)));
    }
  }
  return null;
}

async function mainBlob(files, main) {
  const find = (n) => files.find((f) => lower(f.name) === lower(n.replace(/^.*[\\/]/, '')));
  const kind = extOf(main.name);
  if (kind === 'cue') {
    const text = await (main.blob ?? main).text();
    const first = /FILE\s+(?:"([^"]+)"|(\S+))/i.exec(text);
    const target = first && find(first[1] ?? first[2]);
    return target ? (target.blob ?? target) : null;
  }
  if (kind === 'm3u') {
    const text = await (main.blob ?? main).text();
    const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    const target = line && find(line);
    return target && target !== main ? mainBlob(files, target) : null;
  }
  return main.blob ?? main;
}

// files: [{ name, blob }] or File[], main file first.
// Returns { region, serial, source } where source is 'disc', 'license', 'pbp' or 'name'.
export async function detectGame(files) {
  const main = files[0];
  if (!main) return { region: null, serial: null, source: null };
  try {
    if (extOf(main.name) === 'pbp') {
      const serial = await serialFromPbp(main.blob ?? main);
      const region = serialRegion(serial);
      if (region) return { region, serial, source: 'pbp' };
    } else {
      const disc = await mainBlob(files, main);
      const read = disc && (await openDisc(disc));
      if (read) {
        const serial = await serialFromDisc(read);
        const region = serialRegion(serial);
        if (region) return { region, serial, source: 'disc' };
        const byLicense = await licenseRegion(read);
        if (byLicense) return { region: byLicense, serial, source: 'license' };
      }
    }
  } catch {
    // unreadable image: fall back to the file name below
  }
  for (const f of files) {
    const region = regionFromName(f.name);
    if (region) return { region, serial: normalizeSerial(/\[([^\]]+)\]/.exec(f.name)?.[1] ?? ''), source: 'name' };
  }
  return { region: null, serial: null, source: null };
}

// ---------- BIOS ----------
// 'scph5501.bin' -> the last digit of the model number gives the region:
// 0 = Japan, 1 = North America, 2 = Europe, 3 = Asia.
export function biosRegionFromName(name) {
  const n = lower(name);
  if (n.includes('psxonpsp')) return 'ANY'; // PSX-on-PSP BIOS is region free
  const m = /scph[-_ ]?(\d{3,5})/.exec(n);
  if (!m) return null;
  return { 0: 'NTSC-J', 1: 'NTSC-U', 2: 'PAL', 3: 'NTSC-J' }[m[1].slice(-1)] ?? null;
}

// Every BIOS dump contains "System ROM Version 4.4 03/24/00 E" (J / A / E = Japan / America / Europe).
export function biosInfo(buffer, fileName) {
  const text = new TextDecoder('latin1').decode(buffer);
  const m = /System ROM Version (\d+\.\d+) (\d\d\/\d\d\/\d\d) ([JAE])/.exec(text);
  const byName = biosRegionFromName(fileName);
  if (byName === 'ANY') return { region: 'ANY', version: m ? m[1] : '' };
  const region = m ? { J: 'NTSC-J', A: 'NTSC-U', E: 'PAL' }[m[3]] : byName;
  return { region, version: m ? m[1] : '' };
}

// Names the PCSX ReARMed core looks for, by region, so a BIOS with an unknown file name is
// stored under a name that matches its region.
export const BIOS_NAMES_BY_REGION = {
  'NTSC-U': ['scph5501', 'scph1001', 'scph7001', 'scph101'],
  PAL: ['scph5502'],
  'NTSC-J': ['scph5500'],
  ANY: ['psxonpsp660'],
};

// A BIOS fits a game when its region is the same, region free, or unknown.
export const biosFits = (bios, gameRegion) => !gameRegion || !bios.region || bios.region === 'ANY' || bios.region === gameRegion;
