import { type ConnectionOptions } from 'node:tls';
import { type NetworkInput } from './network.js';
/**
 * HTTP for one Exchange account over a single keep-alive connection: NTLM
 * authenticates the connection that carried the handshake. The caller
 * serializes requests. Redirects are never followed, so credentials only
 * reach the configured host.
 */
export type EwsAuthMode = 'auto' | 'ntlm' | 'basic';
export interface EwsEndpoint {
    url: string;
    auth: EwsAuthMode;
    login: string;
    password: string;
    network: NetworkInput;
    /** The mailbox the requests act on; sent as X-AnchorMailbox so Exchange routes them to its server. */
    mailbox?: string;
    /** NTLM workstation name; Windows sends the computer name. */
    workstation?: string;
}
export interface EwsHttpOptions {
    /** Test hook: trust anchors for a fixture server. */
    tls?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
    env?: NodeJS.ProcessEnv;
}
export declare class EwsHttpError extends Error {
    readonly status?: number | undefined;
    constructor(message: string, status?: number | undefined);
}
interface Challenge {
    scheme: string;
    token?: string;
}
/** Proxies set for the internet (HTTPS_PROXY, Clash and the like) often cannot reach a company's intranet Exchange. */
export declare const PROXY_HINT_ZH = "\u516C\u53F8\u5185\u7F51\u7684 Exchange \u901A\u5E38\u8981\u76F4\u8FDE\uFF1A\u5728\u8D26\u53F7\u300C\u9AD8\u7EA7\u8BBE\u7F6E \u2192 \u8FDE\u63A5\u65B9\u5F0F\u300D\u9009\u300C\u76F4\u63A5\u8FDE\u63A5\u300D\uFF0C\u6216\u628A\u670D\u52A1\u5668\u52A0\u5165 NO_PROXY";
export declare const PROXY_HINT_EN = "An intranet Exchange server usually needs a direct connection: choose it under the account's Advanced settings, or add the server to NO_PROXY.";
/** Split WWW-Authenticate values into challenges, honouring quoted commas. */
export declare function parseAuthenticate(values: readonly string[]): Challenge[];
export declare class EwsHttpSession {
    private readonly endpoint;
    private readonly options;
    private readonly url;
    private readonly host;
    private readonly port;
    private readonly agent;
    /** The scheme the server accepted; probed once per session in auto mode. */
    private scheme;
    private authFailedAt;
    /** The NetBIOS domain the server named in its NTLM challenge. */
    private serverDomain;
    private closed;
    constructor(endpoint: EwsEndpoint, options?: EwsHttpOptions);
    private connect;
    private send;
    /** One request; repeated once on a fresh connection when it only met a stale keep-alive socket. */
    private sendFresh;
    private basicAllowed;
    private basic;
    /** Learn the offered schemes: an empty POST without credentials. */
    private probe;
    private ntlm;
    /** POST one SOAP request; resolves with the XML of a 200 or SOAP-fault 500 response. */
    post(xml: string, signal: AbortSignal | undefined, options?: {
        limit?: number;
        timeoutMs?: number;
        idempotent?: boolean;
    }): Promise<string>;
    private failure;
    /** The likeliest causes of a refused sign-in, most likely first. */
    private signInFailure;
    close(): void;
}
export {};
