import { type Socket } from 'node:net';
import { type ConnectionOptions } from 'node:tls';
import { requestWithSocket } from './proxy.js';
export type NetworkMode = 'direct' | 'proxy' | 'auto';
export type NetworkRoute = 'direct' | 'proxy';
export type NetworkSource = 'account' | 'legacy-account' | 'provider' | 'global-fallback' | 'auto-default';
export interface NetworkPreference {
    mode?: NetworkMode;
    proxyUrl?: string;
}
export interface NetworkTarget {
    protocol: 'imap' | 'smtp' | 'pop3' | 'oauth' | 'agentmail' | 'ews';
    host: string;
    port: number;
    secure: boolean;
}
export interface NetworkInput {
    account?: NetworkPreference;
    legacyAccountProxy?: string;
    providerId?: string;
    global?: NetworkPreference;
    legacyGlobalProxy?: string;
}
export interface NetworkContext {
    accountId: string;
    input: NetworkInput;
}
export interface ResolvedNetwork {
    mode: NetworkMode;
    source: NetworkSource;
    proxyUrl?: string;
    proxySource?: 'account' | 'legacy-account' | 'global' | 'legacy-global' | 'env';
    reason: string;
}
export interface NetworkAttempt {
    route: NetworkRoute;
    stage: 'health' | 'ready' | 'connect';
    ms: number;
    status: 'ok' | 'failed' | 'skipped';
    code?: string;
}
export interface NetworkRecord {
    at: number;
    operationId: string;
    accountRef: string;
    protocol: NetworkTarget['protocol'];
    host: string;
    port: number;
    policy: NetworkMode;
    source: NetworkSource;
    proxySource?: ResolvedNetwork['proxySource'];
    actualRoute?: NetworkRoute;
    proxyEndpoint?: string;
    fallbackReason?: string;
    attempts: readonly NetworkAttempt[];
    totalMs: number;
    committed: boolean;
    routeVerification?: 'route-unverified';
}
export declare class NetworkError extends Error {
    readonly code: string;
    readonly diagnostics?: NetworkRecord | undefined;
    constructor(code: string, message?: string, diagnostics?: NetworkRecord | undefined);
}
export declare function resolveNetwork(input: NetworkInput, target: NetworkTarget, env: NodeJS.ProcessEnv): ResolvedNetwork;
export declare function recentNetworkRecords(accountId?: string): readonly NetworkRecord[];
/** Inject the environment and connection primitives, never caller credentials or business callbacks. */
export interface NetworkDependencies {
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
    now?: () => number;
    setTimer?: (callback: () => void, ms: number) => unknown;
    clearTimer?: (timer: unknown) => void;
    tcp?: (host: string, port: number, signal: AbortSignal) => Promise<Socket>;
    tunnel?: (proxy: string, target: NetworkTarget, signal: AbortSignal) => Promise<Socket>;
    tls?: (socket: Socket, target: NetworkTarget, signal: AbortSignal, options?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>) => Promise<Socket>;
    ready?: (socket: Socket, target: NetworkTarget, signal: AbortSignal) => Promise<void>;
}
type Connect<T> = (route: NetworkRoute, proxyUrl: string | undefined, signal: AbortSignal, readySocket: Socket) => Promise<T>;
export interface OpenedMailSocket {
    socket: Socket;
    route: NetworkRoute;
    proxyUrl?: string;
    alternateProxyUrl?: string;
}
export declare function createNetworkConnector(dependencies?: NetworkDependencies): {
    runConnection: <T>(ctx: NetworkContext, target: NetworkTarget, connect: Connect<T>, signal?: AbortSignal) => Promise<T>;
    openMailSocket: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<Socket>;
    openMailSocketWithRoute: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<OpenedMailSocket>;
    openMailSocketOnRoute: (ctx: NetworkContext, target: NetworkTarget, route: NetworkRoute, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<OpenedMailSocket>;
};
export declare const runConnection: <T>(ctx: NetworkContext, target: NetworkTarget, connect: Connect<T>, signal?: AbortSignal) => Promise<T>;
export declare const openMailSocket: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<Socket>;
export declare const openMailSocketWithRoute: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<OpenedMailSocket>;
export declare const openMailSocketOnRoute: (ctx: NetworkContext, target: NetworkTarget, route: NetworkRoute, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">) => Promise<OpenedMailSocket>;
export interface SelectedMailRoute {
    route: NetworkRoute;
    proxyUrl?: string;
    alternateProxyUrl?: string;
}
/** IMAP closes anonymous readiness before constructing a fresh native client. */
export declare const imapNetwork: {
    selectRoute(ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, pinned?: SelectedMailRoute): Promise<SelectedMailRoute>;
};
type MailConnector = Pick<ReturnType<typeof createNetworkConnector>, 'runConnection'>;
type SocketRequest = typeof requestWithSocket;
/** Build a Fetch-compatible transport over account-aware, owned sockets. */
export declare function createAccountFetcher(network?: MailConnector, request?: SocketRequest): (ctx: NetworkContext, input: string | URL, init?: RequestInit) => Promise<Response>;
export declare const fetchForAccount: (ctx: NetworkContext, input: string | URL, init?: RequestInit) => Promise<Response>;
/** Adapter-local HTTP injection; production requests always own their selected sockets. */
export interface OAuthHttpDependencies {
    fetch?: typeof fetch;
    proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>;
}
export declare function oauthNetworkContext(accountId: string, cfg: {
    network?: NetworkInput;
    proxy?: string;
    oauthProvider?: string;
}): NetworkContext;
export declare function createOAuthFetcher(dependencies?: OAuthHttpDependencies): (ctx: NetworkContext, input: string | URL, init?: RequestInit, proxy?: string) => Promise<Response>;
export {};
