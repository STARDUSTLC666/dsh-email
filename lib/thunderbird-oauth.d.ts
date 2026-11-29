export declare const THUNDERBIRD_OAUTH2_CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
export declare const TB_AUTHORIZE_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export declare const TB_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export declare const TB_FLOW_TIMEOUT_MS = 600000;
export interface ThunderbirdAccount {
    user: string;
    clientId?: string;
    proxy?: string;
    oauthFlow?: 'thunderbird';
}
export declare class ThunderbirdOAuthError extends Error {
    constructor(message: string);
}
interface Dependencies {
    /** Persist the token response; throws a user-facing message on failure. */
    persist(name: string, cfg: ThunderbirdAccount, doc: Record<string, unknown>): string;
    /** Base user-facing text for a failed token response (AADSTS mapping). */
    mapTokenFailure?: (payload: unknown, status: number) => string;
    proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>;
    now?: () => number;
}
/** An explicit application id wins; otherwise Thunderbird's own public client. */
export declare function thunderbirdClientId(cfg: {
    clientId?: string;
}): string;
export declare class ThunderbirdOAuth {
    private readonly deps;
    private readonly flows;
    private readonly starts;
    private readonly generations;
    private readonly fetcher;
    private readonly now;
    constructor(deps: Dependencies);
    private close;
    cancel(name: string): void;
    dispose(): void;
    flowState(name: string, cfg: ThunderbirdAccount): 'none' | 'pending';
    start(name: string, cfg: ThunderbirdAccount, current?: () => ThunderbirdAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    private open;
    /** The loopback callback. Never throws; never echoes the code or a token. */
    private complete;
    /** POST the authorization code; the body is size-capped and must be a JSON object. */
    private exchange;
    poll(name: string, cfg: ThunderbirdAccount): {
        status: 'pending' | 'ok';
        user?: string;
    };
    /**
     * Finish the login from a callback URL the user pasted back by hand.
     *
     * When the browser runs on another machine, `127.0.0.1` points at that
     * machine and the redirect never reaches this process — but the address bar
     * still holds the code. Replaying it against the loopback listener reuses
     * the exact same state check, exchange and persistence path as a real
     * callback, so the manual route cannot skip a verification.
     */
    submitCallback(name: string, cfg: ThunderbirdAccount, text: string): Promise<{
        ok: true;
        message: string;
    }>;
}
export {};
