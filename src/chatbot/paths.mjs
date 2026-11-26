import { realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, dirname, basename, join } from 'node:path';

/**
 * Canonical absolute path (symlinks and 8.3 short names resolved). For a path that does not exist yet, the nearest
 * existing ancestor is canonicalised and the missing remainder is appended, so "inside folder X" checks stay reliable.
 */
export function canonicalSync(path) {
  let current = resolve(path);
  const rest = [];
  for (;;) {
    try { return join(realpathSync.native(current), ...rest.reverse()); }
    catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current)); current = parent;
    }
  }
}

/** True when `child` equals `parent` or lives below it. Case handling follows the platform (path.relative). */
export function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
