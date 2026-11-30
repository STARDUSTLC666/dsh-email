import { type LoopbackRedirectHost, type PastedCallbackResult } from './loopback-oauth.js';
export declare const THUNDERBIRD_OAUTH2_CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
export declare const TB_AUTHORIZE_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export declare const TB_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export declare const TB_FLOW_TIMEOUT_MS = 600000;
/** Redirect host of the browser sign-in; see the header for the fallback. */
export declare const TB_REDIRECT_HOST: LoopbackRedirectHost;
export interface ThunderbirdAccount {
    user: string;
    clientId?: string;
    proxy?: string;
    /** Carried by resolved configurations; this module never sets it. */
    oauthFlow?: string;
    oauthProvider?: string;
}
/** The identity a minted token is stored under. */
export interface ThunderbirdLogin {
    user: string;
    clientId: string;
}
export declare class ThunderbirdOAuthError extends Error {
    constructor(message: string);
}
interface Dependencies {
    /** Persist the token response; throws a user-facing message on failure. */
    persist(name: string, login: ThunderbirdLogin, doc: Record<string, unknown>): string;
    /** Base user-facing text for a failed token response (AADSTS mapping). */
    mapTokenFailure?: (payload: unknown, status: number) => string;
    proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>;
    now?: () => number;
    /** Override of TB_REDIRECT_HOST (tests, or a code-level fallback). */
    redirectHost?: LoopbackRedirectHost;
}
/** An explicit application id wins; otherwise Thunderbird's own public client. */
export declare function thunderbirdClientId(cfg: {
    clientId?: string;
}): string;
export declare class ThunderbirdOAuth {
    private readonly deps;
    private readonly loop;
    private readonly fetcher;
    constructor(deps: Dependencies);
    cancel(name: string): void;
    dispose(): void;
    flowState(name: string, cfg: ThunderbirdAccount): 'none' | 'pending';
    start(name: string, cfg: ThunderbirdAccount, current?: () => ThunderbirdAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    poll(name: string, cfg: ThunderbirdAccount): {
        status: 'pending' | 'ok';
        user?: string;
    };
    submitCallback(name: string, cfg: ThunderbirdAccount, text: unknown): Promise<PastedCallbackResult>;
    /** POST the authorization code; returns the persistence step once the answer is a usable token. */
    private redeem;
    /** The body is streamed, size-capped and must be a JSON object. */
    private exchange;
}
export {};
