import { ImapFlow } from 'imapflow';
import { type FolderMutationSnapshot } from './imap-folders.js';
import { mkdir, open, stat, realpath, unlink } from 'node:fs/promises';
import { type ResolvedEmailConfig, type ResolvedEmailSettings } from './config.js';
export { redactCredentials } from './credential-redaction.js';
import { type ReplyOptions } from './reply-locale.js';
import { type OutgoingDispatch, type SendPermit } from './approval.js';
import type { OutgoingCompletion } from './draft-store.js';
import type { ReplyReference } from './mail-service.js';
import type { AddressEntry, EmailAttachmentMeta, EmailAttachmentResult, EmailFoldersResult, EmailListResult, EmailMarkAction, EmailMarkResult, EmailReadResult, EmailReplyMode, EmailReplyResult, EmailSearchResult, EmailSearchOptions, EmailSendResult, ListedMessage } from './types.js';
export declare class MailError extends Error {
    constructor(message: string);
}
export declare function messageOf(error: unknown, fallback: string): string;
/** The IMAP auth shape imapflow accepts: a password, or an OAuth2 access token. */
export interface ImapAuth {
    user: string;
    pass?: string;
    accessToken?: string;
}
/**
 * The SMTP auth shape nodemailer accepts. `type` is the literal union
 * nodemailer's typings model, not a loose string: anything wider makes the
 * whole transport options object fail to match and silently degrades the type.
 */
export type SmtpAuth = {
    user: string;
    pass: string;
} | {
    type: 'OAuth2';
    user: string;
    accessToken: string;
};
/**
 * The IMAP `auth` block for one account. Pure so the shape the library
 * receives is testable without a socket: an OAuth2 account authenticates with
 * `accessToken` (imapflow then runs AUTHENTICATE XOAUTH2) and a password
 * account with `pass`, exactly as before.
 */
export declare function imapAuthOf(cfg: Pick<ResolvedEmailConfig, 'authUser' | 'authPassword' | 'authKind'>, accessToken?: string): ImapAuth;
/**
 * Nodemailer consumes an OAuth2 token through accessToken, not pass.
 * Refresh remains owned by this plugin; no refresh credentials leave here.
 */
export declare function smtpAuthOf(cfg: Pick<ResolvedEmailConfig, 'authUser' | 'authPassword' | 'authKind'>, accessToken?: string): SmtpAuth;
/** The message an OAuth2 account gets when the mailbox has to be logged into again. */
export declare const OAUTH2_RELOGIN_MESSAGE = "\u90AE\u7BB1\u767B\u5F55\u5931\u8D25\uFF1A\u8BF7\u5230\u8BBE\u7F6E\u9875\u91CD\u65B0\u767B\u5F55\uFF08Microsoft \u8D26\u53F7\u4F7F\u7528\u8BBE\u5907\u7801\u767B\u5F55\uFF0C\u4E0D\u4F7F\u7528\u6388\u6743\u7801\uFF09";
/**
 * True for the errors both libraries report when the server rejects the
 * credentials. An expired access token is indistinguishable from a wrong
 * password at this level, so the connection retries once with a forced refresh
 * before it believes the token is really dead.
 */
export declare function looksLikeAuthFailure(error: unknown): boolean;
interface AttachmentPart {
    part: string;
    filename: string;
    contentType: string;
    size: number;
    contentId?: string;
}
/**
 * Map the index in the mailparser attachment list (what email_read showed the
 * model) onto a bodyStructure part. Real IMAP section ids are authoritative.
 * Legacy mailparser indexes need one-to-one name/type/size matching so duplicate
 * filenames cannot repeatedly select the first attachment.
 */
export declare function selectAttachmentPart(readAttachments: EmailAttachmentMeta[], parts: AttachmentPart[], index: number): AttachmentPart | undefined;
/** Case-insensitive match of a query against subject/from/body text. */
export declare function messageMatchesQuery(subject: string, fromText: string, body: string, query: string): boolean;
export interface OriginalDigest {
    from: AddressEntry[];
    to: AddressEntry[];
    cc: AddressEntry[];
    subject: string;
    date: string;
    text: string;
    /** Bare id without angle brackets, '' when absent. */
    messageId: string;
    /** Space-joined bare ids from the References header, '' when absent. */
    references: string;
}
export interface BuiltReply {
    to: string;
    cc?: string;
    subject: string;
    text: string;
    html?: string;
    inReplyTo?: string;
    references?: string;
}
/** Explicit Cc recipients are additional to those carried by reply-all. */
export declare function replyCc(reply: BuiltReply, extra?: string): string;
/** Pull Message-ID / References out of a raw RFC822 source (header section only). */
export declare function extractMessageIds(source: Buffer): {
    messageId: string;
    references: string;
};
/**
 * Compose the outgoing message for a reply/reply-all/forward. Pure so it can
 * be tested without a connection: recipients exclude the sending account,
 * subject prefixes never stack, the original text is quoted underneath.
 */
export declare function buildReplyMessage(original: OriginalDigest, mode: EmailReplyMode, selfAddress: string | readonly string[], text: string, forwardTo?: string, options?: ReplyOptions): BuiltReply;
/**
 * One mailbox pool for the whole plugin: pooled IMAP connections per account.
 */
export declare class EmailPool {
    private readonly settings;
    private observeSend?;
    private readonly imaps;
    private readonly smtps;
    private readonly sentCopyControllers;
    private readonly queues;
    private idleTimer;
    private disposed;
    /** Exchange (EWS) accounts submit the composed MIME through this hook instead of SMTP. */
    ewsSender?: (name: string, raw: Buffer, recheck: () => Promise<void>, signal?: AbortSignal) => Promise<{
        response: string;
    }>;
    constructor(settings: ResolvedEmailSettings, observeSend?: ((account: string, state: "ready" | "unavailable", reason?: string) => void) | undefined);
    account(name: string): ResolvedEmailConfig;
    resolveName(name?: string): string;
    /** Serialize operations per account: one IMAP connection serves one op at a time. */
    private enqueue;
    private readonly readCache;
    private readonly folderCache;
    /** UIDVALIDITY 变了以后同一 uid 可能指向另一封邮件，缓存键必须带上它。 */
    private uidValidityOf;
    /** Remember a parsed attachment index so email_attachment can skip the refetch. */
    private rememberRead;
    /**
     * The attachment index for one message: the cached one when email_read already
     * produced it, otherwise a fresh parse of the full source plus its bodyStructure.
     */
    private attachmentIndexOf;
    private recallRead;
    withImap<T>(accountName: string | undefined, folder: string | null, run: (client: ImapFlow) => Promise<T>, readOnly?: boolean, signal?: AbortSignal): Promise<T>;
    private selectImapRoute;
    private createImap;
    /**
     * Dial and authenticate one fresh IMAP connection.
     *
     * A password account connects once. An OAuth2 account connects with a fresh
     * access token and, when the server rejects it, refreshes once and tries
     * again: a token that expired between the freshness check and the dial is
     * indistinguishable from a wrong password at the socket, and guessing wrong
     * would send the user through a browser login for nothing.
     */
    private connectImap;
    /** The token store's own errors are already actionable; never dress them as IMAP failures. */
    private oauth2ErrorOf;
    private imapRun;
    private normalizeImapError;
    private evictImap;
    /** Reap IMAP connections idle for longer than idleTimeoutMs. */
    startIdleSweep(): void;
    dispose(): void;
    /**
     * Create an unpooled sender with its own socket. The socket callback exposes
     * only the public SMTP transport hook to the cancellation owner.
     */
    private transporter;
    /**
     * Give each send its own SMTP connection so cancellation can close that
     * operation without closing another send for the same account.
     *
     * An OAuth2 transporter carries a token that was minted when it was built,
     * so a rejection is retried once against a freshly built one (and a fresh
     * form of whatever stored token state exists). Password accounts keep the
     * single attempt they always had.
     */
    private sendMail;
    /**
     * Exchange accounts send the same MIME the SMTP path would, submitted
     * through EWS with SendAndSaveCopy, so the server files the Sent copy.
     */
    private sendThroughEws;
    private saveSentCopy;
    /**
     * Download one MIME part through imapflow's decode pipeline: transfer
     * encoding and charset are handled there, maxBytes caps what is fetched.
     */
    private downloadPartText;
    /**
     * The message body without its attachments. undefined when the structure has
     * no usable text part or the server refuses the part fetch, so the caller can
     * fall back to the full-source path for that one message.
     */
    private bodyTextFromParts;
    list(accountName: string | undefined, folder: string, limit: number, offset: number, unreadOnly: boolean, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailListResult>;
    /**
     * The uid index behind email_watch: SEARCH UNSEEN only, no envelopes and no
     * bodies. The caller decides which uids it actually needs to report.
     */
    unseenUids(accountName: string | undefined, folder: string, signal?: AbortSignal): Promise<{
        account: string;
        folder: string;
        uidValidity: number;
        count: number;
        uids: number[];
    }>;
    /** Fetch the envelopes for one uid batch: the rows email_watch will report. */
    fetchByUids(accountName: string | undefined, folder: string, uids: number[], signal?: AbortSignal, expectedValidity?: number): Promise<ListedMessage[]>;
    search(accountName: string | undefined, query: string, folder: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal, options?: EmailSearchOptions): Promise<EmailSearchResult>;
    private searchHeaders;
    /** Confirm the page and one lookahead match. Buffer only one candidate batch at a time. */
    private searchHits;
    /** Client-side scan of the tail of the mailbox, newest first. */
    private searchBodies;
    private fetchListed;
    read(accountName: string | undefined, uid: number, folder: string, signal?: AbortSignal, options?: {
        markRead?: boolean;
    }): Promise<EmailReadResult>;
    /**
     * 打开邮件即标记已读（普通邮件客户端的行为），可用 markReadOnOpen=false 关闭。
     *
     * 读正文本身仍然走只读打开的邮箱与 BODY.PEEK[]，所以这是唯一一次 STORE；它是
     * 尽力而为的：共享/只读邮箱拒绝写入、或邮件在两次命令之间被删除，都不能让已经
     * 读到的正文变成一次失败。
     */
    private afterOpen;
    previewTrash(accountName: string | undefined, folder: string, uids: number[], target?: string, signal?: AbortSignal): Promise<import("./types.js").EmailMovePreview>;
    moveMessages(accountName: string | undefined, folder: string, uids: number[], target: string, uidValidity: number, signal?: AbortSignal): Promise<import("./types.js").EmailMoveResult>;
    mark(accountName: string | undefined, folder: string, uid: number, action: EmailMarkAction, toFolder?: string, signal?: AbortSignal): Promise<EmailMarkResult>;
    previewFolderMutation(accountName: string | undefined, path: string, action: 'delete' | 'purge', signal?: AbortSignal): Promise<FolderMutationSnapshot>;
    purgeFolder(accountName: string | undefined, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal): Promise<{
        count: number;
    }>;
    createFolder(accountName: string | undefined, path: string, signal?: AbortSignal): Promise<void>;
    deleteFolder(accountName: string | undefined, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal): Promise<void>;
    renameFolder(accountName: string | undefined, path: string, newPath: string, signal?: AbortSignal): Promise<void>;
    folders(accountName: string | undefined, subscribedOnly: boolean, signal?: AbortSignal, options?: {
        refresh?: boolean;
    }): Promise<EmailFoldersResult>;
    private attachmentLimit;
    private downloadPart;
    /** Read the MIME section selected by the server-issued CID ticket. */
    readInlineAttachment(account: string, folder: string, uid: number, attachment: EmailAttachmentMeta, expectedValidity: number | undefined, byteLimit: number, signal?: AbortSignal): Promise<Buffer>;
    downloadAttachment(accountName: string | undefined, folder: string, uid: number, index: number, workspaceHint?: string, signal?: AbortSignal, byteLimit?: number, expectedValidity?: number): Promise<EmailAttachmentResult>;
    send(accountName: string | undefined, to: string, subject: string, text: string | undefined, cc: string | undefined, attachmentPaths: string[] | undefined, signal?: AbortSignal, html?: string): Promise<EmailSendResult>;
    /** Send the attachment bytes the human reviewed, without re-reading mutable paths. */
    /** Consume the exact coordinator permit at the transport boundary; compose only immutable bytes. */
    dispatchOutgoing(name: string, dispatch: OutgoingDispatch, permit: SendPermit, signal?: AbortSignal, transportOriginal?: (reply: ReplyReference) => Promise<OriginalDigest>, freshReceipt?: (receipt: EmailSendResult & {
        requestId: string;
    }) => void): Promise<OutgoingCompletion>;
    sendPrepared(accountName: string, to: string, subject: string, text: string, cc: string, attachments: Array<{
        filename: string;
        content: Buffer;
    }>, signal?: AbortSignal, reply?: {
        uid: number;
        folder: string;
        uidValidity?: number;
        mode?: EmailReplyMode;
    }, pop3Thread?: Pick<BuiltReply, 'inReplyTo' | 'references'>, html?: string): Promise<EmailSendResult>;
    reply(accountName: string | undefined, folder: string, uid: number, mode: EmailReplyMode, text: string, forwardTo: string, cc: string | undefined, signal?: AbortSignal, options?: ReplyOptions): Promise<EmailReplyResult>;
}
/** Stat every attachment path up front; total size must stay under the cap. */
export declare function validateAttachmentPaths(paths: string[], maxBytes: number, signal?: AbortSignal): Promise<Array<{
    path: string;
}>>;
/** Filesystem boundary shared by IMAP, API and POP3 download adapters. */
export interface DownloadWriterIO {
    open: typeof open;
    stat: typeof stat;
    realpath: typeof realpath;
    mkdir: typeof mkdir;
    unlink: typeof unlink;
}
/** Node detects directory/file replacement around the exclusive write; it is not kernel isolation. */
export declare function writeDownloadedAttachment(directory: string, filename: string, bytes: Buffer, signal?: AbortSignal, io?: DownloadWriterIO): Promise<string>;
