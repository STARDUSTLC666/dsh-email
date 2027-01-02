import lockfile from 'proper-lockfile';
import { OAuth2StorageError, storageError, oauthStorageMode, readKey, protect, unprotect } from './token-protection.js';
export { OAuth2StorageError } from './token-protection.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const MAX_STORE_BYTES = 1024 * 1024;
const PROTECTION = 'windows-dpapi-current-user';
const ENTROPY = 'dsh-email/oauth2-tokens/v2';
const STORAGE_MESSAGE = storageError().message;
const ENCRYPTION_MESSAGE = '无法安全保存 OAuth2 登录数据：Windows 用户加密不可用，请检查系统 PowerShell / DPAPI 后重试。未写入明文令牌。';
// Cache only one authenticated document. File bytes are checked on every read;
// callers parse their own copy so deleting an account cannot mutate this cache.
let cached;
function dpapi(operation, input) {
    const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
    const executable = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // This script is static: credentials go through stdin, never argv, an env var,
    // a temporary plaintext file, a profile script or a generated shell command.
    const script = `$ErrorActionPreference='Stop'; try {
    Add-Type -AssemblyName System.Security
    $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $entropy=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
    $result=[Security.Cryptography.ProtectedData]::${operation}($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  } catch { [Console]::Error.Write('DPAPI failed'); exit 1 }`;
    const result = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        input: input.toString('base64'), encoding: 'utf8', windowsHide: true,
        timeout: 10000, maxBuffer: MAX_STORE_BYTES * 4,
    });
    const output = result.stdout?.trim() ?? '';
    if (result.error !== undefined || result.status !== 0 || output === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) {
        throw new OAuth2StorageError(operation === 'Protect' ? ENCRYPTION_MESSAGE : STORAGE_MESSAGE);
    }
    return Buffer.from(output, 'base64');
}
function parseDocument(raw) {
    if (Buffer.byteLength(raw) > MAX_STORE_BYTES * 2)
        throw new OAuth2StorageError(STORAGE_MESSAGE);
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new OAuth2StorageError(STORAGE_MESSAGE);
    }
}
function checked(file, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw storageError();
    const doc = value;
    if (doc.version !== 1 || 'protection' in doc || 'ciphertext' in doc || 'nonce' in doc || 'tag' in doc)
        throw storageError();
    // Graph uses a separate per-account document, not the shared IMAP map.
    if (/^[0-9a-f]{64}\.json$/.test(basename(file))) {
        if (typeof doc.access !== 'string' || !doc.access || typeof doc.refresh !== 'string' || !doc.refresh
            || typeof doc.scope !== 'string' || !Number.isFinite(doc.expiresAt))
            throw storageError();
        return doc;
    }
    if (!doc.accounts || typeof doc.accounts !== 'object' || Array.isArray(doc.accounts))
        throw storageError();
    return doc;
}
function decodeDocument(file, raw, key, migrate = false) {
    const doc = parseDocument(raw);
    if (doc?.version === 1) {
        if (key && !migrate)
            throw new OAuth2StorageError('请先停服并显式迁移旧版 OAuth2 明文文件，原文件未被覆盖。');
        return checked(file, doc);
    }
    if (key && doc?.version === 3)
        return checked(file, parseDocument(unprotect(file, doc, key)));
    if (process.platform !== 'win32' || doc?.version !== 2 || doc.protection !== PROTECTION
        || typeof doc.ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(doc.ciphertext))
        throw storageError();
    const plaintext = cached?.file === file && cached.envelope === raw
        ? cached.plaintext : dpapi('Unprotect', Buffer.from(doc.ciphertext, 'base64')).toString('utf8');
    const value = checked(file, parseDocument(plaintext));
    cached = { file, envelope: raw, plaintext };
    return value;
}
function currentKey() {
    return oauthStorageMode() === 'aes-256-gcm' ? readKey(process.env.DSH_EMAIL_TOKEN_KEY_FILE) : undefined;
}
export function readOAuth2Document(file) {
    const key = currentKey();
    const raw = readFileSync(file, 'utf8');
    const doc = decodeDocument(file, raw, key);
    // Migrate only a legacy Windows file. Re-check while locked so a concurrent
    // update cannot be replaced by an older snapshot. Never rewrite a v2 read.
    if (process.platform === 'win32' && JSON.parse(raw).version === 1 && doc.accounts && Object.keys(doc.accounts).length) {
        return locked(file, () => {
            const latest = readFileSync(file, 'utf8');
            const value = decodeDocument(file, latest, undefined);
            if (JSON.parse(latest).version === 1)
                replace(file, value, undefined);
            return value;
        });
    }
    return doc;
}
function locked(file, action) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const unlock = lockfile.lockSync(file + '.storage', { realpath: false, stale: 60000 });
    try {
        return action();
    }
    finally {
        unlock();
    }
}
export function writeOAuth2Document(file, doc) {
    locked(file, () => {
        const key = currentKey();
        let existing;
        try {
            existing = readFileSync(file, 'utf8');
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        if (existing !== undefined)
            decodeDocument(file, existing, key);
        replace(file, checked(file, doc), key);
    });
}
/** Offline only: migrate v1, or rotate v3 with an explicitly supplied old key. */
export function migrateOAuth2Document(file, rotate = false) {
    locked(file, () => {
        const key = currentKey();
        if (!key)
            throw storageError();
        const raw = readFileSync(file, 'utf8');
        const expected = rotate ? 3 : 1;
        if (parseDocument(raw)?.version !== expected)
            throw storageError();
        const doc = decodeDocument(file, raw, rotate ? readKey(process.env.DSH_EMAIL_OLD_TOKEN_KEY_FILE) : key, true);
        replace(file, doc, key);
    });
}
function replace(file, doc, key) {
    const plaintext = JSON.stringify(doc, null, 2) + '\n';
    if (Buffer.byteLength(plaintext) > MAX_STORE_BYTES)
        throw new OAuth2StorageError('OAuth2 登录数据过大，原文件未被覆盖。');
    let raw = plaintext;
    if (process.platform === 'win32') {
        raw = JSON.stringify({ version: 2, protection: PROTECTION, ciphertext: dpapi('Protect', Buffer.from(plaintext)).toString('base64') }, null, 2) + '\n';
    }
    else if (key) {
        const envelope = protect(file, plaintext, key);
        if (unprotect(file, envelope, key) !== plaintext)
            throw storageError();
        raw = JSON.stringify(envelope) + '\n';
    }
    const temp = file + '.' + randomUUID() + '.tmp';
    let fd;
    try {
        fd = openSync(temp, 'wx', 0o600);
        writeFileSync(fd, raw, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(temp, file);
        cached = process.platform === 'win32' ? { file, envelope: raw, plaintext } : undefined;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
        try {
            unlinkSync(temp);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
    }
}
