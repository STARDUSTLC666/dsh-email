import type { MicrosoftBrowserAccount } from './microsoft-browser-oauth.js';
import { type OAuthHttpDependencies } from './network.js';
type Authorization = {
    state: string;
    challenge: string;
    redirect: string;
};
type Grant = {
    code: string;
    redirect: string;
    verifier: string;
} | {
    refresh: string;
};
/** One public client per grant. Never share MSAL's in-memory cache between
 * mailboxes or permission levels. Egress goes through the host's proxy policy. */
export declare function graphMsal(name: string, cfg: MicrosoftBrowserAccount, write: boolean, proxyFetch?: OAuthHttpDependencies['proxyFetch']): Promise<{
    authorize: ({ state, challenge, redirect }: Authorization) => Promise<string>;
    acquire(grant: Grant): Promise<{
        access_token: string;
        refresh_token: unknown;
        scope: unknown;
        expires_in: unknown;
    }>;
}>;
export {};
