export type RecipientField = 'to' | 'cc' | 'bcc';
export type AgentSendMode = 'approval' | 'exact-address' | 'self-only';
export interface AgentSendPolicy {
    mode: AgentSendMode;
    addresses?: readonly string[];
}
export interface NormalizedRecipient {
    field: RecipientField;
    address: string;
    name?: string;
}
export interface SendIntent {
    requestId: string;
    account?: string;
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    text?: string;
    html?: string;
    textFile?: string;
    htmlFile?: string;
    attachments?: readonly string[];
    attachmentNames?: readonly string[];
    reply?: import('./mail-service.js').ReplyReference;
}
export interface SendOutcome {
    requestId: string;
    account: string;
    state: 'blocked' | 'failed' | 'submitting' | 'submitted' | 'uncertain';
    accepted: readonly string[];
    rejected: readonly string[];
    receipt?: EmailSendResult;
    reason?: string;
}
export interface AccountCapability {
    identityRevision: string;
    receive: {
        state: 'unknown' | 'ready' | 'disabled' | 'unavailable';
        checkedAt?: string;
        reason?: string;
    };
    send: {
        state: 'unknown' | 'ready' | 'receive-only' | 'unavailable';
        checkedAt?: string;
        reason?: string;
        source: 'config' | 'observed';
    };
    bcc: 'supported' | 'unsupported' | 'unknown';
}
export interface FileSnapshot {
    filename: string;
    content: Buffer;
    sha256: string;
    size: number;
}
export interface FileReadPolicy {
    workspace?: string;
    allowedDirectories: readonly string[];
    maxBytes: number;
    maxFiles: number;
}
/** One address entry as IMAP/MIME expose it. */
export interface AddressEntry {
    name?: string;
    address?: string;
}
/** One listed message: everything cheap to fetch without the body. */
export interface ListedMessage {
    /** POP3 does not expose server read/star flags. */
    flagsSupported?: boolean;
    uid: number | string;
    /** ISO 8601 string, or '' when unknown. */
    date: string;
    from: AddressEntry[];
    subject: string;
    seen: boolean;
    flagged: boolean;
    size: number;
    hasAttachments: boolean;
}
/** One attachment of a read message (metadata only). */
export interface EmailAttachmentMeta {
    filename: string;
    contentType: string;
    size: number;
    /** IMAP body part identifier used by email_attachment. */
    part: string;
    contentId?: string;
}
/** Internal attachment identity captured when the mailbox reader opens a message. */
export interface InlineAttachmentRef {
    account: string;
    folder: string;
    uid: number | string;
    uidValidity?: number;
    index: number;
    attachment: EmailAttachmentMeta;
}
/** Inert, allowlisted email content. Only the mailbox backend resolves images. */
export type EmailContentNode = string | {
    tag: string;
    children?: EmailContentNode[];
    href?: string;
    image?: number;
    span?: number;
    style?: Record<string, string>;
};
export interface EmailRichBody {
    nodes: EmailContentNode[];
    images: {
        kind: 'inline' | 'remote';
        alt: string;
        source: string;
        attachment?: number;
    }[];
    limited: boolean;
}
/** One fully read message body. */
export interface ReadMessageBody {
    date: string;
    from: AddressEntry[];
    to: AddressEntry[];
    cc: AddressEntry[];
    subject: string;
    /** Plain-text body; HTML mail is converted. Truncated at maxBodyChars. */
    text: string;
    attachments: EmailAttachmentMeta[];
    truncated: boolean;
    rich?: EmailRichBody;
}
export interface EmailMovePreview {
    account: string;
    folder: string;
    target: string;
    /** 0 for Exchange, whose item ids do not depend on a folder version. */
    uidValidity: number;
    messages: {
        uid: number | string;
        subject: string;
    }[];
}
export interface EmailMoveResult {
    count: number;
    /** Present when every moved message's new id is known, which is what an undo needs. */
    destinationUids?: Array<number | string>;
    destinationValidity?: number;
}
export interface EmailListResult {
    transport?: 'pop3';
    headerScan?: EmailHeaderScan;
    countExact?: boolean;
    hasMore?: boolean;
    order?: 'relevance';
    account: string;
    count: number;
    folder: string;
    /** The mailbox's UIDVALIDITY; 0 when the server did not report one. */
    uidValidity: number;
    messages: ListedMessage[];
}
export interface EmailReadResult extends ReadMessageBody {
    account: string;
    uid: number | string;
    folder: string;
    uidValidity?: number;
    /** Server-side \Seen (IMAP) / label (AgentMail) state seen while reading; undefined when unknown (POP3). */
    seen?: boolean;
    /** True when this read set the message to seen, i.e. the open changed server state. */
    markedRead?: boolean;
}
export interface EmailSearchOptions {
    /** Local header window; independent of result offset and bodySearchLimit. */
    headerScanLimit?: number;
    headerScanOffset?: number;
}
export interface EmailHeaderScan {
    mailboxTotal: number;
    scanned: number;
    matched: number;
    scanOffset: number;
    scanLimit: number;
    complete: boolean;
    nextScanOffset?: number;
}
export interface EmailSearchResult {
    countExact?: boolean;
    hasMore?: boolean;
    order?: 'relevance';
    account: string;
    query: string;
    /** Server candidates, local header-window matches, or body-fallback page rows; inspect searchSource and coverage. */
    count: number;
    folder: string;
    /** How many newest matches the caller skipped (0 on the first page). */
    offset: number;
    messages: ListedMessage[];
    /** Local scans cannot claim a full mailbox/body match total. */
    countKind?: 'scanned';
    /** Header rows actually scanned, or the configured body window for legacy renderers. */
    scannedLimit?: number;
    searchSource?: 'server' | 'local-headers' | 'local-body' | 'api';
    serverMatchCount?: number;
    serverSearchFailed?: boolean;
    headerScan?: EmailHeaderScan;
    bodyScan?: {
        scanned: number;
        scanLimit: number;
    };
}
/** Graph accepts a request as a whole; it provides no per-recipient SMTP acceptance. */
export interface GraphSubmissionReceipt {
    transport: 'graph';
    status: 202;
    recipients?: readonly string[];
    requestId?: string;
    clientRequestId?: string;
    date?: string;
}
export interface EmailSendResult {
    requestId?: string;
    state?: SendOutcome['state'];
    reason?: string;
    account: string;
    messageId: string;
    accepted: string[];
    rejected: string[];
    response: string;
    submission?: GraphSubmissionReceipt;
    /** SMTP success is final even when storing the optional Sent copy fails. Never resend to retry this step. */
    sentCopy?: {
        status: 'saved' | 'exists' | 'failed';
        folder?: string;
        error?: string;
    };
}
export interface EmailFolderRow {
    name: string;
    path: string;
    specialUse: string;
    subscribed: boolean;
    /** Hierarchy delimiter reported by LIST; '/' when the server gives none. */
    delimiter: string;
    /** Full parent path reported by LIST; '' for top-level folders. */
    parentPath: string;
    /** Unread messages reported by STATUS; omitted when the server cannot report it. */
    unseen?: number;
}
export interface EmailFoldersResult {
    account: string;
    folders: EmailFolderRow[];
}
export interface EmailAttachmentResult {
    account: string;
    uid: number | string;
    filename: string;
    contentType: string;
    size: number;
    /** Absolute path the attachment was written to. */
    path: string;
}
/** Every tool accepts an optional account selector. */
export interface AccountArg {
    account?: string;
}
export interface EmailListArgs extends AccountArg {
    folder?: string;
    limit?: number;
    offset?: number;
    unreadOnly?: boolean;
    since?: string;
    until?: string;
}
export interface EmailReadArgs extends AccountArg {
    uid: number | string;
    folder?: string;
    /** false: read without marking the message read; true or omitted: the markReadOnOpen setting decides. */
    markRead?: boolean;
}
export interface EmailSearchArgs extends AccountArg {
    query: string;
    folder?: string;
    limit?: number;
    offset?: number;
    since?: string;
    until?: string;
    headerScanLimit?: number;
    headerScanOffset?: number;
}
export interface EmailSendArgs extends AccountArg {
    bcc?: string;
    requestId?: string;
    to: string;
    subject: string;
    text?: string;
    html?: string;
    /** Path to a file holding the plain-text body; `text` wins when both are given. */
    textFile?: string;
    /** Path to a file holding the HTML body; `html` wins when both are given. */
    htmlFile?: string;
    cc?: string;
    /** Absolute paths (or paths relative to the dsh process cwd) to attach. */
    attachments?: string[];
}
export interface EmailFoldersArgs extends AccountArg {
    subscribedOnly?: boolean;
}
export interface EmailAttachmentArgs extends AccountArg {
    uid: number | string;
    /** 0-based index into the attachments of email_read. Default 0. */
    index?: number;
    folder?: string;
}
export interface EmailWatchArgs extends AccountArg {
    folder?: string;
    /** Max number of new messages to return per call, default 20. */
    limit?: number;
}
export type EmailMarkAction = 'read' | 'unread' | 'star' | 'unstar' | 'move';
export interface EmailMarkArgs extends AccountArg {
    uid: number | string;
    action: EmailMarkAction;
    /** Target folder path; only used (and required) when action is 'move'. */
    toFolder?: string;
    folder?: string;
}
export type EmailFolderAction = 'create' | 'rename' | 'delete' | 'purge';
export interface EmailFolderArgs extends AccountArg {
    /** Folder path to operate on; for 'create' the new folder path, for 'rename' the current path. */
    path: string;
    /** Target name for 'rename' action. */
    newName?: string;
}
export interface EmailFolderResult {
    account: string;
    action: EmailFolderAction;
    path: string;
    newName?: string;
    /** Number of messages deleted or purged. */
    count?: number;
}
export interface EmailMarkResult {
    account: string;
    uid: number | string;
    folder: string;
    action: EmailMarkAction;
    seen: boolean;
    flagged: boolean;
    /** Set after a successful move: the destination folder path. */
    movedTo?: string;
    /** Set after a successful move: uid in the destination when the server reports it (a string for Exchange). */
    movedUid?: number | string;
}
export type EmailReplyMode = 'reply' | 'reply-all' | 'forward';
export interface EmailReplyArgs extends AccountArg {
    bcc?: string;
    requestId?: string;
    uid: number | string;
    /** The new text to write; the original is quoted below it automatically. */
    text?: string;
    html?: string;
    locale?: string;
    timeZone?: string;
    mode?: EmailReplyMode;
    /** Recipient(s) for mode=forward, comma-separated. */
    to?: string;
    cc?: string;
    folder?: string;
}
export interface EmailReplyResult {
    requestId?: string;
    state?: SendOutcome['state'];
    reason?: string;
    account: string;
    mode: EmailReplyMode;
    /** uid of the original message that was answered/forwarded. */
    originalUid: number | string;
    messageId: string;
    accepted: string[];
    rejected: string[];
    response: string;
    submission?: GraphSubmissionReceipt;
    sentCopy?: EmailSendResult['sentCopy'];
    to: string[];
    cc?: string;
    subject: string;
}
export interface EmailWatchResult {
    transport?: 'pop3';
    totalUnreadExact?: boolean;
    account: string;
    folder: string;
    /** True on the first call for this account+folder: it sets the baseline. */
    firstRun: boolean;
    /** Unread messages never reported before (empty on firstRun). */
    newCount: number;
    messages: ListedMessage[];
    /** True when a server-side UIDVALIDITY change forced a fresh baseline. */
    reset?: boolean;
    /** Total unread in the folder right now. */
    totalUnread: number;
}
