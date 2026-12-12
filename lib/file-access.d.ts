import { type Stats } from 'node:fs';
export interface FileReadPolicy {
    workspace?: string;
    allowedDirectories: readonly string[];
    maxBytes: number;
    maxFiles: number;
    /** Reviewed attachment display names, aligned with the approved attachment order. */
    attachmentNames?: readonly string[];
}
export interface FileSnapshot {
    readonly filename: string;
    readonly content: Buffer;
    readonly sha256: string;
    readonly size: number;
}
interface ReaderHandle {
    stat(): Promise<Stats>;
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{
        bytesRead: number;
        buffer: Buffer;
    }>;
    close(): Promise<void>;
}
interface ReaderOptions {
    open?: (path: string, flags: number) => Promise<ReaderHandle>;
}
/** Internal bridge: returns independent frozen snapshots only for reader-minted objects bound to this invocation. */
export declare function copyAuthenticSnapshots(files: unknown, context: unknown): readonly FileSnapshot[];
/** Node path checks detect observed swaps; they do not provide kernel-atomic path confinement. */
export declare function createScopedFileReader(options?: ReaderOptions): {
    snapshot(paths: readonly string[], policy: FileReadPolicy, context: unknown, signal?: AbortSignal): Promise<readonly FileSnapshot[]>;
};
export {};
