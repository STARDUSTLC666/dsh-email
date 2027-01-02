import type { AgentSendPolicy } from './types.js';
import { type RecipientPolicy } from './recipient-policy.js';
import { type ProviderName } from './providers.js';
import type { NetworkInput, NetworkPreference } from './network.js';
export { PROVIDER_PRESETS, PROVIDER_NAMES, POP3_PRESETS, OUTLOOK_PROVIDER, OUTLOOK_IMAP_HOST } from './providers.js';
export type { ProviderName, ProviderPreset } from './providers.js';
/** The 9 built-in provider ids. A `provider` may also name a custom preset. */
/**
 * A provider id as an account stores it: one of the built-in names, or the name
 * of a custom `serverPresets` entry. The union keeps autocomplete for the
 * built-ins while admitting a preset name the schema cannot know in advance.
 */
export type ProviderRef = ProviderName | (string & {});
/**
 * The provider that authenticates with OAuth2 instead of a password.
 *
 * Microsoft retired basic authentication for Exchange Online, so `outlook` is
 * not a password provider with different endpoints — it is the same endpoints
 * (imap/smtp.office365.com, straight out of PROVIDER_PRESETS) behind a
 * completely different authentication scheme. `authKind` below is that fact.
 */
/** The Exchange Online IMAP host. Any account dialling it is an OAuth2 account. */
/**
 * The built-in client id for the device-code flow: a community registration.
 *
 * Requiring every Outlook user to register an application of their own puts a
 * setup wall in front of the one provider where OAuth2 cannot be avoided, so
 * the plugin ships one. The id below is the public-client registration
 * contributed by gurio-wine (PR #13) and used with their permission; the README
 * credits them and states the two things that follow from using somebody
 * else's application: the consent screen names *their* app, and the sign-in
 * logs land in *their* tenant along with the user's UPN.
 *
 * An account that wants neither — an enterprise that refuses third-party apps,
 * or a day when this registration is gone — sets its own `clientId` (a free
 * Entra public-client registration) and that value wins over this constant.
 * The settings card shows which application is in effect either way, so nobody
 * consents to an app they were not told about.
 *
 * Replacing this constant is the whole change a maintainer makes to ship the
 * project's own application instead. Tokens are bound to the id that issued
 * them, so such a release asks every built-in account to log in one more time.
 */
export declare const OUTLOOK_OAUTH2_CLIENT_ID = "15dcd5aa-00dd-487f-82d7-1d2b2c299e14";
/**
 * How an account proves who it is. `password` covers every existing provider
 * (an app password / 授权码) and is the default, so nothing about them changes.
 */
export type AuthKind = 'oauth2' | 'password';
/** Outlook supports a device code or a browser login with an explicitly configured desktop app. */
export type OAuthFlow = 'device' | 'browser';
/** Preview configurations used a different name for browser login. They still require an explicit app. */
export declare function accountOAuthFlow(value: unknown): OAuthFlow | undefined;
export interface ImapConfig {
    host?: string;
    port?: number;
    secure?: boolean;
    connectionTimeoutMs?: number;
    socketTimeoutMs?: number;
}
export interface SmtpConfig {
    host?: string;
    port?: number;
    secure?: boolean;
}
/** Legacy form placeholders; an untouched blank-host endpoint delegates to its provider. */
export declare const ENDPOINT_DEFAULTS: {
    readonly imap: {
        readonly port: 993;
        readonly secure: true;
    };
    readonly smtp: {
        readonly port: 465;
        readonly secure: true;
    };
};
export declare function normalizeSettingsEndpoint<T extends SmtpConfig>(value: T, kind: keyof typeof ENDPOINT_DEFAULTS): Omit<T, 'host' | 'port' | 'secure'> & SmtpConfig;
/**
 * Split one endpoint's host field into the hostname a socket can dial and an
 * optional port, tolerating a pasted URL.
 *
 * Provider help pages document their servers as URLs (`https://mail.corp.example/imap`),
 * so users paste exactly that into「服务器」. None of it is a hostname: passed to
 * the socket as-is it becomes one DNS lookup for the whole string and fails with
 * `getaddrinfo ENOTFOUND https://mail.corp.example`, which reports the symptom
 * without naming the fix. Strip the URL wrapper here; the embedded port is only
 * a fallback, because an explicit port field always wins in resolution.
 */
export declare function splitMailHost(value: unknown): {
    host: string;
    port?: number;
};
/**
 * Why a normalized host still cannot be dialled, or undefined when it looks
 * usable. This is what turns a silent `ENOTFOUND` from the socket into a
 * settings error that says which account and field are wrong.
 */
export declare function mailHostProblem(host: string): string | undefined;
/** One mailbox account. Top-level shorthand fields act as shared defaults. */
export interface AccountConfig {
    /** Graph identity address; user remains the mailbox and From address. */
    graphLoginUser?: string;
    agentSendPolicy?: AgentSendPolicy;
    mailMode?: 'send-receive' | 'receive-only';
    /** Incoming protocol only; outgoing messages still use SMTP. */
    receiveProtocol?: 'imap' | 'pop3';
    pop3?: ImapConfig;
    graphWrite?: boolean;
    /** AgentMail credential; the account editor also accepts it through its secret field. */
    apiKey?: string;
    /** Built-in provider name, or a custom serverPresets name. */
    provider?: ProviderRef;
    user?: string;
    password?: string;
    /**
     * Display name for the From header. The address stays `user` — recipients
     * must see the mailbox that owns the mail, not the login.
     */
    senderName?: string;
    /**
     * Login handed to IMAP/SMTP when it differs from `user`: the alias case,
     * where `user` is the address mail is sent *from* and the server only
     * authenticates the real account, or a relay whose login is not a mailbox
     * at all. Defaults to `user`.
     */
    authUser?: string;
    /** Password that goes with `authUser`. Defaults to `password`. */
    authPassword?: string;
    /**
     * Public-client id used by the OAuth2 device-code flow. Only read for an
     * OAuth2 account, where it overrides OUTLOOK_OAUTH2_CLIENT_ID.
     */
    clientId?: string;
    clientSecret?: string;
    oauthProvider?: 'google' | 'microsoft';
    /** Individual Outlook accounts can inherit this choice or explicitly override it. */
    oauthFlow?: OAuthFlow;
    sendTransport?: 'smtp' | 'graph';
    /**
     * Escape hatch over the derived authentication scheme. Left unset, an account
     * pointed at the `outlook` provider or the Exchange Online IMAP host is an
     * OAuth2 account and its password is dropped. Set `password` to keep using an
     * app password there — a tenant that still accepts basic auth (hybrid or
     * on-prem, SMTP AUTH left enabled), or a mailbox that worked before this
     * derivation existed, must not be told「尚未登录」after an upgrade. Set
     * `oauth2` to opt in from a custom host.
     */
    authKind?: AuthKind;
    imap?: ImapConfig;
    smtp?: SmtpConfig;
    /** Save a copy through IMAP after SMTP succeeds. Off by default; many servers already save it. */
    saveSent?: boolean;
    /** Existing Sent mailbox path. Empty discovers the server's \\Sent special-use mailbox. */
    sentFolder?: string;
    /**
     * Proxy every IMAP/SMTP connection of this account goes through, e.g.
     * `http://127.0.0.1:7897` or `socks5://127.0.0.1:1080`. Left empty, the
     * conventional `HTTPS_PROXY` / `ALL_PROXY` variables are consulted, so a
     * machine whose traffic is already routed needs no per-account setup.
     */
    proxy?: string;
    /** New policy; absent values preserve source-aware provider/global inheritance. */
    network?: NetworkPreference;
    inboxFolder?: string;
    replyLocale?: string;
    replyTimeZone?: string;
    /**
     * Exchange (EWS) account endpoint: a server name, an Outlook on the web
     * address, or the full `https://…/EWS/Exchange.asmx` URL. Only read for
     * `provider: exchange`.
     */
    ewsUrl?: string;
    /** EWS sign-in scheme. `auto` (default) uses NTLM when the server offers it, otherwise Basic over HTTPS. */
    ewsAuth?: EwsAuthMode;
}
/** How an Exchange (EWS) account signs in. */
export type EwsAuthMode = 'auto' | 'ntlm' | 'basic';
/** The provider id of an on-premises Exchange Server account reached through EWS. */
export declare const EXCHANGE_PROVIDER = "exchange";
/**
 * The EWS URL for what a user pastes: `mail.corp.example`, an OWA address
 * (`https://mail.corp.example/owa/`), or the full EWS URL. Any path that is
 * not an `.asmx` endpoint becomes the standard `/EWS/Exchange.asmx`.
 */
export declare function normalizeEwsUrl(value: unknown): {
    url: string;
} | {
    problem: string;
};
export interface EmailConfig extends AccountConfig {
    allowedDirectories?: string[];
    /** Workbench language preference; UI-only and never part of a mail account. */
    uiLocale?: 'auto' | 'zh' | 'en';
    /** Show browser new-mail notifications. UI policy only; default true. */
    newMailPopup?: boolean;
    /**
     * Mark a message as read once it has been opened (email_read or the mailbox
     * reader). Default true: every ordinary mail client does this. POP3 cannot
     * store flags, so it is ignored there.
     */
    markReadOnOpen?: boolean;
    /** Per-account recipient rules, independent of IMAP/SMTP connection settings. */
    trustedRecipientsYaml?: string;
    /** Ask the user for approval before email_send. Default true. */
    sendApproval?: boolean;
    allowTrustedReply?: boolean;
    /** Plain-text body cap for email_read. Default 20000. */
    maxBodyChars?: number;
    /** Named accounts. Account-level fields override the top-level shorthand. */
    accounts?: Record<string, AccountConfig>;
    /** YAML text of the accounts map, editable from the settings page. Wins over accounts when non-empty. */
    accountsYaml?: string;
    /**
     * YAML text of the reusable server presets (connection endpoints only).
     * Deliberately never part of ResolvedEmailSettings: editing a preset must not
     * change the pool fingerprint and tear down live IMAP connections.
     */
    serverPresets?: string;
    /** Which account tools use when the call omits account. Required with 2+ accounts. */
    defaultAccount?: string;
    /** Directory email_attachment writes into. Default: the session workspace's .dsh-email-downloads (falls back to $DSH_HOME/email-downloads). */
    downloadDir?: string;
    /** Client-side body scan when server search finds nothing. Default true. */
    bodySearchFallback?: boolean;
    /** How many recent messages the body-search fallback parses. Default 30. */
    bodySearchLimit?: number;
    /** Opt-in local email arrival consumers; empty by default. */
    consumers?: Array<{
        id: string;
        account: string;
        folder?: string;
        senders?: string[];
        subject?: string;
        enabled?: boolean;
    }>;
    /** Consumer scan interval in seconds. Default 60. */
    consumerPollSeconds?: number;
    /** Per-attachment and total-attachment byte cap. Default 20 MiB. */
    maxAttachmentBytes?: number;
    /** Shared local draft capacity across accounts. Default 50. */
    maxDrafts?: number;
    /** Unused IMAP connections close after this many ms. Default 60000. */
    idleTimeoutMs?: number;
}
/**
 * Anything that can stand in for a provider: a built-in preset, or a custom
 * `serverPresets` entry (whose port/secure are optional and whose label is
 * editor-facing only). Both are looked up the same way.
 */
export interface EndpointPreset {
    imap: {
        host: string;
        port?: number;
        secure?: boolean;
    };
    smtp: {
        host: string;
        port?: number;
        secure?: boolean;
    };
    label?: string;
}
export declare const EMAIL_PASSWORD_ENV = "DSH_EMAIL_PASSWORD";
export declare const DEFAULT_MAX_DRAFTS = 50;
export declare const MAX_DRAFTS = 300;
export declare function normalizeDraftLimit(value: unknown): number;
export declare const DEFAULT_MAX_ATTACHMENT_BYTES: number;
export declare const MIN_ATTACHMENT_BYTES = 1024;
export declare const MAX_ATTACHMENT_BYTES: number;
export declare const MAX_DRAFT_ATTACHMENT_BYTES: number;
export declare function normalizeAttachmentLimit(value: unknown): number;
export declare function draftAttachmentLimit(configuredBytes: number, transport?: ResolvedEmailConfig['transport']): number;
/** Fully resolved, validated configuration for one account. */
export interface ResolvedEmailConfig {
    graphLoginUser?: string;
    agentSendPolicy?: AgentSendPolicy;
    mailMode?: 'send-receive' | 'receive-only';
    providerId?: string;
    network: NetworkInput;
    saveSent: boolean;
    sentFolder?: string;
    replyLocale?: string;
    replyTimeZone?: string;
    graphWrite?: boolean;
    transport?: 'agentmail' | 'pop3' | 'graph' | 'ews';
    pop3?: ImapConfig & {
        host: string;
        port: number;
        secure: boolean;
    };
    apiBase?: 'https://api.agentmail.to' | 'https://api.agentmail.eu';
    /** Exchange (EWS) accounts only: the normalized endpoint and sign-in scheme. */
    ews?: {
        url: string;
        auth: EwsAuthMode;
    };
    user: string;
    /** Display name for the From header, '' when the account does not set one. */
    senderName: string;
    /** Login actually handed to IMAP/SMTP (== user unless authUser is set). */
    authUser: string;
    /** Password for authUser (== password unless authPassword is set). */
    authPassword: string;
    /**
     * The app password / 授权码. Empty for an OAuth2 account — that is the point:
     * nothing is stored, the token store holds the credential instead.
     */
    password: string;
    /**
     * How this account authenticates. Derived from `provider` / the IMAP host
     * unless the account pins it with an explicit `authKind`.
     */
    authKind: AuthKind;
    /** Public-client id for the device-code flow (OAuth2 accounts only). */
    clientId?: string;
    clientSecret?: string;
    oauthProvider?: 'google' | 'microsoft';
    /** The default Outlook device-code flow stays implicit. */
    oauthFlow?: OAuthFlow;
    sendTransport?: 'smtp' | 'graph';
    imap: ImapConfig & {
        host: string;
        port: number;
        secure: boolean;
    };
    smtp: SmtpConfig & {
        host: string;
        port: number;
        secure: boolean;
    };
    /**
     * Resolved proxy URL for this account's IMAP/SMTP connections, or undefined
     * for a direct connection. Already validated here so the transports can hand
     * it straight to their dialers.
     */
    proxy?: string;
    inboxFolder: string;
}
/**
 * True when an account authenticates with OAuth2 rather than a password.
 *
 * Two ways in, and only these two: the built-in `outlook` provider, or an
 * account pointed at the Exchange Online IMAP host by hand (a custom preset or
 * an explicit `imap.host`). The host test is what keeps a custom preset to
 * outlook.office365.com from silently demanding a password Microsoft no longer
 * accepts — the endpoints are identical, only the credentials are not.
 */
export declare function isOAuth2Account(provider: string | undefined, imapHost: string | undefined): boolean;
/** Fully resolved plugin settings: the account map plus shared policy. */
export interface ResolvedEmailSettings {
    allowedDirectories?: readonly string[];
    allowTrustedReply?: boolean;
    recipientPolicies?: Map<string, RecipientPolicy>;
    accounts: Map<string, ResolvedEmailConfig>;
    defaultAccount: string;
    sendApproval: boolean;
    markReadOnOpen: boolean;
    maxBodyChars: number;
    downloadDir: string;
    /** Whether downloadDir was set explicitly (vs. the default). */
    downloadDirExplicit: boolean;
    maxAttachmentBytes: number;
    maxDrafts: number;
    idleTimeoutMs: number;
    bodySearchFallback: boolean;
    bodySearchLimit: number;
}
export declare function defaultDownloadDir(): string;
/**
 * Parse the settings-page accounts YAML: an object map (name -> account),
 * optionally with a reserved string key defaultAccount that is extracted.
 */
export declare function parseAccountsYaml(text: string): {
    map: Record<string, AccountConfig>;
    defaultAccount?: string;
};
/** Reusable IMAP/SMTP endpoints. Credentials are never stored in a preset. */
export interface ServerPreset {
    label?: string;
    imap: {
        host: string;
        port?: number;
        secure?: boolean;
    };
    smtp: {
        host: string;
        port?: number;
        secure?: boolean;
    };
}
/**
 * The provider value the settings page reserves for its「自定义服务器」entry.
 *
 * Such an account stores no `provider`; its endpoints live on the account
 * itself. A preset with the same name would be shadowed by that dropdown entry
 * (the page skips it), and hand-written YAML could otherwise copy preset
 * endpoints into the account on the next card save. Reject it here, exactly as
 * the presets editor does.
 */
export declare const CUSTOM_SERVER_PROVIDER = "__custom__";
/**
 * Parse the settings-page server presets: a name -> endpoints map, e.g.
 * `corp: { imap: { host: imap.corp }, smtp: { host: smtp.corp } }`.
 * Blank text means "no presets"; a malformed document fails loud, because a
 * silently dropped preset would only resurface later as an unresolvable
 * account reference.
 */
export declare function parseServerPresets(text: string): Record<string, ServerPreset>;
/**
 * Serialize a raw accounts mapping (account name -> account config, optionally
 * carrying a defaultAccount key) back into accountsYaml text.
 *
 * Returns '' when no account is left: resolveEmailSettings decides "is the YAML
 * authoritative" with `.trim()`, so an empty list must never become '{}'.
 */
export declare function serializeAccountsYaml(raw: unknown, defaultAccount?: string): string;
/**
 * Resolve and validate the raw row config. Throws with an actionable message
 * (in Chinese, since it is what the user and the model both read) when the
 * account is not fully specified.
 * An explicit account resolves only that card for connection tests, without
 * making named accounts eligible for the single-account environment password.
 */
export declare function resolveEmailSettings(config: EmailConfig | undefined, onlyAccount?: string): ResolvedEmailSettings;
/** Every name a `provider:` may legally use, built-ins first. */
export declare function providerNames(custom?: Record<string, ServerPreset>): string[];
/**
 * The custom preset names in a serverPresets text, best-effort: a malformed
 * text yields no names instead of throwing. Callers use this to answer "may
 * this provider name be written?", where a broken table can only mean "no".
 */
export declare function presetNamesIn(text: string | undefined): string[];
/** Materialize shared account defaults without replacing a named provider's servers. */
export declare function mergeAccountDefaults(common: AccountConfig, account?: AccountConfig): AccountConfig;
/** Optional Graph identity; never replaces the IMAP or From mailbox. */
export declare function normalizeGraphLoginUser(value: unknown): string | undefined;
/** v0.1-compatible wrapper: resolve the single (or default) account. */
export declare function resolveEmailConfig(config: EmailConfig | undefined): ResolvedEmailConfig;
export declare function clampInt(value: unknown, fallback: number, min: number, max: number): number;
