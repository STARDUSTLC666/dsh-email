import { type OAuthHttpDependencies, type NetworkInput } from './network.js';
import type { OutgoingMailSnapshot } from './approval.js';
import type { OutgoingCompletion } from './draft-store.js';
export declare const GRAPH_SCOPES: string[];
export interface GraphAccount {
    user: string;
    graphLoginUser?: string;
    clientId?: string;
    senderName?: string;
    proxy?: string;
    network?: NetworkInput;
}
interface GraphToken {
    user: string;
    graphLoginUser?: string;
    clientId: string;
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
}
interface GraphStore {
    version: 1;
    accounts: Record<string, GraphToken>;
}
interface Dependencies extends OAuthHttpDependencies {
    read(): GraphStore;
    write(store: GraphStore): void;
    now?: () => number;
}
type PollResult = {
    status: 'pending';
    interval: number;
} | {
    status: 'ok';
    user: string;
};
export declare class GraphOAuth {
    private deps;
    private pending;
    private starting;
    private polling;
    private refreshing;
    private generation;
    private fetcher;
    constructor(deps: Dependencies);
    private now;
    private checked;
    private entry;
    state(name: string, cfg: GraphAccount): 'none' | 'pending' | 'logged-in';
    cancel(name: string): void;
    clear(name: string): void;
    dispose(): void;
    private post;
    start(name: string, cfg: GraphAccount): Promise<{
        flow: "device";
        url: string;
        code: string;
        interval: number;
        expiresIn: number;
    }>;
    private verify;
    private save;
    poll(name: string, cfg: GraphAccount): Promise<PollResult>;
    private finishPoll;
    token(name: string, cfg: GraphAccount): Promise<string>;
}
export declare const graphHttp: OAuthHttpDependencies;
export declare const graphOAuth: GraphOAuth;
interface SendDependencies extends OAuthHttpDependencies {
    token?: (name: string, cfg: GraphAccount) => Promise<string>;
}
/** The caller has already consumed the coordinator's one-use permit. This sink never retries sendMail. */
export declare function sendGraphMessage(name: string, cfg: GraphAccount, mail: OutgoingMailSnapshot, thread: {
    inReplyTo?: unknown;
    references?: unknown;
}, signal?: AbortSignal, deps?: SendDependencies, beforeSend?: () => Promise<void>): Promise<OutgoingCompletion>;
export {};
