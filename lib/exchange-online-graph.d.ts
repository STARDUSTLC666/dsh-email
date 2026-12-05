export declare const graphScopes: (write: boolean) => string;
export declare function assertGraphScopes(value: unknown, write: boolean): void;
export declare class GraphRequestError extends Error {
    readonly status: number;
    readonly uncertain: boolean;
    constructor(status: number, uncertain?: boolean);
}
export type GraphFetch = (input: URL, init: RequestInit, proxy?: string) => Promise<Response>;
export declare class ExchangeOnlineGraph {
    private readonly token;
    private readonly writeEnabled;
    private readonly proxy?;
    private readonly fetcher;
    constructor(token: () => Promise<string>, writeEnabled: boolean, proxy?: string | undefined, fetcher?: GraphFetch);
    private request;
    verify(mailbox: string, signal?: AbortSignal): Promise<void>;
    folders(signal?: AbortSignal): Promise<Record<string, unknown>>;
    list(folder: string, limit: number, offset?: number, unread?: boolean, signal?: AbortSignal, since?: Date, until?: Date): Promise<Record<string, unknown>>;
    read(id: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
    attachments(id: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
    download(id: string, attachment: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer>;
    mark(id: string, key: 'read' | 'unread' | 'star' | 'unstar', signal?: AbortSignal): Promise<void>;
    move(id: string, folder: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
    sendMime(message: Buffer, signal?: AbortSignal): Promise<{
        accepted: true;
    }>;
}
