import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';

// Spreadsheets the reply agent can read: <file>.xlsx -> <file>.xlsx.rows.jsonl next to it (Read cannot parse .xlsx).
// Per sheet: {sheet, hidden, headerRow, columns, rows}, then one line per non-empty row: {sheet, row, fill, fillRaw?, fills?, cells}.
// The fill colors are kept because contacts mark the rows to process with them.

// The workbook is untrusted (a zip bomb, or just a huge one): it is parsed in a child process with a heap cap and a timeout,
// after a check of the sizes its zip declares. Real 5-sheet, 4.5k-row report: 3.3 MB unzipped, ~185 MB RSS, 0.5 s, 2.5 MB sidecar.
// Real 110k-row roster: 49.8 MB unzipped (just under the cap), ~1.5 GB RSS, 6 s; 512 MB of heap ran out of memory.
// ponytail: guessed caps; raise them if legit workbooks get skipped.
const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024;
const CHILD_HEAP_MB = 2048;
const CHILD_TIMEOUT_MS = 60 * 1000;
const MAX_SIDECAR_BYTES = 20 * 1024 * 1024;
const SELF = fileURLToPath(import.meta.url);
// ponytail: one conversion at a time, process-wide, so concurrent documents never stack their heap caps; a queue per
// size class if a big workbook ever delays small ones too much.
let converting = Promise.resolve();

// Total uncompressed size the zip's central directory declares (Infinity: not a readable zip, or zip64). The child's heap
// cap and timeout still cover a zip that lies about it.
export function unzippedSize(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > buf.length) return Infinity;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) return Infinity;
    const size = buf.readUInt32LE(at + 24);
    if (size === 0xffffffff) return Infinity;
    total += size;
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return total;
}

// Excel theme color index -> clrScheme element (0/1 and 2/3 are swapped against the XML order).
const THEME_SLOTS = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];

// The workbook theme's colors as RRGGBB by theme index, or null when ExcelJS did not expose one.
function themeColors(wb) {
  const xml = wb._themes?.theme1; // ExcelJS internal: the raw theme1.xml
  if (typeof xml !== 'string') return null;
  return THEME_SLOTS.map((slot) => new RegExp(`<a:${slot}>\\s*<a:(?:srgbClr val|sysClr[^>]*lastClr)="([0-9A-Fa-f]{6})"`).exec(xml)?.[1] ?? null);
}

function hsl(hex) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const h = d === 0 ? 0 : max === r ? (60 * ((g - b) / d) + 360) % 360 : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return { h, s, l };
}

// ponytail: fixed hue thresholds; tune here if contacts' palettes land in the wrong bucket.
function nameOf({ h, s, l }) {
  if (l > 0.97) return null; // white = no color
  if (s < 0.15 || l < 0.1) return 'gray';
  if (h < 15 || h >= 330) return 'red';
  if (h < 40) return 'orange';
  if (h < 70) return 'yellow';
  if (h < 170) return 'green';
  if (h < 250) return 'blue';
  return 'other';
}

// A fill's fgColor -> { fill: green|red|yellow|blue|orange|gray|other, fillRaw }, or null (no color, white).
// theme: themeColors(wb). Theme colors get Excel's tint on the lightness.
export function colorOf(color, theme = null) {
  if (!color) return null;
  if (color.argb) {
    const fill = nameOf(hsl(color.argb.slice(-6)));
    return fill && { fill, fillRaw: color.argb };
  }
  if (color.theme !== undefined) {
    const fillRaw = `theme:${color.theme}${color.tint ? `+${color.tint}` : ''}`;
    const base = theme?.[color.theme];
    if (!base) return { fill: 'other', fillRaw };
    const c = hsl(base);
    const t = color.tint ?? 0;
    const fill = nameOf({ ...c, l: t < 0 ? c.l * (1 + t) : c.l * (1 - t) + t });
    return fill && { fill, fillRaw };
  }
  if (color.indexed !== undefined) return { fill: 'other', fillRaw: `indexed:${color.indexed}` };
  return null;
}

// Cell value -> text: dates ISO, formulas their cached result, rich text plain, links their text.
function flat(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v !== 'object') return String(v);
  if (v.richText) return v.richText.map((p) => p.text).join('');
  if ('result' in v || 'formula' in v || 'sharedFormula' in v) return flat(v.result);
  if ('text' in v) return flat(v.text);
  if (v.error) return v.error;
  return JSON.stringify(v);
}

const fillOf = (cell, theme) => (cell.fill?.type === 'pattern' && cell.fill.pattern !== 'none' ? colorOf(cell.fill.fgColor, theme) : null);

// All sheets (hidden ones too) as sidecar line objects. The header is the first non-empty row; empty or repeated
// header cells are named by their column letter (letter_2, _3... if that is taken too).
export async function xlsxRows(path) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const theme = themeColors(wb);
  const out = [];
  for (const ws of wb.worksheets) {
    let headerRow = null;
    const columns = [];
    const rows = [];
    ws.eachRow((row, n) => {
      if (headerRow === null) {
        const seen = new Set();
        for (let c = 1; c <= ws.columnCount; c++) {
          let h = flat(row.getCell(c).value).trim();
          if (!h || seen.has(h)) h = ws.getColumn(c).letter;
          for (let i = 2, base = h; seen.has(h); i++) h = `${base}_${i}`; // the letter itself may be a header already
          seen.add(h);
          columns.push(h);
        }
        headerRow = n;
        return;
      }
      const cells = {};
      const fills = {};
      const raws = new Map(); // fillRaw -> { fill, count }
      row.eachCell({ includeEmpty: true }, (cell, c) => {
        const key = columns[c - 1] ?? ws.getColumn(c).letter;
        const text = flat(cell.value);
        if (text !== '') cells[key] = text;
        const f = fillOf(cell, theme);
        if (!f) return;
        fills[key] = f.fill;
        raws.set(f.fillRaw, { fill: f.fill, count: (raws.get(f.fillRaw)?.count ?? 0) + 1 });
      });
      if (!Object.keys(cells).length) return;
      const [top] = [...raws].sort((a, b) => b[1].count - a[1].count);
      rows.push({
        sheet: ws.name, row: n, fill: top?.[1].fill ?? null, ...(top && { fillRaw: top[0] }),
        ...(raws.size > 1 && { fills }), cells,
      });
    });
    out.push({ sheet: ws.name, hidden: ws.state !== 'visible', headerRow, columns, rows: rows.length }, ...rows);
  }
  return out;
}

// Child side: writes <path>.rows.jsonl (0600, through a .tmp + rename). Lines past maxBytes are dropped and a last
// {truncated, rowsWritten, rowsTotal} line says so.
async function writeSidecar(path, maxBytes) {
  const lines = await xlsxRows(path);
  const out = [];
  let size = 0;
  for (const l of lines) {
    const text = JSON.stringify(l);
    size += Buffer.byteLength(text) + 1;
    if (size > maxBytes) {
      const count = (ls) => ls.filter((x) => x.row).length;
      out.push(JSON.stringify({ truncated: true, rowsWritten: count(lines.slice(0, out.length)), rowsTotal: count(lines) }));
      break;
    }
    out.push(text);
  }
  const tmp = `${path}.rows.jsonl.tmp`;
  await writeFile(tmp, `${out.join('\n')}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, `${path}.rows.jsonl`);
}

// <path>.rows.jsonl for an .xlsx without one: returns its path, null for other files or a workbook over the unzipped cap
// (logged). Converted in a child process (heap cap, killed on timeout); a failure rejects and leaves no sidecar or temp file.
export async function ensureSidecar(path, {
  maxUnzippedBytes = MAX_UNZIPPED_BYTES, timeoutMs = CHILD_TIMEOUT_MS, maxSidecarBytes = MAX_SIDECAR_BYTES, heapMb = CHILD_HEAP_MB,
  exec = promisify(execFile), log = console.error,
} = {}) {
  if (!/\.xlsx$/i.test(path)) return null;
  const side = `${path}.rows.jsonl`;
  if (existsSync(side)) return side;
  const unzipped = unzippedSize(await readFile(path));
  if (unzipped > maxUnzippedBytes) {
    log(`doc-text: skipped ${path}: ${unzipped} bytes uncompressed (cap ${maxUnzippedBytes})`);
    return null;
  }
  const run = converting.then(() => exec(process.execPath, [`--max-old-space-size=${heapMb}`, SELF, '--one', path, String(maxSidecarBytes)], {
    timeout: timeoutMs, killSignal: 'SIGKILL',
  }));
  converting = run.catch(() => {});
  try {
    await run;
  } catch (e) {
    await rm(`${side}.tmp`, { force: true });
    const stderr = String(e.stderr || e.message);
    if (e.killed) throw new Error(`conversion killed after ${timeoutMs} ms`);
    if (/heap out of memory/.test(stderr)) throw new Error(`conversion ran out of memory (heap cap ${heapMb} MB)`);
    throw new Error(`conversion failed: ${stderr.trim().split('\n').at(-1)}`);
  }
  return side;
}

// Backfill: `npm run doc-text [dir]` writes the missing sidecars under dir (default state/media) and records which chat
// each older file belongs to from <dir>/../history (media-store.js indexHistory); ambiguous names are printed and skipped.
// Then links existing topic facts to those documents in <dir>/../topics.db (topics.js backfillDocs), same rule: never guessed.
if (import.meta.main && process.argv[2] === '--one') {
  await writeSidecar(process.argv[3], Number(process.argv[4]));
} else if (import.meta.main) {
  const dir = resolve(process.argv[2] ?? new URL('../state/media', import.meta.url).pathname);
  const { indexHistory } = await import('./media-store.js');
  if (existsSync(dir)) console.log(`doc-text: ${indexHistory({ dir, historyDir: join(dir, '..', 'history') })} files newly linked to their chat`);
  const db = join(dir, '..', 'topics.db');
  if (existsSync(dir) && existsSync(db)) {
    const [{ indexedDocs }, { createTopics }] = await Promise.all([import('./media-store.js'), import('./topics.js')]);
    const topics = createTopics({ profile: { tag: '' }, file: db }); // backfillDocs needs no owner
    const r = topics.backfillDocs(indexedDocs(dir));
    topics.close();
    console.log(`doc-text: ${r.facts} facts newly linked to ${r.docs} documents, ${r.ambiguous} ambiguous skipped`);
  }
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.xlsx$/i.test(f)) : [];
  let failed = 0;
  for (const f of files) {
    try {
      await ensureSidecar(join(dir, f));
    } catch (e) {
      failed++;
      console.error(`doc-text: ${f}: ${e.message}`);
    }
  }
  console.log(`doc-text: ${files.length - failed}/${files.length} .xlsx with a sidecar in ${dir}`);
}
