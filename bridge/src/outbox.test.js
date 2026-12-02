import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
