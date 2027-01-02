import { ExchangeOnlineGraph } from './exchange-online-graph.js';
import type { ResolvedEmailSettings } from './config.js';
import type { EmailAttachmentResult, EmailFoldersResult, EmailListResult, EmailMarkAction, EmailMarkResult, EmailReadResult, EmailSearchResult } from './types.js';
export declare class GraphMailService {
    private readonly settings;
    constructor(settings: ResolvedEmailSettings);
    private config;
    client(account: string): ExchangeOnlineGraph;
    list(account: string, folder: string, limit: number, offset: number, unread: boolean, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailListResult>;
    folders(account: string, signal?: AbortSignal): Promise<EmailFoldersResult>;
    read(account: string, folder: string, uid: string | number, signal?: AbortSignal): Promise<EmailReadResult>;
    search(account: string, folder: string, query: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailSearchResult>;
    mark(account: string, folder: string, uid: string | number, action: EmailMarkAction, target?: string, signal?: AbortSignal): Promise<EmailMarkResult>;
    download(account: string, uid: string | number, index: number, workspace?: string, signal?: AbortSignal, limit?: number): Promise<EmailAttachmentResult>;
}
