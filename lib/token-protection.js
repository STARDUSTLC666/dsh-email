/** POSIX opt-in protection. Only the path is configured, never the key itself. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
const method = 'aes-256-gcm';
const version = 3;
export class OAuth2StorageError extends Error {
}
export const storageError = () => new OAuth2StorageError('无法解锁 OAuth2 登录数据。请检查文件、原系统账号或加密密钥，并保留原件。原文件未被覆盖。');
export function oauthStorageMode() {
    if (process.platform === 'win32')
        return 'windows-dpapi-current-user';
    return process.env.DSH_EMAIL_TOKEN_KEY_FILE === undefined ? 'plaintext-0600' : method;
}
/** One key snapshot for both checking the old document and encoding its replacement. */
export function readKey(path) {
    try {
        if (!path || !isAbsolute(path))
            throw storageError();
        const fd = openSync(path, 'r');
        try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.size !== 32)
                throw storageError();
            const key = readFileSync(fd);
            if (key.length !== 32)
                throw storageError();
            return key;
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        throw new OAuth2StorageError('无法读取 OAuth2 加密密钥，请检查独立只读密钥文件的路径、权限和长度（32 字节）。原文件未被覆盖。');
    }
}
function aad(file) {
    return Buffer.from(`dsh-email/oauth2/v${version}/${method}/${basename(file)}`);
}
function decode(input, size) {
    if (typeof input !== 'string' || !input.length)
        throw storageError();
    const bytes = Buffer.from(input, 'base64');
    if ((size !== undefined && bytes.length !== size) || bytes.toString('base64') !== input)
        throw storageError();
    return bytes;
}
export function protect(file, plaintext, key) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv(method, key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad(file));
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { version, protection: method, nonce: nonce.toString('base64'), ciphertext: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}
export function unprotect(file, doc, key) {
    try {
        if (doc.version !== version || doc.protection !== method)
            throw storageError();
        const decipher = createDecipheriv(method, key, decode(doc.nonce, 12), { authTagLength: 16 });
        decipher.setAAD(aad(file));
        decipher.setAuthTag(decode(doc.tag, 16));
        return Buffer.concat([decipher.update(decode(doc.ciphertext)), decipher.final()]).toString('utf8');
    }
    catch {
        throw storageError();
    }
}
