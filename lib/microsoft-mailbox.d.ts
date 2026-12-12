import { type NetworkContext } from './network.js';
export declare const OAUTH2_SCOPES: string[];
export declare const OAUTH2_SCOPE_TEXT: string;
/** Verify delegated access to this mailbox, including aliases and shared mailboxes, without opening a folder. */
export declare function verifyMicrosoftMailbox(user: string, accessToken: string, proxy?: string, scope?: unknown, context?: NetworkContext): Promise<void>;
