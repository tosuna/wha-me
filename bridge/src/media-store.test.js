import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ExcelJS from 'exceljs';
import { createMediaStore, findSaved, indexedDocs, indexHistory, pruneOldDays, safeFileName } from './media-store.js';

const AT = Date.UTC(2026, 9, 15, 18); // midday in Mexico: 2026-10-15 in any American timezone

const setup = () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'media-')), 'media');
  return { dir, store: createMediaStore({ dir }) };
};

test('saves under <dir>/<YYYY-MM-DD>/<msgId>-<name>, dirs 0700 and file 0600', async () => {
  const { dir, store } = setup();
  const path = await store.save({ id: 'ABC123', fileName: 'reporte.xlsx', at: AT, buf: Buffer.from('XLSX') });
  assert.equal(path, join(dir, '2026-10-15', 'ABC123-reporte.xlsx'));
  assert.equal(readFileSync(path, 'utf8'), 'XLSX');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('the same msgId is saved once and never rewritten', async () => {
  const { store } = setup();
  const a = await store.save({ id: 'ID1', fileName: 'a.pdf', at: AT, buf: Buffer.from('first') });
  const b = await store.save({ id: 'ID1', fileName: 'a.pdf', at: AT, buf: Buffer.from('second') });
  assert.equal(a, b);
  assert.equal(readFileSync(a, 'utf8'), 'first');
  assert.deepEqual(readdirSync(dirname(a)), ['ID1-a.pdf']);
});

test('malicious names and ids stay inside the media folder', async () => {
  const { dir, store } = setup();
  const names = ['../../x', '/etc/passwd', '..', '.', 'a\0b.txt', '\0', '..\\..\\win.ini', 'dir/', '', null, '.bashrc', '\u202Egnp.exe'];
  for (const [i, fileName] of names.entries()) {
    const path = await store.save({ id: `I${i}`, fileName, at: AT, buf: Buffer.from('x') });
    assert.equal(dirname(path), join(dir, '2026-10-15'), `${JSON.stringify(fileName)} -> ${path}`);
  }
  const evil = await store.save({ id: '../../../tmp/evil', fileName: 'x', at: AT, buf: Buffer.from('x') });
  assert.equal(dirname(evil), join(dir, '2026-10-15'));
});

test('safeFileName: basename, no control or bidi chars, no leading dots, extension kept, <= 100 chars, fallback documento', () => {
  assert.equal(safeFileName('../../x'), 'x');
  assert.equal(safeFileName('/etc/passwd'), 'passwd');
  assert.equal(safeFileName('C:\\Users\\a\\b.docx'), 'b.docx');
  assert.equal(safeFileName('..'), 'documento');
  assert.equal(safeFileName('a\0b\n.txt'), 'ab.txt');
  assert.equal(safeFileName('..hidden.pdf'), 'hidden.pdf');
  assert.equal(safeFileName('\u202Egnp.exe'), 'gnp.exe');
  assert.equal(safeFileName(undefined), 'documento');
  const long = safeFileName(`${'a'.repeat(300)}.xlsx`);
  assert.equal(long.length, 100);
  assert.ok(long.endsWith('.xlsx'));
});

test('pruneOldDays removes date folders older than 10 days, keeps recent ones and anything else', async () => {
  const root = mkdtempSync(join(tmpdir(), 'media-tmp-'));
  const dir = join(root, 'media-tmp');
  const now = new Date(2026, 9, 19, 12).getTime(); // local 2026-10-19
  for (const d of ['2026-10-01', '2026-10-08', '2026-10-09', '2026-10-19']) {
    mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, d, 'x.png'), 'x');
  }
  mkdirSync(join(dir, 'notes'));
  writeFileSync(join(dir, '2020-01-01'), 'a file, not a folder');
  writeFileSync(join(root, 'outside.txt'), 'x');
  pruneOldDays({ dir, days: 10, now });
  assert.deepEqual(readdirSync(dir).sort(), ['2020-01-01', '2026-10-09', '2026-10-19', 'notes']);
  assert.ok(existsSync(join(root, 'outside.txt')));
  pruneOldDays({ dir: join(root, 'missing'), now }); // no folder yet: no-op
});

test('a saved .xlsx gets its .rows.jsonl sidecar (0600); an unreadable one is still saved, without sidecar', async () => {
  const { store } = setup();
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('S').addRow(['h']);
  wb.getWorksheet('S').addRow(['v']);
  const path = await store.save({ id: 'X1', fileName: 'list.xlsx', at: AT, buf: Buffer.from(await wb.xlsx.writeBuffer()) });
  assert.equal(statSync(`${path}.rows.jsonl`).mode & 0o777, 0o600);
  assert.match(readFileSync(`${path}.rows.jsonl`, 'utf8'), /"cells":\{"h":"v"\}/);
  const bad = await store.save({ id: 'X2', fileName: 'bad.xlsx', at: AT, buf: Buffer.from('not a zip') });
  assert.ok(existsSync(bad));
  assert.ok(!existsSync(`${bad}.rows.jsonl`));
});

const X = '5210000000001@s.whatsapp.net';
const Y = '5210000000002@s.whatsapp.net';
const index = (dir, day = '2026-10-15') => readFileSync(join(dir, day, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('save records the file\'s chat in <day>/index.jsonl (0600); saves without a chat (media-tmp images) record nothing', async () => {
  const { dir, store } = setup();
  const a = await store.save({ id: 'A1', fileName: 'r.csv', at: AT, buf: Buffer.from('x'), chat: X });
  await store.save({ id: 'A1', fileName: 'r.csv', at: AT, buf: Buffer.from('x'), chat: X }); // re-delivery: not re-recorded
  await store.save({ id: 'I1', fileName: 'imagen.png', at: AT, buf: Buffer.from('x') });
  assert.deepEqual(index(dir), [{ file: 'A1-r.csv', chat: X, at: AT }]);
  assert.equal(statSync(join(dirname(a), 'index.jsonl')).mode & 0o777, 0o600);
});

test('findSaved: only a file recorded for that chat and that message time; another chat\'s or an unrecorded file is never linked', async () => {
  const { dir, store } = setup();
  const a = await store.save({ id: 'A1', fileName: '../r.csv', at: AT, buf: Buffer.from('x'), chat: X });
  await store.save({ id: 'B1', fileName: 'theirs.csv', at: AT, buf: Buffer.from('x'), chat: Y });
  await store.save({ id: 'C1', fileName: 'loose.csv', at: AT, buf: Buffer.from('x') });
  assert.equal(findSaved({ dir, fileName: '../r.csv', at: AT, chat: X }), a);
  assert.equal(findSaved({ dir, fileName: 'r.csv', at: AT, chat: 'x:12@s.whatsapp.net'.replace('x', X.split('@')[0]) }), a, 'device suffix ignored');
  assert.equal(findSaved({ dir, fileName: 'r.csv', at: AT, chat: Y }), null);
  assert.equal(findSaved({ dir, fileName: 'theirs.csv', at: AT, chat: X }), null, 'a contact typing another chat\'s file name');
  assert.equal(findSaved({ dir, fileName: 'loose.csv', at: AT, chat: undefined }), null);
  assert.equal(findSaved({ dir, fileName: 'r.csv', at: AT + 1000, chat: X }), null);
  assert.equal(findSaved({ dir: join(dir, 'missing'), fileName: 'r.csv', at: AT, chat: X }), null);
});

test('indexHistory: backfills index.jsonl from state/history, skipping and printing every ambiguous name', async () => {
  const { dir, store } = setup();
  const history = join(dirname(dir), 'history');
  mkdirSync(history);
  const put = (id, name) => store.save({ id, fileName: name, at: AT, buf: Buffer.from('x') }); // old saves: no chat
  for (const [id, n] of [['A1', 'a.csv'], ['B1', 'dup.csv'], ['B2', 'dup.csv'], ['C1', 'shared.csv'], ['E1', 'e.xlsx']]) await put(id, n);
  await store.save({ id: 'D1', fileName: 'd.csv', at: AT, buf: Buffer.from('x'), chat: X });
  const line = (text, at = AT) => JSON.stringify({ author: 'CONTACTO', text, at });
  writeFileSync(join(history, `${encodeURIComponent(X)}.jsonl`), [
    line('[documento: a.csv] ok'), line('[documento: dup.csv]'), line('[documento: shared.csv]'), line('[documento: d.csv]'),
    line('[documento: e.xlsx]'), line('[documento: never.csv]'), JSON.stringify({ kind: 'handoff', type: 'bug' }), 'not json',
  ].join('\n'));
  writeFileSync(join(history, `${encodeURIComponent(Y)}.jsonl`), line('[documento: shared.csv]'));
  const logs = [];
  const n = indexHistory({ dir, historyDir: history, log: (m) => logs.push(m) });
  assert.equal(n, 2);
  assert.deepEqual(index(dir), [{ file: 'D1-d.csv', chat: X, at: AT }, { file: 'A1-a.csv', chat: X, at: AT }, { file: 'E1-e.xlsx', chat: X, at: AT }]);
  assert.ok(logs.some((l) => l.includes('dup.csv')) && logs.some((l) => l.includes('shared.csv')), logs.join('\n'));
  assert.equal(indexHistory({ dir, historyDir: history, log: () => {} }), 0, 'idempotent');
});

test('indexedDocs lists every indexed document as { file: <day>/<file>, name, chat, at }; other folders are ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-idx-'));
  for (const day of ['2026-10-01', '2026-10-02', 'otra']) mkdirSync(join(dir, day));
  writeFileSync(join(dir, '2026-10-01', 'index.jsonl'), `${JSON.stringify({ file: 'A1-lista sedes.xlsx', chat: 'c@s.whatsapp.net', at: 1 })}\n`);
  writeFileSync(join(dir, 'otra', 'index.jsonl'), `${JSON.stringify({ file: 'B-x.csv', chat: 'c', at: 2 })}\n`);
  assert.deepEqual(indexedDocs(dir), [{ file: '2026-10-01/A1-lista sedes.xlsx', name: 'lista sedes.xlsx', chat: 'c@s.whatsapp.net', at: 1 }]);
  assert.deepEqual(indexedDocs(join(dir, 'missing')), []);
});

test('findSaved: two same-name documents of one chat in the same second are ambiguous -> null, never the first one', async () => {
  const { dir, store } = setup();
  await store.save({ id: 'D1', fileName: 'report.csv', at: AT, buf: Buffer.from('1'), chat: X });
  await store.save({ id: 'D2', fileName: 'report.csv', at: AT, buf: Buffer.from('2'), chat: X });
  assert.equal(findSaved({ dir, fileName: 'report.csv', at: AT, chat: X }), null);
});
