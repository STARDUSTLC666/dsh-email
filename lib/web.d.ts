import { oauthStorageMode } from './token-protection.js';
import { type EmailSettingsValue } from './settings.js';
import { type OAuthFlow, type EmailConfig, type ProviderPreset, type ServerPreset } from './config.js';
import { type OAuth2State } from './oauth2.js';
import type { EmailRuntime } from './runtime.js';
import { type AutodiscoverDependencies, type AutodiscoverResult } from './autodiscover.js';
import type { AccountCapability, AgentSendPolicy, EmailWatchResult } from './types.js';
import type { NetworkPreference, NetworkRecord } from './network.js';
/** Same-origin route the browser settings section talks to. */
export declare const SETTINGS_ROUTE = "/_dsh/dsh-email/settings";
export declare const SETTINGS_API_ROUTE = "/api/dsh-email/settings";
export declare const WHALE_API_ROUTE = "/api/dsh-email/whale";
/** Same-origin route serving the whale-girl courier image to the widget. */
export declare const WHALE_ASSET_ROUTE = "/_dsh/dsh-email/assets/whale";
export type WhaleMood = 'deliver' | 'happy' | 'check';
export declare function parseWhaleMood(rawUrl?: unknown): WhaleMood;
/**
 * One account as the settings page renders it: resolved connection parameters
 * plus whether a password exists. Passwords themselves never cross this
 * boundary — the card only needs to know if the field is filled.
 */
export interface AccountCardData {
    capability?: AccountCapability;
    networkStatus?: NetworkRecord;
    graphLoginUser?: string;
    network?: NetworkPreference;
    agentSendPolicy?: AgentSendPolicy;
    mailMode?: 'send-receive' | 'receive-only';
    proxyMode?: 'inherit' | 'direct' | 'custom';
    hasProxy?: boolean;
    receiveProtocol?: 'imap' | 'pop3';
    pop3?: Endpoint;
    name: string;
    /** undefined = 自定义服务器（无 provider 预设） */
    provider?: string;
    /** 预设自带的显示名；没有 label 时省略，前端回退显示 provider 名 */
    providerLabel?: string;
    user: string;
    hasPassword: boolean;
    sendTransport?: 'smtp' | 'graph';
    graphState?: 'none' | 'pending' | 'logged-in';
    /**
     * How this account authenticates. An `oauth2` card shows the device-code
     * login button instead of a 授权码, because Microsoft no longer accepts one.
     */
    authKind: 'oauth2' | 'password';
    /**
     * The `authKind` the account itself pins, when it pins one. `authKind` above
     * is the effective verdict (which pane the editor shows); this is whether the
     * user chose it, which is what the three-way selector has to render back —
     * without it「自动」and「显式密码」look identical and the escape hatch is
     * unreachable from the panel.
     */
    authKindDeclared?: 'oauth2' | 'password';
    /**
     * The application (client) id this account logs in through. Unlike a password
     * this is not a secret — a public-client id travels in every device-code
     * request — so the card carries the value itself and the editor can prefill
     * it. Omitted when the account names none, which means the built-in
     * registration below is the application that will be used.
     */
    clientId?: string;
    graphWrite?: boolean;
    legacyServerPreset?: boolean;
    oauthProvider?: 'google' | 'microsoft';
    /**
     * Effective Outlook method, its account-level choice, and the inherited default shown in the editor.
     */
    oauthFlow?: OAuthFlow;
    oauthFlowSetting?: OAuthFlow;
    oauthDefaultFlow?: OAuthFlow;
    oauthSharedClientId?: string;
    hasClientSecret?: boolean;
    /**
     * The application the login falls back to when the account names none: the
     * community registration the plugin ships. Carried on the card so the editor
     * can show which app the consent screen is about to name, instead of leaving
     * the user to guess — and so「no id of its own」stops looking like an error
     * that has to be fixed before a login can even start.
     */
    oauthDefaultClientId?: string;
    /** Display name for the From header, when the account sets one. */
    senderName?: string;
    /** Login user when it differs from the visible address (`user`). */
    authUser?: string;
    /** Whether a login password separate from `password` is stored. */
    hasAuthPassword?: boolean;
    /** Login state of an OAuth2 account: none / a device code in flight / logged in. */
    oauthState: OAuth2State;
    oauthStorage?: ReturnType<typeof oauthStorageMode>;
    /** The mailbox address the stored token belongs to (OAuth2 accounts only). */
    oauthUser?: string;
    imap: {
        host: string;
        port: number;
        secure: boolean;
    };
    smtp: {
        host: string;
        port: number;
        secure: boolean;
    };
    inboxFolder: string;
    saveSent?: boolean;
    sentFolder?: string;
    /** Exchange (EWS) accounts: the server address as stored and the pinned sign-in scheme. */
    ewsUrl?: string;
    ewsAuth?: 'ntlm' | 'basic';
    isDefault: boolean;
}
interface Endpoint {
    host: string;
    port: number;
    secure: boolean;
}
interface CardEndpointInput {
    host?: string;
    /** Null selects an embedded port or the protocol default. Omission leaves a stored port alone. */
    port?: number | null;
    secure?: boolean;
}
/** One account card as the editor sends it back; every field is optional. */
export interface AccountCardInput {
    graphLoginUser?: string;
    network?: NetworkPreference;
    agentSendPolicy?: AgentSendPolicy;
    mailMode?: 'send-receive' | 'receive-only';
    /** Empty clears the override; direct disables environment proxies; absent preserves it. */
    proxy?: string;
    receiveProtocol?: 'imap' | 'pop3';
    pop3?: CardEndpointInput;
    name?: string;
    /** Persisted account key before a UI rename. */
    originalName?: string;
    provider?: string;
    user?: string;
    /**
     * 授权码，三态契约：undefined = 本卡片没提供（保留 YAML 里已存的 password 键），
     * '' = 明确清除（用户在 UI 里清空了密码框），非空 = 写入（数字/布尔先转字符串）。
     * 卡片永远拿不到明文（snapshot 只给 hasPassword），所以「没提供」绝不能当成
     * 「删除」：那会让每一次无关的卡片保存都静默清掉用户已存的授权码。
     */
    password?: string | number | boolean;
    /**
     * OAuth2 应用（客户端）ID，三态契约与 password 相同：undefined = 本卡片没提供
     * （保留 YAML 里已存的 clientId 键），'' = 明确清除（回到内置的社区应用），非空 =
     * 写入。留空不等于不能用：内置注册就是默认值，这一栏是把默认值换成自己的应用。
     */
    clientId?: string;
    graphWrite?: boolean;
    clientSecret?: string;
    oauthProvider?: 'google' | 'microsoft';
    /**
     * Sign-in method, three states: undefined = this card says nothing (the
     * stored key is kept), an empty string inherits, and an explicit method overrides the global choice.
     */
    oauthFlow?: string;
    sendTransport?: 'smtp' | 'graph';
    /**
     * 发件显示名，三态契约同 clientId：undefined = 本卡片没提供（保留已存的
     * senderName 键），'' = 明确清除，非空 = 写入。只改收件人看到的名称，发件地址
     * 始终是 user。
     */
    senderName?: string;
    /**
     * 登录账号（IMAP/SMTP 认证用），三态契约同上：undefined = 保留，'' = 清除（回到
     * 用 user 登录），非空 = 写入。别名/中继场景下 user 是发件地址，它才是登录名。
     */
    authUser?: string;
    /**
     * 登录账号自己的密码，三态契约与 password 完全相同（undefined = 保留已存的值，
     * '' = 明确清除，非空 = 写入）。只有 authUser 与 user 不同、且密码也不一样时
     * 才需要。
     */
    authPassword?: string;
    /**
     * 认证方式覆盖，三态契约同上：undefined = 本卡片没提供（保留已存的 authKind 键），
     * '' = 明确恢复「自动」（删掉该键，回到按 provider/主机派生），非空 = 钉住。
     * 这是给仍能用应用密码连 Exchange Online 的租户（混合/本地部署、SMTP AUTH 未关）
     * 留的退路，没有它，这类账号升级后只会看到「尚未登录」且无处可改。
     */
    authKind?: string;
    inboxFolder?: string;
    saveSent?: boolean;
    sentFolder?: string;
    imap?: CardEndpointInput;
    smtp?: CardEndpointInput;
    /** Exchange (EWS) server address; three states like senderName. */
    ewsUrl?: string;
    /** Exchange sign-in scheme: '' or auto = automatic, ntlm, basic. */
    ewsAuth?: string;
}
/**
 * Verdict on the `Host` header: `undefined` to proceed, otherwise the reason to
 * refuse.
 *
 * The localhost gate on `socket.remoteAddress` proves where the packets came
 * from, not which name the browser believes it is talking to. A page the user
 * visits can point a domain at 127.0.0.1 (DNS rebinding); that request looks
 * same-origin to the browser, carries no `Origin`, and would make the snapshot
 * readable — and the snapshot carries `accountsYaml`, plaintext 授权码 included.
 * Requiring a localhost `Host` closes it.
 *
 * A request with no `Host` at all did not come from a browser (HTTP/1.0, curl,
 * the test harness), and the remote-address gate still applies to it.
 */
export declare function hostVerdict(host: unknown): string | undefined;
/**
 * Verdict on a state-changing POST: `undefined` to proceed, otherwise the status
 * and reason to refuse.
 *
 * Cross-origin writes are the hole the remote-address gate cannot see: a browser
 * page may POST here as a「simple request」(text/plain, no preflight) and change
 * settings or trigger a dial. Three independent checks close it:
 *
 * - `application/json` is not a simple-request content type, so a cross-origin
 *   caller is forced into a preflight, which this route never answers with
 *   `Access-Control-Allow-Origin`.
 * - `Origin`, when it names an http(s) page, must be a localhost origin. Other
 *   schemes are left to the next check: the host may load its UI through a
 *   custom protocol, and a hostile page cannot produce one.
 * - `Sec-Fetch-Site`, when present, must be `same-origin` (or `none`, a
 *   user-initiated navigation with no referrer). This is what catches an opaque
 *   `Origin: null` from a sandboxed iframe.
 *
 * Headers a non-browser client omits are not fabricatable by page script, so
 * their absence is allowed rather than treated as a rejection.
 */
export declare function postVerdict(headers: Record<string, unknown>): {
    status: number;
    message: string;
} | undefined;
export interface PolicyAuditEntry {
    readonly time: string;
    readonly actorKind: 'web';
    readonly accountId: string | null;
    readonly fromRevision: number;
    readonly toRevision: number | null;
    readonly changedFieldNames: readonly string[];
    readonly ruleCounts: Readonly<Record<string, number>>;
    readonly result: 'pending' | 'applied' | 'failed';
}
/** Resolving means the append is durable; fixtures may inject memory persistence. */
export type PolicyAuditWriter = (entry: Readonly<PolicyAuditEntry>) => Promise<void>;
export declare class EmailSettingsBackend {
    private readonly ctx;
    private readonly scope;
    private readonly rowConfig;
    private readonly apiFetch?;
    private readonly auditFile;
    private readonly auditWriter;
    private readonly injectedAudit;
    constructor(ctx: any, scope: any, rowConfig: EmailConfig, apiFetch?: typeof fetch | undefined, audit?: PolicyAuditWriter);
    private serializedSave;
    private publishSettings;
    /** Wired by apply(): the email_watch core; 'web' keeps its own cursor scope. */
    runtime?: Pick<EmailRuntime, 'capabilities' | 'capability' | 'resetCapability' | 'networkFacts'>;
    watchImpl?: (account: string, folder: string, limit: number, scope: string, signal?: AbortSignal) => Promise<EmailWatchResult>;
    /** Test/embedder seam for deterministic autodiscover fixtures; never settable by HTTP callers. */
    autodiscoverDeps?: AutodiscoverDependencies;
    private get namespace();
    private get currentConfig();
    private userSection;
    /** Effective config for the stored value (row + user-set fields only). */
    private effectiveStored;
    private configurationManagedAccounts;
    /** Keep polling independent of the editor, policy audit and global settings tree. */
    private notificationState;
    snapshot(): Promise<{
        writable: boolean;
        configurationManagedAccounts: string[];
        accounts: string[];
        accountsDetail: {
            error?: string | undefined;
            list: AccountCardData[];
            defaultAccount?: string | undefined;
        };
        presets: {
            custom: Record<string, ServerPreset>;
            error?: string;
            builtin: Record<string, ProviderPreset>;
        };
        whale: {
            url: string;
            skin: boolean;
            credit: string;
        };
        policyAudit?: {
            pending: number;
            observedRevision: any;
        } | undefined;
        settings: {
            value: EmailSettingsValue;
            revision: any;
            applies: any;
        };
    }>;
    private effectiveAccounts;
    save(value: EmailSettingsValue, expectedRevision: number): Promise<{
        writable: boolean;
        configurationManagedAccounts: string[];
        accounts: string[];
        accountsDetail: {
            error?: string | undefined;
            list: AccountCardData[];
            defaultAccount?: string | undefined;
        };
        presets: {
            custom: Record<string, ServerPreset>;
            error?: string;
            builtin: Record<string, ProviderPreset>;
        };
        whale: {
            url: string;
            skin: boolean;
            credit: string;
        };
        policyAudit?: {
            pending: number;
            observedRevision: any;
        } | undefined;
        settings: {
            value: EmailSettingsValue;
            revision: any;
            applies: any;
        };
    }>;
    private saveValue;
    /**
     * What each stored account signs in with (auth kind, issuer, method, client
     * id, mailbox). An account that does not resolve gets a marker of its own,
     * so becoming unresolvable also counts as a change.
     */
    private signInIdentities;
    saveRecipientRules(text: string, expectedRevision: number): Promise<{
        writable: boolean;
        configurationManagedAccounts: string[];
        accounts: string[];
        accountsDetail: {
            error?: string | undefined;
            list: AccountCardData[];
            defaultAccount?: string | undefined;
        };
        presets: {
            custom: Record<string, ServerPreset>;
            error?: string;
            builtin: Record<string, ProviderPreset>;
        };
        whale: {
            url: string;
            skin: boolean;
            credit: string;
        };
        policyAudit?: {
            pending: number;
            observedRevision: any;
        } | undefined;
        settings: {
            value: EmailSettingsValue;
            revision: any;
            applies: any;
        };
    }>;
    /**
     * Test one account (by name, defaulting to the draft's default account) over
     * a live IMAP login. Returns the endpoint it dialled so the panel can show
     * what was actually tried — including on failure.
     */
    test(value: EmailSettingsValue, accountName?: string): Promise<{
        ok: boolean;
        account: string;
        apiHost: string;
        message: string;
        protocol?: undefined;
        ewsUrl?: undefined;
        ms?: undefined;
        messages?: undefined;
        unread?: undefined;
        imapHost?: undefined;
        imapPort?: undefined;
    } | {
        ok: boolean;
        account: string;
        apiHost: "https://api.agentmail.to" | "https://api.agentmail.eu" | undefined;
        message: string;
        protocol?: undefined;
        ewsUrl?: undefined;
        ms?: undefined;
        messages?: undefined;
        unread?: undefined;
        imapHost?: undefined;
        imapPort?: undefined;
    } | {
        ok: boolean;
        account: string;
        protocol: string;
        ewsUrl: string;
        ms: number;
        messages: number;
        unread: number;
        message: string;
        apiHost?: undefined;
        imapHost?: undefined;
        imapPort?: undefined;
    } | {
        ok: boolean;
        account: string;
        protocol: string;
        imapHost: string;
        imapPort: number;
        ms: number;
        messages: number;
        message: string;
        apiHost?: undefined;
        ewsUrl?: undefined;
        unread?: undefined;
    } | {
        account: string;
        imapHost: string;
        imapPort: number;
        ok: boolean;
        ms: number;
        apiHost?: undefined;
        message?: undefined;
        protocol?: undefined;
        ewsUrl?: undefined;
        messages?: undefined;
        unread?: undefined;
    }>;
    /**
     * Resolve one named account of the *stored* settings — the same accounts the
     * tools and the card list see. A login is not a draft operation: the settings
     * page saves the card before it starts one, so the account being logged into
     * is by definition already persisted.
     */
    private oauthAccount;
    /** The live configuration of one OAuth2 account, or undefined once it is gone or no longer OAuth2. */
    private oauthCurrent;
    /**
     * Start (or report) the login of one OAuth2 account: the Microsoft device
     * code, the registered Microsoft browser login or the Google
     * browser login, whichever the account is configured for (`flow`).
     *
     * An account that already holds a token answers `already` — the card shows
     * 「已登录」and there is nothing to hand out. Otherwise `url` is the page to
     * open (the device-code page, or the authorization URL of a browser login),
     * `code` the device code to type there (device code only), and both
     * interval and expires_in are in seconds, the unit the page schedules its
     * polling with.
     */
    oauthLogin(name: unknown, force?: boolean, purpose?: string): Promise<Record<string, unknown>>;
    /**
     * One poll of an in-flight login.
     *
     * `pending` is the ordinary answer for as long as the user has not finished
     * in the browser, so it is reported as a state rather than an error: only a
     * refused or expired flow comes back as ok:false.
     */
    oauthPoll(name: unknown, purpose?: string): Promise<Record<string, unknown>>;
    /**
     * Finish a browser login (Microsoft or Google) from a callback
     * address the user pasted back. The settings page offers this when the
     * browser runs on another machine, where the loopback redirect (`localhost`
     * for Microsoft, `127.0.0.1` for Google) cannot reach this process.
     * `retryable` marks an input problem (wrong address, wrong state, no code):
     * the login is still waiting and the page keeps it.
     */
    oauthSubmit(name: unknown, callback: unknown): Promise<Record<string, unknown>>;
    responseJson(res: any, status: number, body: unknown): void;
    /** Only registered authenticated connection routes may use this transport. */
    fetch(request: Request, asset?: boolean): Promise<Response>;
    /**
     * Discover mail endpoints for an email address or domain without touching
     * any credentials, passwords, or OAuth tokens. Only the extracted domain
     * ever enters DNS or public HTTPS lookups.
     */
    autodiscover(input: unknown, allowOnlineLookup?: boolean, signal?: AbortSignal): Promise<{
        found: true;
        result: AutodiscoverResult;
    } | {
        found: false;
        domain: string;
    }>;
    handle(req: any, res: any, transport?: symbol, signal?: AbortSignal): Promise<void>;
    /** GET-only authenticated route serving the whale-girl courier image. */
    handleAsset(req: any, res: any, transport?: symbol): void;
}
/** Mount routes only on the host's authenticated connection service. */
export declare function installEmailSettingsWeb(ctx: any, backend: EmailSettingsBackend): void;
export {};
