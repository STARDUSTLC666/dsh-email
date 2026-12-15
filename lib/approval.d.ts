/** Outgoing-mail approval is independent of tool execution. */
import { type Stats } from 'node:fs';
import type { EmailRuntime } from './runtime.js';
import type { EmailService } from './mail-service.js';
import { type FolderMutationSnapshot } from './imap-folders.js';
type Runtime = Pick<EmailRuntime, 'getSettingsValue' | 'getEffectiveSettings'> & Partial<Pick<EmailRuntime, 'getPool'>>;
type PreparedReply = Awaited<ReturnType<EmailService['prepareReply']>>;
interface FolderAuthorization {
    account: string;
    path: string;
    newName?: string;
    snapshot?: FolderMutationSnapshot;
    stamp: string;
    expires: number;
}
export declare function takeFolderAuthorization(args: unknown, runtime: Pick<EmailRuntime, 'getEffectiveSettings'>): FolderAuthorization;
/** The official pipeline passes the same frozen argument object to gate and body. */
export declare function takeReplyAuthorization(args: unknown, runtime: Runtime): PreparedReply | undefined;
type ApprovalDecision = {
    kind: 'allow';
} | {
    kind: 'deny';
    reason: string;
} | {
    kind: 'ask';
    reason?: string;
};
interface PendingExecution {
    name: string;
    arguments?: unknown;
    agent?: unknown;
    callId?: string;
    signal?: AbortSignal;
}
interface ApprovalContext {
    on(event: 'tools/pre-execute', listener: (exec: PendingExecution, next: () => Promise<ApprovalDecision>) => Promise<ApprovalDecision>, options: {
        prepend: boolean;
    }): unknown;
    get(name: 'approval'): {
        request(input: {
            agent?: unknown;
            toolName: string;
            callId?: string;
            reason: string;
            signal?: AbortSignal;
        }): Promise<string>;
    } | undefined;
}
declare const mailInvocationBrand: unique symbol;
declare const sendPermitBrand: unique symbol;
export type MailInvocation = Readonly<{
    [mailInvocationBrand]: true;
}>;
export type SendPermit = Readonly<{
    [sendPermitBrand]: true;
}>;
export interface MailInvocationPlan {
    intent: object;
    /** Separate from the original frozen tool arguments. An explicit raw UUID wins. */
    requestId?: string;
    /** Trusted adapter's resolved envelope/body plan; never a caller grant. */
    contentRevision?: string;
    /** Trusted resolved metadata, rechecked with the rest of the plan. */
    approvalReason?: string;
    account: string;
    identityRevision: string;
    policyRevision: string;
    paths: readonly string[];
    workspace?: string;
    allowedDirectories: readonly string[];
    transport?: string;
    autonomous?: boolean;
    strategy?: string;
}
export interface MailInvocationRoot {
    readonly path: string;
    readonly resolved: string;
    readonly identity: Stats;
}
export interface MailInvocationBinding {
    readonly intent: object;
    readonly requestId: string;
    readonly contentRevision?: string;
    readonly approvalReason?: string;
    readonly account: string;
    readonly identityRevision: string;
    readonly policyRevision: string;
    readonly paths: readonly string[];
    readonly workspace?: string;
    readonly allowedDirectories: readonly string[];
    readonly transport?: string;
    readonly autonomous: boolean;
    readonly strategy: string;
    readonly roots: readonly MailInvocationRoot[];
}
interface BrokerExecution {
    name: string;
    arguments?: unknown;
    agent?: unknown;
    callId?: string;
    signal?: AbortSignal;
}
interface InvocationHost {
    get(name: 'approval'): {
        request(input: {
            agent?: unknown;
            toolName: string;
            callId?: string;
            reason: string;
            signal?: AbortSignal;
        }): Promise<string>;
    } | undefined;
}
/** Host approval is necessary but never sufficient: the downstream host chain must allow before minting. */
export declare function createMailInvocationBroker(host: InvocationHost, resolvePlan: (exec: BrokerExecution) => Promise<MailInvocationPlan> | MailInvocationPlan): {
    run(exec: BrokerExecution, next: () => Promise<ApprovalDecision>): Promise<ApprovalDecision>;
    take(intent: unknown): MailInvocation;
};
/** Validate the opaque invocation against its original execution and current account/policy/path plan. */
export declare function inspectMailInvocation(context: unknown): Promise<MailInvocationBinding>;
/** Bind authenticated reader snapshots to one short-lived, single-use send permit. */
export declare function bindSendPermit(context: unknown, files: unknown): Promise<SendPermit>;
export declare function takeSendPermit(permit: unknown, context: unknown): Promise<Readonly<{
    account: string;
    requestId: string;
    identityRevision: string;
    policyRevision: string;
    paths: readonly string[];
    files: readonly import("./file-access.js").FileSnapshot[];
}>>;
declare const preparedMailBrand: unique symbol;
declare const confirmedReviewBrand: unique symbol;
declare const outgoingDispatchBrand: unique symbol;
export type PreparedMail = Readonly<{
    [preparedMailBrand]: true;
}>;
export type ConfirmedReview = Readonly<{
    [confirmedReviewBrand]: true;
}>;
export type OutgoingDispatch = Readonly<{
    [outgoingDispatchBrand]: true;
}>;
export interface MailCarrier {
    readonly carrier: object;
    readonly session: object;
}
export interface OutgoingMailSnapshot {
    readonly account: string;
    readonly accountIdentity: string;
    readonly requestId: string;
    readonly identityRevision: string;
    readonly policyRevision: string;
    readonly intentHash: string;
    readonly envelope: readonly import('./types.js').NormalizedRecipient[];
    readonly subject: string;
    readonly text: string;
    readonly html?: string;
    readonly reply?: import('./mail-service.js').ReplyReference;
    readonly attachments: readonly import('./file-access.js').FileSnapshot[];
}
interface PreparedMailData {
    context: MailInvocation;
    snapshot: OutgoingMailSnapshot;
    files: unknown;
}
/** Task 5 calls this factory only from its authenticated request continuation. */
export declare function createWebMailInvocationBroker(resolvePlan: (exec: BrokerExecution) => Promise<MailInvocationPlan> | MailInvocationPlan, currentCarrier: () => MailCarrier | undefined): {
    preview(mail: PreparedMail, context: MailInvocation): Promise<{
        review: ConfirmedReview;
        nonce: string;
    }>;
    confirm(review: ConfirmedReview, context: MailInvocation, nonce: string): Promise<ConfirmedReview>;
    run(exec: BrokerExecution, next: () => Promise<ApprovalDecision>): Promise<ApprovalDecision>;
    take(intent: unknown): MailInvocation;
};
/** validate must re-read the confirmed scheduled record under its existing lock. JSON keys grant nothing. */
export declare function createScheduleMailInvocationBroker(resolvePlan: (exec: BrokerExecution) => Promise<MailInvocationPlan> | MailInvocationPlan, validate: (exec: BrokerExecution) => Promise<boolean> | boolean): {
    run(exec: BrokerExecution, next: () => Promise<ApprovalDecision>): Promise<ApprovalDecision>;
    take(intent: unknown): MailInvocation;
};
/** Internal mail bridge. The batch must originate in ScopedFileReader for the identical invocation. */
export declare function bindPreparedMail(context: MailInvocation, contents: Omit<OutgoingMailSnapshot, 'attachments'>, files: unknown, attachmentCount: number): Promise<PreparedMail>;
/** Package-internal inspection; opaque objects and private Buffer copies remain identity-bound. */
export declare function inspectPreparedMail(mail: PreparedMail, context?: MailInvocation): Promise<Readonly<PreparedMailData>>;
/** Package-internal original snapshot lookup. It grants no send; submit still needs its exact unclaimed permit. */
export declare function readPreparedMail(mail: PreparedMail): Readonly<PreparedMailData>;
export declare function bindPreparedSendPermit(mail: PreparedMail, context: MailInvocation, review?: ConfirmedReview): Promise<SendPermit>;
/** Claim the local permit once even when the durable ledger returns an existing result. */
export declare function claimOutgoingSendPermit(mail: PreparedMail, permit: SendPermit): () => void;
/** Arm once inside the durable reservation; only the exact final dispatch may consume the permit. */
export declare function armOutgoingSendPermit(mail: PreparedMail, permit: SendPermit, guard: (signal?: AbortSignal) => Promise<void>): Promise<{
    dispatch: OutgoingDispatch;
    consumed: () => boolean;
    revoke: () => void;
}>;
export declare function isMailPrecommitError(error: unknown): error is Error & {
    code: string;
};
/** Final SMTP/API sink MUST call this before network bytes, forwarding this exact dispatch and permit through every service layer. */
export declare function takeOutgoingSendPermit(permit: SendPermit, dispatch: OutgoingDispatch, signal?: AbortSignal, retainGuard?: (guard: () => Promise<void>) => void): Promise<OutgoingMailSnapshot>;
/** Confirmation metadata from the resolved plan; file contents stay unread. */
export declare function describeMailApproval(account: string, input: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    textFile?: string;
    htmlFile?: string;
    attachments: readonly string[];
    reply?: {
        mode?: string;
    };
}, workspace?: string): string;
export declare function installSendApproval(ctx: ApprovalContext, runtime: Runtime): void;
export {};
