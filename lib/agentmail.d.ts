import { type OutgoingDispatch, type SendPermit } from './approval.js';
import type { OutgoingCompletion } from './draft-store.js';
import { downloadPublicBytes } from './public-download.js';
import type { ResolvedEmailSettings } from './config.js';
import { fetchForAccount } from './network.js';
import type { EmailListResult, EmailReadResult, EmailSearchResult, EmailSendResult, EmailMarkAction, EmailMarkResult, EmailAttachmentResult, EmailWatchResult } from './types.js';
export type MessageRef = number | string;
/** API transport. Endpoint hosts are fixed; redirects never carry credentials elsewhere. */
export declare class AgentMailClient {
    private settings;
    private fetcher?;
    private downloader;
    private accountFetcher;
    private watchQueues;
    private watchGeneration;
    private watches;
    constructor(settings: ResolvedEmailSettings, fetcher?: typeof fetch | undefined, downloader?: typeof downloadPublicBytes, accountFetcher?: typeof fetchForAccount);
    private account;
    private request;
    test(name: string, signal?: AbortSignal): Promise<any>;
    private folderLabel;
    list(name: string, folder: string, limit: number, offset: number, unread: boolean, since?: Date, until?: Date, signal?: AbortSignal, query?: string): Promise<EmailListResult>;
    search(name: string, query: string, folder: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailSearchResult>;
    private id;
    private original;
    read(name: string, uid: MessageRef, folder: string, signal?: AbortSignal, options?: {
        markRead?: boolean;
    }): Promise<EmailReadResult>;
    mark(name: string, folder: string, uid: MessageRef, action: EmailMarkAction, target?: string, signal?: AbortSignal): Promise<EmailMarkResult>;
    dispatchOutgoing(name: string, dispatch: OutgoingDispatch, permit: SendPermit, signal?: AbortSignal, freshReceipt?: (receipt: EmailSendResult & {
        requestId: string;
    }) => void): Promise<OutgoingCompletion>;
    send(name: string, to: string, subject: string, text: string, cc: string, attachments: Array<{
        filename: string;
        content: Buffer;
    }>, signal?: AbortSignal, reply?: {
        uid: MessageRef;
        folder: string;
    }, html?: string): Promise<EmailSendResult>;
    downloadAttachment(name: string, folder: string, uid: MessageRef, index: number, workspace?: string, signal?: AbortSignal, byteLimit?: number): Promise<EmailAttachmentResult>;
    sendPaths(name: string, to: string, subject: string, text: string, cc: string, paths: string[], signal?: AbortSignal, html?: string): Promise<void>;
    watch(name: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult>;
    private poll;
    clear(): void;
}
