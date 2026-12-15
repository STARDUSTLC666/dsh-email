import type { ResolvedEmailConfig, ResolvedEmailSettings } from './config.js';
import { createScopedFileReader } from './file-access.js';
import { type ConfirmedReview, type MailInvocation, type MailInvocationPlan, type OutgoingDispatch, type OutgoingMailSnapshot, type PreparedMail, type SendPermit } from './approval.js';
import type { DraftStore, OutgoingCompletion } from './draft-store.js';
import type { AccountCapability, SendIntent, SendOutcome } from './types.js';
export type { ConfirmedReview, MailInvocation, OutgoingDispatch, OutgoingMailSnapshot, PreparedMail, SendPermit };
export type OutgoingInput = Omit<SendIntent, 'requestId'> & {
    requestId?: string;
};
export interface OutgoingIdentity {
    readonly accountIdentity: string;
    readonly identityRevision: string;
}
export type OutgoingTransport = (dispatch: OutgoingDispatch, permit: SendPermit, signal?: AbortSignal) => Promise<OutgoingCompletion>;
export interface OutgoingDependencies {
    store: Pick<DraftStore, 'withOutgoingReservation' | 'getOutgoing'>;
    settings(): ResolvedEmailSettings;
    identity(account: string, config: ResolvedEmailConfig): OutgoingIdentity;
    policyRevision(account: string, settings: ResolvedEmailSettings): string;
    capability(account: string, identityRevision: string): AccountCapability;
    /** Reply adapters resolve the actual final envelope without replacing the original raw argument object. File roles stay raw-bound. */
    resolveIntent?(raw: object): OutgoingInput | Promise<OutgoingInput>;
    reader?: ReturnType<typeof createScopedFileReader>;
    dispatch: OutgoingTransport;
}
export declare function assertAccountCanSend(account: string, capability: AccountCapability): void;
/** Trusted sink adapter. Service layers forward opaque dispatch + permit; only the final sink obtains bytes. */
export declare function createOutgoingTransport(send: (message: OutgoingMailSnapshot, signal?: AbortSignal) => Promise<OutgoingCompletion>): OutgoingTransport;
export declare class OutgoingCoordinator {
    private readonly dependencies;
    private readonly reader;
    constructor(dependencies: OutgoingDependencies);
    private current;
    /** Gate-time metadata only; no file bytes are read here. */
    plan(raw: object, workspace?: string): Promise<MailInvocationPlan>;
    prepare(raw: object, context: MailInvocation, signal?: AbortSignal): Promise<PreparedMail>;
    authorize(mail: PreparedMail, context: MailInvocation, review?: ConfirmedReview): Promise<SendPermit>;
    private finalGuard;
    submit(mail: PreparedMail, permit: SendPermit, signal?: AbortSignal): Promise<SendOutcome>;
    status(requestId: string, context: MailInvocation): Promise<SendOutcome | undefined>;
}
