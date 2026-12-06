import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { colorOf, ensureSidecar, unzippedSize, xlsxRows } from './doc-text.js';

const solid = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
// ExcelJS's default theme (Office 2007): index 6 = accent3 = 9BBB59 (green).
const OFFICE = ['FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646'];

test('colorOf names each hue and keeps the raw value', () => {
  const cases = {
    FF92D050: 'green', FFE2EFDA: 'green', FFFF0000: 'red', FFF9CFCF: 'red', FFFFFF00: 'yellow', FFFFF2CC: 'yellow',
    FF0070C0: 'blue', FFFFA500: 'orange', FFED7D31: 'orange', FFD9D9D9: 'gray', FF7030A0: 'other',
  };
  for (const [argb, fill] of Object.entries(cases)) assert.deepEqual(colorOf({ argb }), { fill, fillRaw: argb }, argb);
  assert.equal(colorOf({ argb: 'FFFFFFFF' }), null, 'white is no color');
  assert.equal(colorOf(undefined), null);
});

test('colorOf resolves theme colors with the workbook theme, else reports theme:<n>[+tint] as other', () => {
  assert.deepEqual(colorOf({ theme: 6, tint: 0.6 }, OFFICE), { fill: 'green', fillRaw: 'theme:6+0.6' });
  assert.deepEqual(colorOf({ theme: 5 }, OFFICE), { fill: 'red', fillRaw: 'theme:5' });
  assert.deepEqual(colorOf({ theme: 6, tint: 0.6 }, null), { fill: 'other', fillRaw: 'theme:6+0.6' });
  assert.deepEqual(colorOf({ indexed: 13 }), { fill: 'other', fillRaw: 'indexed:13' });
});

async function fixture() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.addRow(['Name', 'Born', 'Total', 'Note']);
  const long = 'x'.repeat(5000);
  const rows = [
    ['Ana', new Date(Date.UTC(1990, 4, 17)), { formula: '1+1', result: 2 }, { richText: [{ text: 'rich ' }, { text: 'text', font: { bold: true } }] }],
    ['Beto', null, 3, 'red row'],
    ['Caro', null, 4, long],
    ['Dani', null, 5, 'theme row'],
    ['Eli', null, 6, 'mixed'],
  ];
  rows.forEach((r) => ws.addRow(r));
  ws.addRow([]); // empty row 7: skipped, numbering kept
  ws.addRow(['Fer', null, 7, 'no fill']);
  const paint = (n, fill, cols = [1, 2, 3, 4]) => cols.forEach((c) => { ws.getRow(n).getCell(c).fill = fill; });
  paint(2, solid('FF92D050'));
  paint(3, solid('FFFF0000'));
  paint(4, solid('FFFFFF00'));
  paint(5, { type: 'pattern', pattern: 'solid', fgColor: { theme: 6, tint: 0.6 } });
  paint(6, solid('FF92D050'), [1, 2, 3]);
  paint(6, solid('FFFF0000'), [4]);
  const hidden = wb.addWorksheet('Old', { state: 'hidden' });
  hidden.addRow(['A', 'B']);
  hidden.addRow(['1', '2']);
  const dir = mkdtempSync(join(tmpdir(), 'doc-text-'));
  const path = join(dir, 'MSG1-report.xlsx');
  await wb.xlsx.writeFile(path);
  return { dir, path, long };
}

test('xlsxRows: per sheet a header line, then one line per non-empty row with its fill and flattened cells', async () => {
  const { path, long } = await fixture();
  const lines = await xlsxRows(path);
  assert.deepEqual(lines[0], { sheet: 'Data', hidden: false, headerRow: 1, columns: ['Name', 'Born', 'Total', 'Note'], rows: 6 });
  const data = lines.filter((l) => l.sheet === 'Data' && l.row);
  assert.deepEqual(data.map((l) => l.row), [2, 3, 4, 5, 6, 8]);
  assert.deepEqual(data[0], {
    sheet: 'Data', row: 2, fill: 'green', fillRaw: 'FF92D050',
    cells: { Name: 'Ana', Born: '1990-05-17T00:00:00.000Z', Total: '2', Note: 'rich text' },
  });
  assert.equal(data[1].fill, 'red');
  assert.equal(data[2].fill, 'yellow');
  assert.equal(data[2].cells.Note, long, 'long cells are not truncated');
  assert.deepEqual([data[3].fill, data[3].fillRaw], ['green', 'theme:6+0.6']);
  assert.equal(data[3].fills, undefined, 'fills only when the colored cells disagree');
  assert.deepEqual([data[4].fill, data[4].fills], ['green', { Name: 'green', Born: 'green', Total: 'green', Note: 'red' }]);
  assert.deepEqual([data[5].fill, data[5].fillRaw], [null, undefined]);
  assert.deepEqual(lines.filter((l) => l.sheet === 'Old'), [
    { sheet: 'Old', hidden: true, headerRow: 1, columns: ['A', 'B'], rows: 1 },
    { sheet: 'Old', row: 2, fill: null, cells: { A: '1', B: '2' } },
  ]);
});

test('ensureSidecar writes <file>.rows.jsonl (0600) once, only for .xlsx', async () => {
  const { dir, path } = await fixture();
  const side = await ensureSidecar(path);
  assert.equal(side, `${path}.rows.jsonl`);
  assert.equal(statSync(side).mode & 0o777, 0o600);
  const lines = readFileSync(side, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, await xlsxRows(path));
  writeFileSync(side, 'kept');
  assert.equal(await ensureSidecar(path), side);
  assert.equal(readFileSync(side, 'utf8'), 'kept', 'an existing sidecar is never rewritten');
  const csv = join(dir, 'MSG2-list.csv');
  writeFileSync(csv, 'a,b\n1,2\n');
  assert.equal(await ensureSidecar(csv), null);
  assert.ok(!existsSync(`${csv}.rows.jsonl`));
});

test('unzippedSize sums the zip central directory; ensureSidecar skips a workbook over the cap, with a logged reason', async () => {
  const { path } = await fixture();
  const size = unzippedSize(readFileSync(path));
  assert.ok(size > 1000, String(size));
  assert.equal(unzippedSize(Buffer.from('not a zip')), Infinity);
  const logs = [];
  assert.equal(await ensureSidecar(path, { maxUnzippedBytes: size - 1, log: (m) => logs.push(m) }), null);
  assert.ok(!existsSync(`${path}.rows.jsonl`));
  assert.match(logs.join('\n'), /uncompressed/);
});

test('ensureSidecar converts in a child process: a timeout kills it and leaves no sidecar and no temp file', async () => {
  const { path } = await fixture();
  writeFileSync(`${path}.rows.jsonl.tmp`, 'partial'); // as a killed child would leave it
  await assert.rejects(ensureSidecar(path, { timeoutMs: 1 }));
  assert.ok(!existsSync(`${path}.rows.jsonl`));
  assert.ok(!existsSync(`${path}.rows.jsonl.tmp`));
});

test('ensureSidecar names an out-of-memory child instead of quoting the last line of its native stack', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'doc-text-')), 'big.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  for (let i = 0; i < 20000; i++) ws.addRow([`name ${i}`, i, `row ${i} `.repeat(4)]);
  await wb.xlsx.writeFile(path);
  await assert.rejects(ensureSidecar(path, { heapMb: 16 }), /out of memory \(heap cap 16 MB\)/);
  assert.ok(!existsSync(`${path}.rows.jsonl`));
});

test('ensureSidecar runs one conversion at a time, so concurrent documents never stack their heap caps', async () => {
  let active = 0;
  let peak = 0;
  const exec = async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
  };
  const paths = await Promise.all([fixture(), fixture(), fixture()]);
  await Promise.all(paths.map(({ path }) => ensureSidecar(path, { exec })));
  assert.equal(peak, 1);
});

test('ensureSidecar caps the sidecar size: rows past the cap are dropped and a last line says so, with the counts', async () => {
  const { path } = await fixture();
  const side = await ensureSidecar(path, { maxSidecarBytes: 400 });
  const lines = readFileSync(side, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(Buffer.byteLength(lines.slice(0, -1).map((l) => JSON.stringify(l)).join('\n')) <= 400);
  const total = (await xlsxRows(path)).filter((l) => l.row).length;
  assert.deepEqual(lines.at(-1), { truncated: true, rowsWritten: lines.filter((l) => l.row).length, rowsTotal: total });
  assert.ok(lines.filter((l) => l.row).length < total);
});

test('backfill CLI (`npm run doc-text <dir>`) exits 0 and writes the missing sidecars', async () => {
  const { path } = await fixture();
  const root = mkdtempSync(join(tmpdir(), 'doc-text-cli-'));
  const day = join(root, 'media', '2026-01-01');
  mkdirSync(day, { recursive: true });
  mkdirSync(join(root, 'history'));
  copyFileSync(path, join(day, 'MSG9-book.xlsx'));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./doc-text.js', import.meta.url)), join(root, 'media')], { timeout: 30_000, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(day, 'MSG9-book.xlsx.rows.jsonl')));
});

test('backfill CLI links existing topic facts to their chat\'s indexed documents in <dir>/../topics.db', async () => {
  const { createTopics } = await import('./topics.js');
  const root = mkdtempSync(join(tmpdir(), 'doc-text-cli-'));
  const at = Date.UTC(2026, 0, 1, 18);
  const day = join(root, 'media', new Date(at).toLocaleDateString('sv-SE'));
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'M1-a.csv'), 'x');
  writeFileSync(join(day, 'index.jsonl'), `${JSON.stringify({ file: 'M1-a.csv', chat: 'c@s.whatsapp.net', at })}\n`);
  const topics = createTopics({ profile: { tag: 'OWNER' }, file: join(root, 'topics.db') });
  topics.apply([{ op: 'new_topic', ref: 'n', title: 'Uno', msg: 0 }, { op: 'add_fact', topic: 'n', text: 'mandó un archivo', msg: 0 }],
    { chat: { jid: 'c@s.whatsapp.net', name: 'C', kind: 'private' }, entries: [{ person: 'c', text: 'x', at }] });
  topics.close();
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('./doc-text.js', import.meta.url)), join(root, 'media')], { timeout: 30_000, encoding: 'utf8' });
  const r = cli();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 facts newly linked to 1 documents, 0 ambiguous skipped/);
  assert.match(cli().stdout, /0 facts newly linked/, 'idempotent');
});

test('xlsxRows: a header repeating a column letter, or blank, still gets a unique key (no cell overwritten)', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.addRow(['B', 'B', null, 'C']);
  ws.addRow(['uno', 'dos', 'tres', 'cuatro']);
  const path = join(mkdtempSync(join(tmpdir(), 'doc-text-')), 'dup.xlsx');
  await wb.xlsx.writeFile(path);
  const [head, row] = await xlsxRows(path);
  assert.equal(new Set(head.columns).size, 4, head.columns.join(','));
  assert.deepEqual(Object.values(row.cells).sort(), ['cuatro', 'dos', 'tres', 'uno']);
});
