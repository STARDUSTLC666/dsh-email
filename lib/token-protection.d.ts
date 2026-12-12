export declare class OAuth2StorageError extends Error {
}
export declare const storageError: () => OAuth2StorageError;
export declare function oauthStorageMode(): "aes-256-gcm" | "windows-dpapi-current-user" | "plaintext-0600";
/** One key snapshot for both checking the old document and encoding its replacement. */
export declare function readKey(path: string | undefined): Buffer;
export declare function protect(file: string, plaintext: string, key: Buffer): {
    version: number;
    protection: string;
    nonce: string;
    ciphertext: string;
    tag: string;
};
export declare function unprotect(file: string, doc: Record<string, unknown>, key: Buffer): string;
