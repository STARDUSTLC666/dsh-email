/**
 * The loopback half of an OAuth2 browser sign-in (authorization code + PKCE
 * S256 + a loopback redirect on a random port), shared by the Google login and
 * the Microsoft desktop login.
 *
 * Each provider picks the redirect host (`redirectHost`):
 * - `127.0.0.1` (the default; Google): the redirect names the IPv4 literal and
 *   one listener on 127.0.0.1 answers it.
 * - `localhost` (Microsoft): the redirect is `http://localhost:<port>`, the
 *   desktop redirect registered for the Microsoft client. A browser may resolve `localhost` to
 *   127.0.0.1 or to ::1, so the same port is opened on both. If ::1 cannot be
 *   bound at all (IPv6 disabled: EADDRNOTAVAIL / EAFNOSUPPORT, …) the flow
 *   silently runs on IPv4 alone; if the port is already taken on ::1 by
 *   someone else, a fresh port is tried, since that process could otherwise
 *   receive the callback. Wildcard addresses (0.0.0.0, ::) are never bound.
 *
 * This module owns the parts both providers do identically: one listener per
 * account, de-duplicated starts, cancellation generations, the ten-minute
 * timer, the state check, the configuration re-check before anything is
 * stored, and the pasted-callback route for a browser that runs on another
 * machine. A provider only supplies hooks: its authorization URL, the code
 * exchange (which returns the commit step), the binding of a configuration
 * and its error type.
 *
 * Neither the authorization code nor any token is ever logged, echoed into a
 * callback page or put into an error message.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
export const LOOPBACK_FLOW_TIMEOUT_MS = 600_000;
/** Longest authorization code accepted; real ones are far shorter. */
export const MAX_AUTHORIZATION_CODE_LENGTH = 4096;
/** Longest pasted callback address accepted. */
export const MAX_PASTED_CALLBACK_LENGTH = 16384;
/** How many random ports are tried when ::1 already has the IPv4 port taken. */
const DUAL_STACK_ATTEMPTS = 8;
const LISTEN_FAILED = '无法在本机回环地址（127.0.0.1）开启登录回调端口，请检查防火墙或端口占用后重试';
const CANCELLED = '登录已取消，请重新发起登录';
const TIMED_OUT = '登录已超时（10 分钟），请重新发起登录';
const CHANGED = '登录期间账号配置已改变，未保存令牌，请重新发起登录';
const DENIED = '你在授权页拒绝了授权，请重新发起登录';
const NO_FLOW = '没有进行中的浏览器登录，或账号配置已改变，请重新发起登录';
const FINISHED = '这次登录已结束或已过期，请重新发起登录';
const PROCESSING = '正在完成登录，请稍候';
const NOT_THIS_LOGIN = '地址不属于这次登录或已过期，请重新发起登录';
const PASTE_NOT_URL = '请粘贴浏览器地址栏里的完整地址（以 http:// 或 https:// 开头）';
const PASTE_TOO_LONG = '粘贴的内容过长，请只复制地址栏里的那一条地址';
const PASTE_NO_STATE = '地址里缺少 state 参数，请复制授权完成后地址栏里的完整地址';
const PASTE_NO_CODE = '地址里没有授权码（code），请在授权完成、页面跳转之后再复制地址栏里的完整地址';
const PASTE_LONG_CODE = '地址里的授权码长度异常（超过 4096 个字符），请重新复制一次地址栏里的地址，不要重复粘贴';
const PAGE_STATE = '登录回调校验失败，请返回 DSH 重试';
const PAGE_USED = '登录已使用或已过期';
const PAGE_NO_CODE = '授权页没有返回授权码，请重新发起登录';
const PAGE_LONG_CODE = '授权码长度异常，请重新发起登录';
const PAGE_INCOMPLETE = '登录未完成，请返回 DSH 重试';
/** Every callback page: plain text, uncached, unframeable, no referrer. */
function page(res, status, message) {
    if (res.writableEnded)
        return;
    res.writeHead(status, {
        'content-type': 'text/plain;charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
    });
    res.end(message);
}
/** Listen on exactly `host`:`port`; rejects with the listen error. */
function listenOn(server, host, port) {
    return new Promise((resolve, reject) => {
        const failed = (error) => reject(error);
        server.once('error', failed);
        server.listen({ host, port, exclusive: true, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => {
            server.off('error', failed);
            resolve();
        });
    });
}
function closeServer(server) {
    server.close();
    server.closeIdleConnections?.();
}
function sameSecret(given, expected) {
    if (expected === '')
        return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}
/** The message for an `error=` redirect from the authorization page. */
function authorizationError(params) {
    const error = params.get('error') ?? '';
    if (error === 'access_denied')
        return DENIED;
    const description = (params.get('error_description') ?? '').slice(0, 300);
    return '授权失败：' + (description || error.slice(0, 100) || '未知错误') + '，请重新发起登录';
}
export class BoundedReadError extends Error {
    reason;
    detail;
    constructor(reason, detail = '') {
        super(reason);
        this.reason = reason;
        this.detail = detail;
        this.name = 'BoundedReadError';
    }
}
/** Read a response body as UTF-8, streaming, and give up past `maxBytes`. */
export async function readBoundedText(response, maxBytes) {
    const reader = response.body?.getReader();
    if (reader === undefined)
        return '';
    const decoder = new TextDecoder('utf-8');
    let bytes = 0;
    let text = '';
    try {
        for (;;) {
            let part;
            try {
                part = await reader.read();
            }
            catch (error) {
                throw new BoundedReadError('network', error instanceof Error ? error.message : String(error));
            }
            if (part.done)
                break;
            bytes += part.value.length;
            if (bytes > maxBytes) {
                await reader.cancel().catch(() => { });
                throw new BoundedReadError('too-large');
            }
            text += decoder.decode(part.value, { stream: true });
        }
        return text + decoder.decode();
    }
    finally {
        reader.releaseLock();
    }
}
export class LoopbackOAuth {
    provider;
    flows = new Map();
    starts = new Map();
    generations = new Map();
    now;
    timeoutMs;
    constructor(provider, options = {}) {
        this.provider = provider;
        this.now = options.now ?? Date.now;
        this.timeoutMs = options.timeoutMs ?? LOOPBACK_FLOW_TIMEOUT_MS;
    }
    /** Bumped by every cancel: late results of an older start or refresh are void. */
    generationOf(name) {
        return this.generations.get(name) ?? 0;
    }
    close(flow) {
        clearTimeout(flow.timer);
        for (const server of flow.servers)
            closeServer(server);
    }
    /**
     * Open the listeners for one flow: 127.0.0.1 on a random port, and for a
     * localhost redirect ::1 on the same port. Returns the listening servers and
     * the port; throws the listen failure message.
     */
    async bind(handler) {
        const dual = this.provider.redirectHost === 'localhost';
        for (let attempt = 0;; attempt++) {
            const v4 = createServer(handler);
            try {
                await listenOn(v4, '127.0.0.1', 0);
            }
            catch {
                closeServer(v4);
                throw this.provider.error(LISTEN_FAILED);
            }
            const address = v4.address();
            if (address === null || typeof address === 'string') {
                closeServer(v4);
                throw this.provider.error(LISTEN_FAILED);
            }
            if (!dual)
                return { servers: [v4], port: address.port };
            const v6 = createServer(handler);
            try {
                await listenOn(v6, '::1', address.port);
                return { servers: [v4, v6], port: address.port };
            }
            catch (error) {
                closeServer(v6);
                // Port taken on ::1: whoever holds it could answer a browser that
                // resolves localhost to ::1, so move both listeners to another port.
                if (error?.code === 'EADDRINUSE') {
                    closeServer(v4);
                    if (attempt + 1 < DUAL_STACK_ATTEMPTS)
                        continue;
                    throw this.provider.error(LISTEN_FAILED);
                }
                // No usable ::1 (IPv6 disabled or unsupported): IPv4 alone still works,
                // because a browser that cannot use ::1 resolves localhost to 127.0.0.1.
                return { servers: [v4], port: address.port };
            }
        }
    }
    /** End a flow: drop the secrets and the proxy, stop listening. */
    finish(flow) {
        flow.state = '';
        flow.verifier = '';
        flow.cfg = this.provider.narrow(flow.cfg);
        flow.current = undefined;
        this.close(flow);
    }
    fail(flow, message) {
        flow.status = 'failed';
        flow.message = message;
        this.finish(flow);
    }
    cancel(name) {
        this.generations.set(name, this.generationOf(name) + 1);
        const flow = this.flows.get(name);
        if (flow !== undefined)
            this.finish(flow);
        this.flows.delete(name);
    }
    /** Cancel everything, including starts that are still opening their listener. */
    dispose() {
        for (const name of new Set([...this.flows.keys(), ...this.starts.keys()]))
            this.cancel(name);
    }
    /** Read-only state for the provider's poll. */
    peek(name) {
        const flow = this.flows.get(name);
        if (flow === undefined)
            return undefined;
        return { binding: flow.binding, status: flow.status, ...(flow.message !== undefined ? { message: flow.message } : {}), expired: flow.expires <= this.now() };
    }
    /** A pending flow whose ten minutes are up becomes a timeout failure. */
    expire(name) {
        const flow = this.flows.get(name);
        if (flow !== undefined && flow.status === 'pending' && flow.expires <= this.now())
            this.fail(flow, TIMED_OUT);
    }
    /** Whether `cfg` has a login in flight right now. */
    isPending(name, cfg) {
        const flow = this.flows.get(name);
        return flow !== undefined && flow.binding === this.provider.binding(cfg) && flow.expires > this.now()
            && (flow.status === 'pending' || flow.status === 'processing');
    }
    async start(name, cfg, current) {
        const stamp = this.provider.binding(cfg);
        // Two clicks in a row share one loopback listener instead of racing two.
        const starting = this.starts.get(name);
        if (starting !== undefined) {
            if (starting.binding === stamp)
                return starting.task;
            await starting.task.catch(() => { });
            return this.start(name, cfg, current);
        }
        const old = this.flows.get(name);
        if (old !== undefined && old.binding === stamp && old.expires > this.now() && old.status === 'pending') {
            old.cfg = { ...cfg };
            old.current = current;
            return { url: old.url, expiresIn: Math.ceil((old.expires - this.now()) / 1000) };
        }
        this.cancel(name);
        const task = this.open(name, cfg, stamp, this.generationOf(name), current);
        this.starts.set(name, { binding: stamp, task });
        try {
            return await task;
        }
        finally {
            if (this.starts.get(name)?.task === task)
                this.starts.delete(name);
        }
    }
    async open(name, cfg, stamp, generation, current) {
        let flow;
        const { servers, port } = await this.bind((req, res) => {
            this.onRequest(name, flow, req, res).catch(() => page(res, 400, PAGE_INCOMPLETE));
        });
        for (const server of servers) {
            server.on('error', () => { });
            server.unref();
        }
        // A cancel (or dispose) that landed while the port was opening wins.
        if (this.generationOf(name) !== generation) {
            for (const server of servers)
                closeServer(server);
            throw this.provider.error(CANCELLED);
        }
        const redirectHost = this.provider.redirectHost ?? '127.0.0.1';
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        // No trailing slash for a bare origin: the redirect_uri must match the
        // token request byte for byte.
        const path = typeof this.provider.callbackPath === 'function' ? this.provider.callbackPath(cfg) : this.provider.callbackPath;
        const redirect = 'http://' + redirectHost + ':' + port + path;
        // A localhost redirect may arrive under any name the browser resolved it
        // through; anything else (a rebound domain) is refused.
        const hosts = new Set(redirectHost === 'localhost'
            ? ['localhost:' + port, '127.0.0.1:' + port, '[::1]:' + port]
            : [redirectHost + ':' + port]);
        let url;
        try {
            url = await this.provider.authorizeUrl(cfg, {
                state,
                challenge: createHash('sha256').update(verifier).digest('base64url'),
                redirect,
            });
            if (this.generationOf(name) !== generation)
                throw this.provider.error(CANCELLED);
        }
        catch (error) {
            for (const server of servers)
                closeServer(server);
            throw error;
        }
        const timer = setTimeout(() => {
            if (flow !== undefined && flow.status === 'pending')
                this.fail(flow, TIMED_OUT);
        }, this.timeoutMs);
        timer.unref?.();
        flow = {
            binding: stamp, servers, hosts, timer, state, verifier, redirect, url,
            expires: this.now() + this.timeoutMs, status: 'pending',
            cfg: { ...cfg }, current, generation,
        };
        this.flows.set(name, flow);
        return { url, expiresIn: Math.round(this.timeoutMs / 1000) };
    }
    /** The loopback listener. Never throws; never echoes the code or a token. */
    async onRequest(name, flow, req, res) {
        if (flow === undefined) {
            page(res, 409, PAGE_USED);
            return;
        }
        const authority = new URL(flow.redirect);
        let url;
        try {
            if (req.method === 'GET' && (req.url?.length ?? 0) <= 8192)
                url = new URL(req.url ?? '/', flow.redirect);
        }
        catch {
            url = undefined;
        }
        // A request for another host, origin or path consumes nothing: a stray
        // request (favicon, a scanner, a DNS-rebound page) must not be able to end
        // the sign-in.
        const host = (req.headers.host ?? '').toLowerCase();
        if (url === undefined || !flow.hosts.has(host) || url.origin !== authority.origin || url.pathname !== authority.pathname) {
            page(res, 403, PAGE_STATE);
            return;
        }
        const outcome = await this.handleCallback(name, flow, url.searchParams);
        switch (outcome.kind) {
            case 'ok':
                page(res, 200, this.provider.doneText);
                break;
            case 'state':
                page(res, 403, PAGE_STATE);
                break;
            case 'used':
                page(res, 409, PAGE_USED);
                break;
            case 'code':
                page(res, 400, outcome.reason === 'long' ? PAGE_LONG_CODE : PAGE_NO_CODE);
                break;
            case 'failed':
                page(res, 400, outcome.message);
                break;
        }
    }
    /**
     * One callback, in process: the single verification path behind both the
     * loopback listener and a pasted address. A wrong state and a missing code
     * consume nothing; anything past them ends the flow.
     */
    async handleCallback(name, flow, params) {
        const supplied = params.getAll('state');
        if (supplied.length !== 1 || !sameSecret(supplied[0], flow.state))
            return { kind: 'state' };
        if (this.flows.get(name) !== flow || flow.status !== 'pending' || flow.expires <= this.now())
            return { kind: 'used' };
        if (params.has('error')) {
            const message = authorizationError(params);
            this.fail(flow, message);
            return { kind: 'failed', message };
        }
        const codes = params.getAll('code');
        if (codes.length !== 1 || codes[0] === '')
            return { kind: 'code', reason: 'missing' };
        if (codes[0].length > MAX_AUTHORIZATION_CODE_LENGTH)
            return { kind: 'code', reason: 'long' };
        flow.status = 'processing';
        try {
            const latest = flow.current !== undefined ? flow.current() : flow.cfg;
            const commit = await this.provider.redeem({
                name, code: codes[0], redirect: flow.redirect, verifier: flow.verifier, cfg: flow.cfg,
                ...((latest ?? flow.cfg).proxy !== undefined ? { proxy: (latest ?? flow.cfg).proxy } : {}),
            });
            // The account may have been edited, switched to another sign-in method
            // or cancelled while the exchange ran: such a token belongs to nobody.
            const after = flow.current?.();
            if (this.flows.get(name) !== flow || this.generationOf(name) !== flow.generation
                || (flow.current !== undefined && (after === undefined || this.provider.binding(after) !== flow.binding))) {
                throw this.provider.error(CHANGED);
            }
            commit();
            flow.status = 'ok';
            this.finish(flow);
            return { kind: 'ok' };
        }
        catch (caught) {
            const message = this.provider.isError(caught) && caught instanceof Error && caught.message !== '' ? caught.message : this.provider.fallback;
            this.fail(flow, message);
            return { kind: 'failed', message };
        }
    }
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
    async submitCallback(name, cfg, text) {
        const flow = this.flows.get(name);
        if (flow === undefined || flow.binding !== this.provider.binding(cfg))
            return { ok: false, message: NO_FLOW, retryable: false };
        // Already finished: nothing is exchanged a second time.
        if (flow.status === 'ok')
            return { ok: true };
        if (flow.status === 'processing')
            return { ok: false, message: PROCESSING, retryable: true };
        if (flow.status === 'failed')
            return { ok: false, message: flow.message ?? FINISHED, retryable: false };
        if (flow.expires <= this.now()) {
            this.expire(name);
            return { ok: false, message: TIMED_OUT, retryable: false };
        }
        const params = pastedParams(text);
        if (typeof params === 'string')
            return { ok: false, message: params, retryable: true };
        if (!params.has('state')) {
            // An error page the user copied cannot be tied to this login without a
            // state, so it is reported but consumes nothing.
            if (params.has('error'))
                return { ok: false, message: authorizationError(params), retryable: false };
            return { ok: false, message: PASTE_NO_STATE, retryable: true };
        }
        const outcome = await this.handleCallback(name, flow, params);
        switch (outcome.kind) {
            case 'ok': return { ok: true };
            case 'state': return { ok: false, message: NOT_THIS_LOGIN, retryable: true };
            case 'used': {
                // handleCallback may have moved the flow on (a concurrent submission).
                const status = flow.status;
                if (status === 'ok')
                    return { ok: true };
                if (status === 'processing')
                    return { ok: false, message: PROCESSING, retryable: true };
                return { ok: false, message: flow.message ?? FINISHED, retryable: false };
            }
            case 'code': return { ok: false, message: outcome.reason === 'long' ? PASTE_LONG_CODE : PASTE_NO_CODE, retryable: true };
            case 'failed': return { ok: false, message: outcome.message, retryable: false };
        }
    }
}
/** The query (or, failing that, fragment) parameters of a pasted address, or a message. */
function pastedParams(text) {
    if (typeof text !== 'string')
        return PASTE_NOT_URL;
    const raw = text.trim();
    if (raw === '')
        return PASTE_NOT_URL;
    if (raw.length > MAX_PASTED_CALLBACK_LENGTH)
        return PASTE_TOO_LONG;
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        url = undefined;
    }
    // A copy without the scheme (`127.0.0.1:53682/?code=…`) is still an address.
    // `localhost:53682/…` even parses, as the scheme `localhost:`, so anything
    // that is not http(s) and has no `scheme://` gets one more try as http.
    if ((url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        try {
            url = new URL('http://' + raw);
        }
        catch {
            url = undefined;
        }
    }
    if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:'))
        return PASTE_NOT_URL;
    const query = url.searchParams;
    if (!query.has('state') && !query.has('code') && !query.has('error') && url.hash.length > 1)
        return new URLSearchParams(url.hash.slice(1));
    return query;
}
