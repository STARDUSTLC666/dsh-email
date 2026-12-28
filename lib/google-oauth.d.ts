/**
 * Google native desktop OAuth: PKCE through the shared loopback sign-in
 * (`loopback-oauth.ts`), issuer-bound tokens and single-flight refresh.
 *
 * The redirect stays `http://127.0.0.1:<port>/oauth/google/callback`: Google's
 * native-app guide lists the loopback IP literals (127.0.0.1 or [::1]) and
 * warns that `localhost` "may cause issues with client firewalls".
 */
import type { OAuth2TokenStore } from './oauth2.js';
import { type NetworkInput } from './network.js';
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
    proxy?: string;
    network?: NetworkInput;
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
    state(name: string, cfg: GoogleAccount): {
        state: 'none' | 'pending' | 'logged-in';
        user?: string;
    };
    start(name: string, cfg: GoogleAccount, current?: () => GoogleAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    submitCallback(name: string, cfg: GoogleAccount, text: unknown): Promise<PastedCallbackResult>;
    private json;
    private validAccess;
    /** Exchange the code, verify the mailbox, and return the store write. */
    private redeem;
    poll(name: string, cfg: GoogleAccount): {
        status: 'pending' | 'ok';
        user?: string;
    };
    accessToken(name: string, cfg: GoogleAccount, force?: boolean): Promise<string>;
}
export {};
