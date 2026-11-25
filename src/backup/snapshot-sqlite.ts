import { Database } from 'bun:sqlite';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const [source, target] = Bun.argv.slice(2);
if (!source || !target) throw new Error('Usage: snapshot-sqlite.ts <source-dir> <target-dir>');

for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!entry.name.endsWith('.sqlite')) continue;
    if (!entry.isFile()) throw new Error(`Session is not a regular file: ${entry.name}`);
    const db = new Database(join(source, entry.name), { readonly: true });
    try {
        db.query('VACUUM INTO ?').run(join(target, entry.name));
    } finally {
        db.close();
    }
}
