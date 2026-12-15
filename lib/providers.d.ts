/** Shared provider data. This module never imports configuration or network code. */
export type ProviderName = 'qq' | 'exmail' | '163' | '126' | 'sina' | 'aliyun' | 'gmail' | 'outlook' | 'icloud';
export type DiscoveredProvider = ProviderName | 'agentmail' | 'agentmail-eu';
export interface DiscoveredEndpoint {
    host: string;
    port: number;
    secure: boolean;
}
export interface ProviderPreset {
    imap: DiscoveredEndpoint;
    smtp: DiscoveredEndpoint;
}
export declare const OUTLOOK_PROVIDER = "outlook";
export declare const OUTLOOK_IMAP_HOST = "outlook.office365.com";
export declare const PROVIDER_PRESETS: Record<string, ProviderPreset>;
export declare const PROVIDER_NAMES: string[];
/** Documented POP endpoints; unsupported providers require an explicit host. */
export declare const POP3_PRESETS: Record<string, string>;
export interface ProviderTemplate {
    provider?: DiscoveredProvider;
    labelZh: string;
    labelEn: string;
    authKind?: 'oauth2' | 'password';
    oauthProvider?: 'google' | 'microsoft';
    defaultNetworkMode?: 'direct' | 'proxy';
    imap?: DiscoveredEndpoint;
    smtp?: DiscoveredEndpoint;
    pop3?: DiscoveredEndpoint;
    hintZh?: string;
    hintEn?: string;
}
export declare const BUILTIN_META: Record<ProviderName, Omit<ProviderTemplate, 'provider' | 'imap' | 'smtp' | 'pop3'>>;
export declare function builtinTemplate(provider: ProviderName, override?: Partial<ProviderTemplate>): ProviderTemplate;
/** Layer 1: Exact public domains mapped directly to built-in providers. */
export declare const BUILTIN_DOMAINS: Record<string, ProviderTemplate>;
/** Layer 2: Curated offline extended provider database (Chinese + global mainstream providers). */
export declare const OFFLINE_PROVIDERS: Record<string, ProviderTemplate>;
/** Layer 3: MX suffix table mapping custom-domain corporate/hosted mailboxes to real providers. */
interface MxRule {
    suffixes: readonly string[];
    template: ProviderTemplate;
}
export declare const MX_RULES: readonly MxRule[];
/** Defaults only apply to a recognized target, never a mailbox-address suffix. */
export declare function providerNetworkMode(providerId: string | undefined, target: {
    protocol: string;
    host: string;
}): 'direct' | 'proxy' | undefined;
export {};
