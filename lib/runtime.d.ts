/** Live settings, account-pool ownership, and independent tool/web watch cursors. */
import { type EmailConfig, type ResolvedEmailSettings } from './config.js';
import { EmailService } from './mail-service.js';
import { type EmailSettingsValue } from './settings.js';
import type { EmailWatchResult } from './types.js';
import { DraftStore } from './draft-store.js';
import { OutgoingCoordinator } from './outgoing-coordinator.js';
import { createMailInvocationBroker } from './approval.js';
import { type NetworkRecord } from './network.js';
import type { AccountCapability } from './types.js';
export type EmailClient = Pick<EmailService, 'list' | 'read' | 'mark' | 'search' | 'send' | 'sendPrepared' | 'reply' | 'prepareReply' | 'replyOptions' | 'folders' | 'downloadAttachment' | 'readInlineAttachment' | 'unseenUids' | 'fetchByUids' | 'startIdleSweep' | 'dispose' | 'watchApi' | 'previewTrash' | 'moveMessages' | 'createFolder' | 'deleteFolder' | 'renameFolder' | 'purgeFolder' | 'previewFolderMutation'> & Partial<Pick<EmailService, 'bindOutgoing' | 'dispatchOutgoing'>>;
export interface EmailSettingsScope {
    get(): unknown;
    namespace?: string;
    config?: EmailConfig;
}
export interface EmailRuntimeContext {
    settings: {
        register?(namespace: string, schema: unknown, options: {
            base: Partial<EmailSettingsValue>;
            applies: 'live';
            validate(value: unknown): void;
        }): EmailSettingsScope;
        describe?(): Array<{
            ns: string;
            user?: Partial<EmailSettingsValue>;
        }>;
    };
    fiber?: {
        entry?: {
            options: {
                id: string;
            };
        };
    };
    effect(effect: () => () => void): unknown;
    logger?: {
        warn?(message: string): void;
    };
    get?: Parameters<typeof createMailInvocationBroker>[0]['get'];
}
export interface EmailRuntime {
    readonly store: DraftStore;
    readonly outgoing: OutgoingCoordinator;
    readonly broker: ReturnType<typeof createMailInvocationBroker>;
    identity(account: string): {
        accountIdentity: string;
        identityRevision: string;
    };
    policyRevision(account: string): string;
    capability(account: string): AccountCapability;
    capabilities?(): ReadonlyMap<string, AccountCapability>;
    observeCapability(account: string, identityRevision: string, direction: 'send' | 'receive', state: 'ready' | 'unavailable', reason?: string): void;
    resetCapability(account: string): void;
    networkFacts(account?: string): readonly NetworkRecord[];
    readonly settingsScope: EmailSettingsScope;
    getSettingsValue(): EmailSettingsValue;
    getEffectiveSettings(): ResolvedEmailSettings;
    /** Listing is the sole operation where an unconfigured profile is valid. */
    getMailboxSettings?(): ResolvedEmailSettings | undefined;
    getPool(): EmailClient;
    watch(account: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult>;
    dispose(): void;
}
/** Register live settings and own exactly one pool for their effective value. */
export declare function createEmailRuntime(ctx: EmailRuntimeContext, config: EmailConfig, createPool?: (settings: ResolvedEmailSettings) => EmailClient, options?: {
    store?: DraftStore;
}): EmailRuntime;
