import type { ResolvedEmailSettings } from './config.js';
import { type OriginalDigest } from './mail-client.js';
import { type EwsHttpOptions } from './ews-http.js';
import type { EmailAttachmentResult, EmailFoldersResult, EmailListResult, EmailMarkAction, EmailMarkResult, EmailMovePreview, EmailMoveResult, EmailReadResult, EmailSearchResult, EmailWatchResult } from './types.js';
export type MessageRef = number | string;
/** Exchange Server through EWS: folders, listing, search, reading, flags, moves and MIME submission. */
export declare class EwsClient {
    private settings;
    private options;
    private sessions;
    private queues;
    private folderCache;
    private watches;
    private active;
    /** When Exchange asked this account's requests to pause (ErrorServerBusy, HTTP 503/429). */
    private busyUntil;
    /** Recently fetched MIME, so a message's inline images and attachments do not each download it again. */
    private mimeCache;
    /** The organization's message size limit (MailTips), or null when Exchange did not say. */
    private sizeLimits;
    private closed;
    constructor(settings: ResolvedEmailSettings, options?: EwsHttpOptions);
    private account;
    private session;
    private mailbox;
    private distinguished;
    private destinationXml;
    /** One SOAP call, serialized per account: NTLM authenticates the single connection. */
    private call;
    private pause;
    /** The folders for these ids, in order; a missing one is undefined, except the first, whose error is thrown. */
    private getFolders;
    /** Check the sign-in and the mailbox: read the inbox's counters. */
    test(name: string, signal?: AbortSignal): Promise<{
        folder: string;
        total: number;
        unread: number;
    }>;
    private folderTree;
    folders(name: string, signal?: AbortSignal, options?: {
        refresh?: boolean;
    }): Promise<EmailFoldersResult>;
    /** The folder reference for a tool or workbench folder path. */
    private locate;
    private findItems;
    list(name: string, folder: string, limit: number, offset: number, unread: boolean, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailListResult>;
    search(name: string, query: string, folder: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailSearchResult>;
    private id;
    private item;
    /** Keep one message's MIME for a minute; a page often asks for each inline image right after opening it. */
    private remember;
    /** Drop expired entries, then the oldest ones beyond the entry and byte budgets. */
    private trimMime;
    /** The MIME of a message, reused for a minute after it was fetched. */
    private mime;
    read(name: string, uid: MessageRef, folder: string, signal?: AbortSignal, options?: {
        markRead?: boolean;
    }): Promise<EmailReadResult>;
    original(name: string, uid: MessageRef, folder: string, signal?: AbortSignal): Promise<OriginalDigest>;
    private update;
    private flags;
    mark(name: string, folder: string, uid: MessageRef, action: EmailMarkAction, target?: string, signal?: AbortSignal): Promise<EmailMarkResult>;
    private attachment;
    readInlineAttachment(name: string, folder: string, uid: MessageRef, index: number, expectedCid: string | undefined, byteLimit: number, signal?: AbortSignal): Promise<Buffer>;
    downloadAttachment(name: string, folder: string, uid: MessageRef, index: number, workspace?: string, signal?: AbortSignal, byteLimit?: number): Promise<EmailAttachmentResult>;
    /** New unread mail since the previous call for this scope; the first call only records a baseline. */
    watch(name: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult>;
    /** Submit a composed MIME message; Exchange sends it and files a copy in Sent Items. */
    /**
     * The organization's message size limit from the MailTips configuration, in bytes, or null when Exchange does
     * not say. Asked once per account; any failure means "unknown" and never blocks sending.
     */
    private sizeLimit;
    sendMime(name: string, raw: Buffer, recheck: () => Promise<void>, signal?: AbortSignal): Promise<{
        response: string;
    }>;
    /** The folder messages leave: the workbench sends a path, or nothing for the account's inbox. */
    private sourcePath;
    /** Workbench delete, step 1: check the messages still exist and name the Deleted Items folder. Moves nothing. */
    previewTrash(name: string, folder: string, ids: string[], requested?: string, signal?: AbortSignal): Promise<EmailMovePreview>;
    /** Workbench delete, step 2 (and its undo): move the messages and report their new ids. */
    moveMessages(name: string, folder: string, ids: string[], target: string, signal?: AbortSignal): Promise<EmailMoveResult>;
    clear(): void;
}
/** The Exchange item ids of one workbench selection: 1 to 20 distinct ids, as email_list returned them. */
export declare function ewsMessageIds(input: unknown): string[];
