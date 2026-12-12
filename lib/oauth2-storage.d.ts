export { OAuth2StorageError } from './token-protection.js';
export declare function readOAuth2Document(file: string): unknown;
export declare function writeOAuth2Document(file: string, doc: unknown): void;
/** Offline only: migrate v1, or rotate v3 with an explicitly supplied old key. */
export declare function migrateOAuth2Document(file: string, rotate?: boolean): void;
