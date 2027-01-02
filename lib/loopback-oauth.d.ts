export declare const LOOPBACK_FLOW_TIMEOUT_MS = 600000;
/** Longest authorization code accepted; real ones are far shorter. */
export declare const MAX_AUTHORIZATION_CODE_LENGTH = 4096;
/** Longest pasted callback address accepted. */
export declare const MAX_PASTED_CALLBACK_LENGTH = 16384;
export type LoopbackRedirectHost = 'localhost' | '127.0.0.1';
export interface LoopbackProvider<C> {
    /**
     * Path of the registered redirect; '' is the bare origin with no trailing
     * slash. A function picks it per configuration (fixed for a flow once open).
     */
    callbackPath: string | ((cfg: C) => string);
    /**
     * Host the redirect names. `127.0.0.1` (default) listens on IPv4 only;
     * `localhost` listens on 127.0.0.1 and, when available, ::1 on one port.
     */
    redirectHost?: LoopbackRedirectHost;
    /** What a flow is bound to; a configuration with another binding is another login. */
    binding(cfg: C): string;
    authorizeUrl(cfg: C, request: {
        state: string;
        challenge: string;
        redirect: string;
    }): string | Promise<string>;
    /**
     * Exchange the code and validate the answer, without storing anything. The
     * returned commit runs only after the account configuration was re-checked.
     */
    redeem(input: {
        name: string;
        code: string;
        redirect: string;
        verifier: string;
        cfg: C;
        proxy?: string;
    }): Promise<() => void>;
    /** The non-secret remainder of a configuration kept once a flow ended. */
    narrow(cfg: C): C;
    /** Wrap a user-facing message in the provider's error type. */
    error(message: string): Error;
    /** Whether a thrown value carries a user-facing message. */
    isError(caught: unknown): boolean;
    /** Message for an unexpected failure. */
    fallback: string;
    /** Callback page text after a successful login. */
    doneText: string;
}
export type LoopbackStatus = 'pending' | 'processing' | 'ok' | 'failed';
/** The outcome of one callback, shared by the HTTP listener and the pasted route. */
export type CallbackOutcome = {
    kind: 'ok';
}
/** State missing or wrong: nothing was consumed. */
 | {
    kind: 'state';
}
/** The flow already ended, is being finished, or has expired. */
 | {
    kind: 'used';
}
/** Code missing or oversized: nothing was consumed. */
 | {
    kind: 'code';
    reason: 'missing' | 'long';
}
/** Terminal failure; the flow is over. */
 | {
    kind: 'failed';
    message: string;
};
export type PastedCallbackResult = {
    ok: true;
} | {
    ok: false;
    message: string;
    retryable: boolean;
};
export interface FlowView {
    binding: string;
    status: LoopbackStatus;
    message?: string;
    expired: boolean;
}
export declare class BoundedReadError extends Error {
    readonly reason: 'network' | 'too-large';
    readonly detail: string;
    constructor(reason: 'network' | 'too-large', detail?: string);
}
/** Read a response body as UTF-8, streaming, and give up past `maxBytes`. */
export declare function readBoundedText(response: Response, maxBytes: number): Promise<string>;
export declare class LoopbackOAuth<C extends {
    proxy?: string;
}> {
    private readonly provider;
    private readonly flows;
    private readonly starts;
    private readonly generations;
    private readonly now;
    private readonly timeoutMs;
    constructor(provider: LoopbackProvider<C>, options?: {
        now?: () => number;
        timeoutMs?: number;
    });
    /** Bumped by every cancel: late results of an older start or refresh are void. */
    generationOf(name: string): number;
    private close;
    /**
     * Open the listeners for one flow: 127.0.0.1 on a random port, and for a
     * localhost redirect ::1 on the same port. Returns the listening servers and
     * the port; throws the listen failure message.
     */
    private bind;
    /** End a flow: drop the secrets and the proxy, stop listening. */
    private finish;
    private fail;
    cancel(name: string): void;
    /** Cancel everything, including starts that are still opening their listener. */
    dispose(): void;
    /** Read-only state for the provider's poll. */
    peek(name: string): FlowView | undefined;
    /** A pending flow whose ten minutes are up becomes a timeout failure. */
    expire(name: string): void;
    /** Whether `cfg` has a login in flight right now. */
    isPending(name: string, cfg: C): boolean;
    start(name: string, cfg: C, current?: () => C | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    private open;
    /** The loopback listener. Never throws; never echoes the code or a token. */
    private onRequest;
    /**
     * One callback, in process: the single verification path behind both the
     * loopback listener and a pasted address. A wrong state and a missing code
     * consume nothing; anything past them ends the flow.
     */
    private handleCallback;
    /**
     * Finish the login from a callback address the user pasted back by hand.
     *
     * When the browser runs on another machine, the loopback redirect
     * (`localhost` / `127.0.0.1`) points at that machine and never reaches this
     * process — but its address bar still holds the code. The address goes through `handleCallback`, the same
     * state check, exchange and persistence as a real callback.
     *
     * Host, scheme and port are deliberately not compared: the browser machine
     * may show the address differently (Microsoft can rewrite the redirect to
     * https://localhost, a proxy or extension may change the port). What binds
     * the address to this login is the state — 32 random bytes that exist only
     * in this flow — and the PKCE verifier, which never left this process.
     */
    submitCallback(name: string, cfg: C, text: unknown): Promise<PastedCallbackResult>;
}
