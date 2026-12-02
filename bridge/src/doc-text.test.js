import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { colorOf, ensureSidecar, xlsxRows } from './doc-text.js';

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
