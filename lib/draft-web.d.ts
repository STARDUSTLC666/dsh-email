import { DraftStore, type EmailDraft } from './draft-store.js';
import type { EmailRuntime } from './runtime.js';
import type { EmailSettingsBackend } from './web.js';
import { type PolishReply } from './reply-polish.js';
export declare const EMAIL_DRAFT_ROUTE = "/api/dsh-email/drafts";
interface Options {
    store?: DraftStore;
    now?: () => number;
    polish?: PolishReply;
}
/** All mutations use the host's authenticated fetch carrier and an explicit UI action. */
export declare class EmailDraftBackend {
    private readonly runtime;
    private readonly settings;
    private readonly options;
    readonly store: DraftStore;
    private readonly plans;
    private scheduleTimer?;
    private scheduleController?;
    private scheduleWork?;
    private scheduleGeneration;
    private scheduleActive;
    private startupCutoff?;
    private readonly missedAtStartup;
    private scheduleError;
    private readonly scheduleGrants;
    private readonly webBroker;
    constructor(runtime: Pick<EmailRuntime, 'getEffectiveSettings' | 'getSettingsValue' | 'getPool'> & Partial<Pick<EmailRuntime, 'outgoing' | 'store'>>, settings: Pick<EmailSettingsBackend, 'snapshot' | 'saveRecipientRules'>, options?: Options);
    private coordinator;
    private raw;
    private prepared;
    private now;
    private prune;
    private invalidate;
    private attachmentCap;
    private connection;
    private safe;
    private bytes;
    private attachments;
    private attachmentSize;
    create(input: Record<string, unknown>, signal?: AbortSignal): Promise<EmailDraft>;
    private recover;
    action(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
    private queuePlan;
    /** Called only by the installed host tool hook; no JSON action can create this grant. */
    approveSchedule(exec: any, next: () => Promise<any>, approval: {
        request(input: any): Promise<string>;
    } | undefined): Promise<any>;
    executeSchedule(args: object, exec: any): Promise<unknown>;
    private sendPlan;
    runScheduled(signal?: AbortSignal): Promise<void>;
    private returnDueToDraft;
    private armSchedule;
    private schedulerPass;
    startScheduler(): Promise<void>;
    stopScheduler(): Promise<void>;
    private writeUpload;
    private upload;
    fetch(request: Request): Promise<Response>;
}
export declare function installEmailDrafts(ctx: any, backend: EmailDraftBackend): void;
export {};
