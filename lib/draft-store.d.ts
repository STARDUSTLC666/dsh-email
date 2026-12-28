import type { EmailSendResult, GraphSubmissionReceipt } from './types.js';
export type DraftState = 'draft' | 'scheduled' | 'sending' | 'sent' | 'uncertain';
export interface DraftAttachment {
    id: string;
    path: string;
    filename: string;
    owned: boolean;
}
export interface EmailDraft {
    id: string;
    revision: number;
    account: string;
    to: string;
    cc: string;
    subject: string;
    text: string;
    bcc?: string;
    requestId?: string;
    html?: string;
    sendAt?: string;
    scheduleKey?: string;
    scheduledAttachments?: Record<string, string>;
    attachments: DraftAttachment[];
    state: DraftState;
    createdAt: string;
    updatedAt: string;
    attemptAt?: string;
    receipt?: EmailSendResult;
    error?: string;
    reply?: {
        uid: number | string;
        folder: string;
        uidValidity?: number;
        mode?: 'reply' | 'reply-all' | 'forward';
    };
}
export interface DraftFields {
    account: string;
    to: string;
    cc: string;
    bcc?: string;
    subject: string;
    text: string;
    html?: string;
    sendAt?: string;
}
export type OutgoingKey = Readonly<{
    accountIdentity: string;
    requestId: string;
}>;
export interface OutgoingReceipt {
    readonly messageId: string;
    readonly submission?: Readonly<GraphSubmissionReceipt>;
    readonly sentCopy?: Readonly<{
        status: 'saved' | 'exists' | 'failed';
    }>;
}
export type OutgoingCompletion = Readonly<{
    state: 'submitted';
    accepted: readonly string[];
    rejected: readonly string[];
    receipt: OutgoingReceipt;
    reason?: string;
}> | Readonly<{
    state: 'blocked' | 'failed';
    precommit: true;
    rejected?: readonly string[];
    reason?: string;
}> | Readonly<{
    state: 'uncertain';
    accepted?: readonly string[];
    rejected?: readonly string[];
    receipt?: OutgoingReceipt;
    reason?: string;
}>;
export interface OutgoingRecord extends OutgoingKey {
    readonly intentHash: string;
    readonly state: 'submitting' | 'blocked' | 'failed' | 'submitted' | 'uncertain';
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly terminalAt?: string;
    readonly accepted: readonly string[];
    readonly rejected: readonly string[];
    readonly receipt?: OutgoingReceipt;
    readonly reason?: string;
}
export type DraftBatchSkipReason = 'missing' | 'conflict' | 'busy';
export interface DraftBatchSkip {
    id: string;
    reason: DraftBatchSkipReason;
}
export interface DraftBatchRemoveResult {
    removed: string[];
    skipped: DraftBatchSkip[];
    removedScheduled: boolean;
}
export declare class DraftError extends Error {
    readonly code: string;
    constructor(message: string, code?: string);
}
export declare function draftFields(input: unknown): DraftFields;
/** Private, bounded local drafts. File locks protect separate DSH processes and atomic replacement preserves old data on failure. */
export declare class DraftStore {
    private readonly getLimit;
    readonly root: string;
    private readonly file;
    constructor(home?: string, getLimit?: () => unknown);
    get maxDrafts(): number;
    list(): Promise<EmailDraft[]>;
    private load;
    private write;
    private acquireLock;
    private withLock;
    private mutate;
    private outgoingLock;
    /** The document lock is held; the activity lock is always attempted without waiting. */
    private existingOutgoing;
    getOutgoing(input: OutgoingKey, signal?: AbortSignal): Promise<OutgoingRecord | undefined>;
    /** Persist the reservation before dispatch; hold the per-request activity lock through result persistence. */
    withOutgoingReservation(input: OutgoingKey, intentHash: string, submit: (signal: AbortSignal) => Promise<OutgoingCompletion>, signal?: AbortSignal): Promise<OutgoingRecord>;
    get(id: string): Promise<EmailDraft>;
    create(fields: DraftFields, attachments?: DraftAttachment[], signal?: AbortSignal, reply?: EmailDraft['reply']): Promise<EmailDraft>;
    change(id: string, expectedRevision: unknown, action: (draft: EmailDraft) => void, signal?: AbortSignal): Promise<EmailDraft>;
    remove(id: string, revision: unknown, signal?: AbortSignal): Promise<void>;
    removeMany(items: ReadonlyArray<{
        id: unknown;
        revision: unknown;
    }>, signal?: AbortSignal): Promise<DraftBatchRemoveResult>;
    removeOwnedFile(id: string, file: DraftAttachment): Promise<void>;
    sendLock<T>(id: string, action: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
    uploadPath(id: string, filename: string): {
        path: string;
        filename: string;
    };
}
