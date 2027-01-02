/** Deliberately separate from normal startup. Never log key or token paths. */
import { isAbsolute, join } from 'node:path';
import { migrateOAuth2Document } from './oauth2-storage.js';
const home = process.env.DSH_HOME;
const mode = process.argv[2];
const graph = process.argv[3];
const validTarget = process.argv.length === 3 || (process.argv.length === 4 && /^[0-9a-f]{64}\.json$/.test(graph));
if (!home || !isAbsolute(home) || process.platform === 'win32' || !['migrate', 'rotate'].includes(mode) || !validTarget) {
    console.error('Stop DSH first. Set an absolute DSH_HOME and DSH_EMAIL_TOKEN_KEY_FILE on POSIX. Usage: node lib/migrate-oauth2.js migrate|rotate [graph-file-name]');
    process.exitCode = 2;
}
else {
    try {
        migrateOAuth2Document(join(home, 'data', 'dsh-email', ...(graph ? ['graph-oauth', graph] : ['oauth2-tokens.json'])), mode === 'rotate');
        console.log('OAuth2 store updated (AES-256-GCM).');
    }
    catch {
        console.error('OAuth2 storage operation failed. Check the selected store, format, permissions and key files. Retain the original and backups.');
        process.exitCode = 1;
    }
}
