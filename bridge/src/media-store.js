import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { normalize as sameJid } from './core/allowlist.js';

const MAX_NAME = 100;
// C0/C1 controls and bidi overrides (a U+202E name spoofs its extension in the notice).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

// Sender-chosen file name -> one safe path segment: basename only, no controls, no leading dots, extension kept.
export function safeFileName(name) {
  let n = String(name ?? '').split(/[/\\]/).pop().replace(UNSAFE, '').trim().replace(/^\.+/, '');
  if (n.length > MAX_NAME) {
    const ext = /\.[^.]{1,10}$/.exec(n)?.[0] ?? '';
    n = n.slice(0, MAX_NAME - ext.length) + ext;
  }
  return n || 'documento';
}

// Received documents on disk: <dir>/<YYYY-MM-DD local>/<msgId>-<name>, dirs 0700, files 0600.
// The date comes from the message time, so the same msgId always maps to the same path; an existing file is never rewritten.
// An .xlsx also gets its <file>.rows.jsonl sidecar (doc-text.js); a failed one is logged, the file is still saved.
// chat (documents only): the newly saved file is recorded in <day>/index.jsonl as { file, chat, at }, so a reply run only
// ever gets its own chat's files (findSaved).
const dayFolder = (root, at) => join(root, new Date(at).toLocaleDateString('sv-SE'));
const indexFile = (folder) => join(folder, 'index.jsonl');
const record = (folder, entry) => appendFileSync(indexFile(folder), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
const readIndex = (folder) => {
  try {
    return readFileSync(indexFile(folder), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
};

export function createMediaStore({ dir }) {
  const root = resolve(dir);
  return {
    async save({ id, fileName, at, buf, chat }) {
      const folder = dayFolder(root, at);
      const path = join(folder, `${String(id).replace(/[^\w-]/g, '') || 'msg'}-${safeFileName(fileName)}`);
      if (!path.startsWith(folder + sep)) throw new Error('unsafe media path');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      try {
        await writeFile(path, buf, { flag: 'wx', mode: 0o600 });
        if (chat) record(folder, { file: basename(path), chat, at });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      // Lazy: doc-text.js's backfill CLI imports this module, so a static import back would deadlock its top-level await.
      await import('./doc-text.js').then((m) => m.ensureSidecar(path)).catch((e) => console.error('document sidecar failed:', e.message));
      return path;
    },
  };
}

// The file saved for a document named fileName in chat's message at `at` (transcript entries keep no message id): only a
// file index.jsonl records for that chat and time. An unrecorded file is never returned. null if none, or if several match
// (same name, chat and second): never guessed.
export function findSaved({ dir, fileName, at, chat }) {
  if (!chat) return null;
  const folder = dayFolder(resolve(dir), at);
  const suffix = `-${safeFileName(fileName)}`;
  const hits = readIndex(folder).filter((e) => e.at === at && e.file.endsWith(suffix) && sameJid(e.chat) === sameJid(chat));
  return hits.length === 1 ? join(folder, hits[0].file) : null;
}

const DOC = /^\[documento: ([^\]]+)\]/;

// Backfill for files saved before index.jsonl existed: each '[documento: <name>]' line of history/<encoded jid>.jsonl claims
// the file <day of its at>/<id>-<safe name>. Recorded only when that line has exactly one candidate and the file exactly
// one claim; anything ambiguous is skipped and logged, never guessed. Returns how many files were recorded.
export function indexHistory({ dir, historyDir, log = console.log }) {
  const root = resolve(dir);
  const claims = new Map(); // folder/file -> [{ chat, at }]
  let files = [];
  try { files = readdirSync(historyDir).filter((f) => f.endsWith('.jsonl')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const f of files) {
    const chat = decodeURIComponent(f.slice(0, -'.jsonl'.length));
    for (const line of readFileSync(join(historyDir, f), 'utf8').split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const name = typeof e?.text === 'string' && e.at && DOC.exec(e.text)?.[1];
      if (!name) continue;
      const folder = dayFolder(root, e.at);
      if (!existsSync(folder)) continue;
      const found = readdirSync(folder).filter((n) => n.endsWith(`-${safeFileName(name)}`));
      if (found.length > 1) log(`doc-text: skipped "${name}" (${chat}, ${new Date(e.at).toISOString()}): ${found.length} files match`);
      if (found.length !== 1) continue;
      const key = join(folder, found[0]);
      claims.set(key, [...(claims.get(key) ?? []), { chat, at: e.at }]);
    }
  }
  let added = 0;
  for (const [path, list] of claims) {
    const folder = resolve(path, '..');
    const file = basename(path);
    if (readIndex(folder).some((e) => e.file === file)) continue;
    if (list.length > 1) {
      log(`doc-text: skipped ${file}: claimed by ${list.length} history lines (${[...new Set(list.map((c) => c.chat))].join(', ')})`);
      continue;
    }
    record(folder, { file, ...list[0] });
    added++;
  }
  return added;
}

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

// Temporary media (state/media-tmp): removes the <YYYY-MM-DD> folders more than `days` days old, by folder name (the
// message's local date, as save() names them). Anything else in dir is left alone; a missing dir is a no-op.
export function pruneOldDays({ dir, days = 10, now = Date.now() }) {
  const cutoff = new Date(now - days * 24 * 60 * 60 * 1000).toLocaleDateString('sv-SE');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const e of entries) if (e.isDirectory() && DAY_DIR.test(e.name) && e.name < cutoff) rmSync(join(dir, e.name), { recursive: true, force: true });
}

// Every document index.jsonl records under dir: [{ file: <day>/<file>, name, chat, at }] (topics.js backfillDocs).
// ponytail: name = the file name after its "<msgId>-" prefix (message ids carry no dash), i.e. safeFileName of the sent name.
export function indexedDocs(dir) {
  let days = [];
  try { days = readdirSync(dir).filter((d) => DAY_DIR.test(d)).sort(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return days.flatMap((day) => readIndex(join(dir, day)).map((e) => ({ file: `${day}/${e.file}`, name: e.file.slice(e.file.indexOf('-') + 1), chat: e.chat, at: e.at })));
}
