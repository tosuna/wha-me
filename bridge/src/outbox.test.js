import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { fileLeaks, pickFiles } from './outbox.js';
import { createSecretGuard } from './secrets.js';

test('pickFiles keeps regular files inside the outbox with an allowed extension and size; drops the rest with a reason', () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-outbox-'));
  const box = join(root, '7');
  mkdirSync(box);
  const outside = join(root, 'outside.csv');
  for (const [f, body] of [['ok.csv', 'a,b\n'], ['Reporte.XLSX', 'x'], ['big.csv', 'x'.repeat(50)], ['run.sh', 'echo'], ['../outside.csv', 'a']]) writeFileSync(join(box, f), body);
  mkdirSync(join(box, 'folder.csv'));
  symlinkSync(outside, join(box, 'link.csv'));
  const r = pickFiles(box, [
    join(box, 'ok.csv'), join(box, 'Reporte.XLSX'), join(box, 'big.csv'), join(box, 'run.sh'), outside, join(box, '..', 'outside.csv'),
    join(box, 'link.csv'), join(box, 'folder.csv'), 'ok.csv', join(box, 'missing.pdf'), join(box, 'ok.csv'),
  ], 20);
  assert.deepEqual(r.files.map((f) => [f.name, f.mimetype]), [
    ['ok.csv', 'text/csv'], ['Reporte.XLSX', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ]);
  assert.deepEqual(r.dropped.map((d) => d.reason), [
    'más de 20 bytes', 'extensión no permitida', 'fuera del outbox', 'fuera del outbox', 'fuera del outbox', 'no es un archivo', 'ruta no absoluta', 'no existe',
  ]);
});

test('fileLeaks: a csv or txt with a secret pattern is caught; a clean one and a pdf (not scanned) pass', async () => {
  const box = mkdtempSync(join(tmpdir(), 'wa-outbox-'));
  const leaks = createSecretGuard({ readFile: () => '' });
  const file = (name, body) => { writeFileSync(join(box, name), body); return { path: join(box, name), name }; };
  assert.equal(await fileLeaks(file('a.csv', 'id,token\n1,ghp_FAKEFAKEFAKE\n'), leaks), true);
  assert.equal(await fileLeaks(file('b.txt', `${'AK'}IA${'ABCDEFGHIJKLMNOP'}`), leaks), true); // split so gitleaks skips the fake key
  assert.equal(await fileLeaks(file('c.csv', 'id,estado\n12,cerrado\n'), leaks), false);
  assert.equal(await fileLeaks(file('d.pdf', 'ghp_FAKE'), leaks), false);
});

// A workbook whose rows are `filler` x n, then one row with `last` in it.
async function workbook(path, last, n = 0) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.addRow(['id', 'nota']);
  for (let i = 0; i < n; i++) ws.addRow([i, 'relleno '.repeat(20)]);
  ws.addRow([n, last]);
  await wb.xlsx.writeFile(path);
  return { path, name: 'r.xlsx' };
}

test('fileLeaks (xlsx): scans the delivered workbook itself; a clean <file>.rows.jsonl left next to it by the run is ignored', async () => {
  const box = mkdtempSync(join(tmpdir(), 'wa-outbox-'));
  const leaks = createSecretGuard({ readFile: () => '' });
  const f = await workbook(join(box, 'r.xlsx'), 'ghp_FAKEFAKEFAKE');
  writeFileSync(`${f.path}.rows.jsonl`, '{"sheet":"Data","row":2,"cells":{"nota":"limpio"}}\n');
  assert.equal(await fileLeaks(f, leaks), true);
  assert.equal(await fileLeaks(await workbook(join(box, 'ok.xlsx'), 'limpio'), leaks), false);
  assert.ok(!existsSync(join(box, 'ok.xlsx.rows.jsonl')), 'no sidecar written into the outbox');
});

test('fileLeaks (xlsx): a sidecar truncated by its size cap counts as a leak (the dropped rows were never scanned)', async () => {
  const box = mkdtempSync(join(tmpdir(), 'wa-outbox-'));
  const leaks = createSecretGuard({ readFile: () => '' });
  const f = await workbook(join(box, 'r.xlsx'), 'limpio', 50);
  assert.equal(await fileLeaks(f, leaks, { maxSidecarBytes: 1000 }), true);
  assert.equal(await fileLeaks(f, leaks), false);
});

test('fileLeaks (xlsx): a failed cleanup of the private temp copy never changes the verdict nor throws', { skip: process.getuid?.() === 0 && 'root ignores dir permissions' }, async () => {
  const box = mkdtempSync(join(tmpdir(), 'wa-outbox-'));
  const parent = mkdtempSync(join(tmpdir(), 'wa-tmp-'));
  const clean = await workbook(join(box, 'ok.xlsx'), 'limpio');
  const leaky = await workbook(join(box, 'r.xlsx'), 'ghp_FAKEFAKEFAKE');
  const guard = createSecretGuard({ readFile: () => '' });
  const leaks = (text) => { chmodSync(parent, 0o500); return guard(text); }; // the temp copy can no longer be removed
  const prev = process.env.TMPDIR;
  process.env.TMPDIR = parent;
  try {
    assert.equal(await fileLeaks(clean, leaks), false);
    chmodSync(parent, 0o700);
    assert.equal(await fileLeaks(leaky, leaks), true);
  } finally {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
    chmodSync(parent, 0o700);
  }
});
