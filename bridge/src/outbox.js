import { realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, sep } from 'node:path';
import { ensureSidecar } from './doc-text.js';

// An execution run (bridge.js) writes the contact's files into state/outbox/<proposal id>/. Its FILES lines are only claims:
// a file goes out only if it really is inside that folder (symlinks resolved), a regular file, small enough, of a known type.
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
};
const extOf = (path) => extname(path).slice(1).toLowerCase();

// -> { files: [{ path, name, mimetype }], dropped: [{ path, reason }] } (reasons in Spanish: they go to the self-chat).
export function pickFiles(dir, paths, maxBytes = MAX_FILE_BYTES) {
  const root = realpathSync(dir);
  const files = [];
  const dropped = [];
  for (const path of paths) {
    const reason = (() => {
      if (!isAbsolute(path)) return 'ruta no absoluta';
      let real;
      try { real = realpathSync(path); } catch { return 'no existe'; }
      const rel = relative(root, real);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return 'fuera del outbox';
      const st = statSync(real);
      if (!st.isFile()) return 'no es un archivo';
      if (st.size > maxBytes) return `más de ${maxBytes} bytes`;
      if (!MIME[extOf(real)]) return 'extensión no permitida';
      if (!files.some((f) => f.path === real)) files.push({ path: real, name: basename(real), mimetype: MIME[extOf(real)] });
      return null;
    })();
    if (reason) dropped.push({ path, reason });
  }
  return { files, dropped };
}

// The secret guard over a file's text: csv/txt as is, xlsx through its doc-text rows (an unreadable workbook counts as a leak).
// ponytail: pdf, docx and images are not scanned (no text extractor here); add one if those ever carry generated text.
export async function fileLeaks({ path }, leaks) {
  const ext = extOf(path);
  if (ext === 'csv' || ext === 'txt') return leaks(await readFile(path, 'utf8'));
  if (ext !== 'xlsx') return false;
  try {
    const side = await ensureSidecar(path);
    return side ? leaks(await readFile(side, 'utf8')) : true;
  } catch {
    return true;
  }
}
