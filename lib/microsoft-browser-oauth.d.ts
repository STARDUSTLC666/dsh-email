import { verifyMicrosoftMailbox } from './microsoft-mailbox.js';
import { type NetworkInput } from './network.js';
import { type LoopbackRedirectHost, type PastedCallbackResult } from './loopback-oauth.js';
export declare const MS_AUTHORIZE_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export declare const MS_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export declare const MS_FLOW_TIMEOUT_MS = 600000;
/** Entra desktop registrations match the localhost redirect independently of its port. */
export declare const MS_REDIRECT_HOST: LoopbackRedirectHost;
export interface MicrosoftBrowserAccount {
    user: string;
    clientId?: string;
    proxy?: string;
    network?: NetworkInput;
    /** Carried by resolved configurations; this module never sets it. */
    oauthFlow?: string;
    oauthProvider?: string;
}
/** The identity a minted token is stored under. */
export interface MicrosoftLogin {
    user: string;
    clientId: string;
}
export declare class MicrosoftBrowserOAuthError extends Error {
    constructor(message: string);
}
interface Dependencies {
    /** Cloud mailbox clients may delegate both steps to MSAL. Older Outlook
     * accounts retain their original application, scopes and token store. */
    authorize?: (cfg: MicrosoftBrowserAccount, request: {
        state: string;
        challenge: string;
        redirect: string;
    }) => Promise<string>;
    redeemCode?: (input: {
        name: string;
        code: string;
        redirect: string;
        verifier: string;
        cfg: MicrosoftBrowserAccount;
        proxy?: string;
    }) => Promise<Record<string, unknown>>;
    authorizeEndpoint?: string;
    tokenEndpoint?: string;
    scopeText?: string;
    verifyMailbox?: typeof verifyMicrosoftMailbox;
    /** Persist the token response; throws a user-facing message on failure. */
    persist(name: string, login: MicrosoftLogin, doc: Record<string, unknown>): string;
    /** Base user-facing text for a failed token response (AADSTS mapping). */
    mapTokenFailure?: (payload: unknown, status: number) => string;
    fetch?: typeof fetch;
    proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>;
    now?: () => number;
    /** Override of MS_REDIRECT_HOST (tests, or a code-level fallback). */
    redirectHost?: LoopbackRedirectHost;
}
export declare class MicrosoftBrowserOAuth {
    private readonly deps;
    private readonly loop;
    private readonly fetcher;
    constructor(deps: Dependencies);
    cancel(name: string): void;
    dispose(): void;
    flowState(name: string, cfg: MicrosoftBrowserAccount): 'none' | 'pending';
    start(name: string, cfg: MicrosoftBrowserAccount, current?: () => MicrosoftBrowserAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    poll(name: string, cfg: MicrosoftBrowserAccount): {
        status: 'pending' | 'ok';
        user?: string;
    };
    submitCallback(name: string, cfg: MicrosoftBrowserAccount, text: unknown): Promise<PastedCallbackResult>;
    /** POST the authorization code; returns the persistence step once the answer is a usable token. */
    private redeem;
    /** The body is streamed, size-capped and must be a JSON object. */
    private exchange;
}
export {};
