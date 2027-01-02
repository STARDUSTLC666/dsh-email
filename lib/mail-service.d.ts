import { EmailPool } from './mail-client.js';
import { type MessageRef } from './agentmail.js';
import type { EwsHttpOptions } from './ews-http.js';
import type { Pop3WireOptions } from './pop3-wire.js';
import type { ResolvedEmailSettings } from './config.js';
import type { EmailFoldersResult, EmailSendResult, EmailReplyMode, EmailReplyResult, EmailMarkAction, EmailSearchOptions, InlineAttachmentRef } from './types.js';
import type { downloadPublicBytes } from './public-download.js';
import type { ReplyOptions } from './reply-locale.js';
import type { FolderMutationSnapshot } from './imap-folders.js';
import type { MailInvocation, ConfirmedReview, OutgoingDispatch, SendPermit } from './approval.js';
import type { OutgoingCoordinator } from './outgoing-coordinator.js';
import type { OutgoingCompletion } from './draft-store.js';
export interface ReplyReference {
    uid: MessageRef;
    folder: string;
    uidValidity?: number;
    mode?: EmailReplyMode;
}
export interface MailDependencies {
    replyLocale?: () => string | undefined;
    pop3?: Pop3WireOptions;
    fetch?: typeof fetch;
    download?: typeof downloadPublicBytes;
    /** Exchange (EWS) connection options; protocol fixtures supply trust anchors here. */
    ews?: EwsHttpOptions;
}
/** Route accounts independently. IMAP's numeric UIDs retain their original meaning. */
export declare class EmailService {
    private settings;
    private outgoing?;
    private observe?;
    bindOutgoing(outgoing: OutgoingCoordinator, observe?: EmailService['observe']): void;
    sendIntent(raw: object, context: MailInvocation, signal?: AbortSignal, review?: ConfirmedReview): Promise<import("./types.js").SendOutcome>;
    dispatchOutgoing(account: string, dispatch: OutgoingDispatch, permit: SendPermit, signal?: AbortSignal, freshReceipt?: (receipt: EmailSendResult & {
        requestId: string;
    }) => void): Promise<OutgoingCompletion>;
    private readonly locale;
    private imap;
    private api;
    private pop3;
    private ews;
    constructor(settings: ResolvedEmailSettings, dependencies?: MailDependencies);
    get withImap(): EmailPool['withImap'];
    previewTrash(account: string, folder: string, uids: Array<number | string>, target?: string, signal?: AbortSignal): Promise<import("./types.js").EmailMovePreview>;
    moveMessages(account: string, folder: string, uids: Array<number | string>, target: string, uidValidity: number, signal?: AbortSignal): Promise<import("./types.js").EmailMoveResult>;
    createFolder(account: string, path: string, signal?: AbortSignal): Promise<void>;
    previewFolderMutation(account: string, path: string, action: 'delete' | 'purge', signal?: AbortSignal): Promise<FolderMutationSnapshot>;
    deleteFolder(account: string, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal): Promise<void>;
    renameFolder(account: string, path: string, newPath: string, signal?: AbortSignal): Promise<void>;
    purgeFolder(account: string, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal): Promise<{
        count: number;
    }>;
    set withImap(run: EmailPool['withImap']);
    private name;
    private usesApi;
    private graph;
    private usesPop3;
    private usesEws;
    private number;
    private folder;
    replyOptions(account?: string, options?: ReplyOptions): ReplyOptions;
    prepareReply(account: string | undefined, folder: string, uid: MessageRef, mode: EmailReplyMode, text: string, to: string, cc?: string, signal?: AbortSignal, options?: ReplyOptions): Promise<{
        account: string;
        cc: string;
        reply: {
            mode: EmailReplyMode;
            uidValidity?: number | undefined;
            uid: MessageRef;
            folder: string;
        };
        to: string;
        subject: string;
        text: string;
        html?: string;
        inReplyTo?: string;
        references?: string;
    }>;
    list(account: string | undefined, folder: string, limit: number, offset: number, unread: boolean, since?: Date, until?: Date, signal?: AbortSignal): Promise<import("./types.js").EmailListResult>;
    read(account: string | undefined, uid: MessageRef, folder: string, signal?: AbortSignal, options?: {
        markRead?: boolean;
    }): Promise<import("./types.js").EmailReadResult>;
    search(account: string | undefined, query: string, folder: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal, options?: EmailSearchOptions): Promise<import("./types.js").EmailSearchResult>;
    mark(account: string | undefined, folder: string, uid: MessageRef, action: EmailMarkAction, target?: string, signal?: AbortSignal): Promise<import("./types.js").EmailMarkResult>;
    folders(account: string | undefined, subscribed: boolean, signal?: AbortSignal, options?: {
        refresh?: boolean;
    }): Promise<EmailFoldersResult>;
    readInlineAttachment(ref: InlineAttachmentRef, byteLimit: number, signal?: AbortSignal): Promise<Buffer>;
    downloadAttachment(account: string | undefined, folder: string, uid: MessageRef, index: number, workspace?: string, signal?: AbortSignal, byteLimit?: number, expectedValidity?: number): Promise<import("./types.js").EmailAttachmentResult>;
    send(account: string | undefined, to: string, subject: string, text: string | undefined, cc: string | undefined, paths: string[] | undefined, signal?: AbortSignal, html?: string): Promise<EmailSendResult>;
    sendPrepared(account: string, to: string, subject: string, text: string, cc: string, attachments: Array<{
        filename: string;
        content: Buffer;
    }>, signal?: AbortSignal, reply?: ReplyReference, html?: string): Promise<EmailSendResult>;
    reply(account: string | undefined, folder: string, uid: MessageRef, mode: EmailReplyMode, text: string, to: string, cc: string | undefined, signal?: AbortSignal, options?: ReplyOptions): Promise<EmailReplyResult>;
    unseenUids(...args: Parameters<EmailPool['unseenUids']>): Promise<{
        account: string;
        folder: string;
        uidValidity: number;
        count: number;
        uids: number[];
    }>;
    fetchByUids(...args: Parameters<EmailPool['fetchByUids']>): Promise<import("./types.js").ListedMessage[]>;
    watchApi(account: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<import("./types.js").EmailWatchResult | undefined>;
    startIdleSweep(): void;
    dispose(): void;
}
