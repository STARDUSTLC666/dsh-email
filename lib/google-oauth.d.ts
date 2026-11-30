/**
 * Google native desktop OAuth: PKCE through the shared loopback sign-in
 * (`loopback-oauth.ts`), issuer-bound tokens and single-flight refresh.
 *
 * The redirect stays `http://127.0.0.1:<port>/oauth/google/callback`: Google's
 * native-app guide lists the loopback IP literals (127.0.0.1 or [::1]) and
 * warns that `localhost` "may cause issues with client firewalls".
 *
 * Thunderbird mode (`oauthFlow: thunderbird`, no own `clientId`) swaps in
 * Mozilla's Google Desktop registration and secret (`googleOAuthClientOf`).
 * That client is a Desktop type, which accepts any loopback redirect; the host
 * stays 127.0.0.1 as recommended above, and the path is dropped so the
 * redirect is the bare `http://127.0.0.1:<port>` origin Thunderbird itself
 * sends. The endpoints are the ones this module already uses
 * (accounts.google.com/o/oauth2/v2/auth, oauth2.googleapis.com/token); Mozilla
 * lists the older aliases (/o/oauth2/auth, www.googleapis.com/oauth2/v3/token)
 * of the same Google authorization server. Every entry point normalises the
 * configuration first, so a raw settings card and a resolved account bind and
 * match identically, and the secret used for a refresh is always the one of
 * the application that minted the token.
 */
import type { OAuth2TokenStore } from './oauth2.js';
import { type PastedCallbackResult } from './loopback-oauth.js';
export declare const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export declare const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export declare const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
export declare const GOOGLE_MAIL_SCOPE = "https://mail.google.com/";
export declare const GOOGLE_CALLBACK_PATH = "/oauth/google/callback";
export interface GoogleAccount {
    user: string;
    clientId?: string;
    clientSecret?: string;
    oauthProvider?: 'google' | 'microsoft';
    /** `thunderbird` selects Thunderbird's Google registration when no clientId is named. */
    oauthFlow?: string;
    proxy?: string;
}
interface Repository {
    read(): OAuth2TokenStore;
    write(value: OAuth2TokenStore): void;
}
interface Dependencies {
    fetch?: typeof fetch;
    proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>;
    now?: () => number;
}
export declare class GoogleOAuthError extends Error {
}
export declare class GoogleOAuth {
    private readonly repo;
    private readonly loop;
    private readonly refreshing;
    private readonly fetcher;
    private now;
    constructor(repo: Repository, dependencies?: Dependencies);
    cancel(name: string): void;
    dispose(): void;
    state(name: string, raw: GoogleAccount): {
        state: 'none' | 'pending' | 'logged-in';
        user?: string;
    };
    start(name: string, raw: GoogleAccount, current?: () => GoogleAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    submitCallback(name: string, cfg: GoogleAccount, text: unknown): Promise<PastedCallbackResult>;
    private json;
    private validAccess;
    /** Exchange the code, verify the mailbox, and return the store write. */
    private redeem;
    poll(name: string, raw: GoogleAccount): {
        status: 'pending' | 'ok';
        user?: string;
    };
    accessToken(name: string, raw: GoogleAccount, force?: boolean): Promise<string>;
}
export {};
