import type { AgentSendPolicy, NormalizedRecipient } from './types.js';
export interface RecipientPolicy {
    skipApproval: boolean;
    addresses: string[];
    domains: string[];
    denyAddresses?: string[];
    denyDomains?: string[];
}
export interface RecipientMatch {
    field: 'to' | 'cc' | 'bcc';
    address: string;
    matched: boolean;
    blocked: boolean;
    rule: 'address' | 'domain' | '';
    value: string;
}
export declare class RecipientPolicyError extends Error {
    readonly code = "recipient-denied";
    constructor(addresses: string[]);
}
export declare function canonicalDomain(value: string): string;
export declare function canonicalAddress(value: string): string;
/** The public Nodemailer JSON transport compiles the same recipient envelope without delivery. */
export declare function normalizeEnvelope(to: string, cc?: string, bcc?: string): Promise<NormalizedRecipient[]>;
export declare function normalizeRecipients(to: string, cc?: string): Promise<Array<{
    field: 'to' | 'cc';
    address: string;
}>>;
export declare function parseRecipientPolicies(text?: string): Map<string, RecipientPolicy>;
export declare function serializeRecipientPolicies(policies: Map<string, RecipientPolicy>): string;
export declare function matchRecipients(to: string, cc: string, policy?: RecipientPolicy, bcc?: string): Promise<{
    rows: RecipientMatch[];
    allTrusted: boolean;
    skipsApproval: boolean;
    blocked: boolean;
}>;
export declare function assertRecipientsAllowed(rows: readonly NormalizedRecipient[], policy?: RecipientPolicy): void;
export declare function assertRecipientsAllowed(to: string, cc: string, policy?: RecipientPolicy): Promise<void>;
export declare function parseAgentSendPolicy(value: unknown): AgentSendPolicy;
export declare function evaluateAgentSendPolicy(rows: readonly NormalizedRecipient[], options?: {
    explicit?: AgentSendPolicy;
    legacySendApproval?: boolean;
    legacyPolicy?: RecipientPolicy;
    reply?: boolean;
    allowTrustedReply?: boolean;
    selfAddresses?: readonly string[];
}): {
    mode: AgentSendPolicy['mode'];
    effectiveSource: 'account' | 'legacy-unrestricted' | 'legacy-exact' | 'default';
    autonomous: boolean;
};
