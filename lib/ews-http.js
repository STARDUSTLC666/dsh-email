import { Agent, request } from 'node:http';
import { connect as connectTcp, isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { mailTlsOptions } from './mail-tls.js';
import { openProxiedSocket } from './proxy.js';
import { resolveNetwork } from './network.js';
import { authenticateMessage, negotiateMessage, parseChallengeMessage, splitNtlmLogin, tlsChannelBinding } from './ntlm.js';
export class EwsHttpError extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
const EMPTY = Buffer.alloc(0);
const CONNECT_TIMEOUT_MS = 30000;
/** Proxies set for the internet (HTTPS_PROXY, Clash and the like) often cannot reach a company's intranet Exchange. */
export const PROXY_HINT_ZH = '公司内网的 Exchange 通常要直连：在账号「高级设置 → 连接方式」选「直接连接」，或把服务器加入 NO_PROXY';
export const PROXY_HINT_EN = 'An intranet Exchange server usually needs a direct connection: choose it under the account\'s Advanced settings, or add the server to NO_PROXY.';
/**
 * After Exchange refuses the password, stop signing in for a while. Domain
 * accounts lock after a few failures, and new-mail checks run in the background.
 */
const AUTH_BACKOFF_MS = 5 * 60 * 1000;
/** Split WWW-Authenticate values into challenges, honouring quoted commas. */
export function parseAuthenticate(values) {
    const out = [];
    for (const value of values) {
        const items = [];
        let current = '', quoted = false;
        for (const character of value) {
            if (character === '"')
                quoted = !quoted;
            if (character === ',' && !quoted) {
                items.push(current);
                current = '';
            }
            else
                current += character;
        }
        items.push(current);
        for (const item of items) {
            const match = /^\s*([A-Za-z][A-Za-z0-9_-]*)(?:\s+(\S.*?))?\s*$/.exec(item);
            if (!match)
                continue;
            const scheme = match[1].toLowerCase(), rest = match[2];
            out.push({ scheme, ...(rest && /^[A-Za-z0-9+/]+={0,2}$/.test(rest) ? { token: rest } : {}) });
        }
    }
    return out;
}
const isLoopback = (host) => host === 'localhost' || host === '::1' || /^127\./.test(host);
/** Resolve once the socket is ready, with a connect timeout; the socket is destroyed on failure. */
function settle(socket, ready) {
    return new Promise((resolve, reject) => {
        const done = (error) => {
            clearTimeout(timer);
            socket.removeListener(ready, onReady);
            socket.removeListener('error', onError);
            if (error) {
                socket.destroy();
                reject(error);
            }
            else
                resolve(socket);
        };
        const onReady = () => done();
        const onError = (error) => done(error);
        const timer = setTimeout(() => done(new EwsHttpError('连接 Exchange 超时 / Timed out connecting to Exchange')), CONNECT_TIMEOUT_MS);
        socket.once(ready, onReady);
        socket.once('error', onError);
    });
}
/** A reused keep-alive socket the server had already closed: nothing reached Exchange. */
function staleSocket(error) {
    const code = error?.code;
    return error?.reusedSocket === true && (code === 'ECONNRESET' || code === 'EPIPE');
}
export class EwsHttpSession {
    endpoint;
    options;
    url;
    host;
    port;
    agent;
    /** The scheme the server accepted; probed once per session in auto mode. */
    scheme;
    authFailedAt;
    /** The NetBIOS domain the server named in its NTLM challenge. */
    serverDomain;
    closed = false;
    constructor(endpoint, options = {}) {
        this.endpoint = endpoint;
        this.options = options;
        this.url = new URL(endpoint.url);
        this.host = this.url.hostname.replace(/^\[(.*)\]$/, '$1');
        this.port = Number(this.url.port) || (this.url.protocol === 'https:' ? 443 : 80);
        // Free sockets close after 30 s, before IIS drops idle connections (120 s).
        this.agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1, scheduling: 'lifo', timeout: 30000 });
        this.agent.createConnection = (_options, callback) => {
            this.connect().then(socket => callback(null, socket), error => callback(error instanceof Error ? error : new Error(String(error))));
            return undefined;
        };
        if (endpoint.auth === 'basic')
            this.scheme = 'basic';
        if (endpoint.auth === 'ntlm')
            this.scheme = 'ntlm';
    }
    async connect() {
        if (this.closed)
            throw new EwsHttpError('Exchange 账号已关闭，请重试 / The Exchange account was closed; retry');
        const { proxyUrl: proxy } = resolveNetwork(this.endpoint.network, {
            protocol: 'ews', host: this.host, port: this.port, secure: this.url.protocol === 'https:',
        }, this.options.env ?? process.env);
        // Only the proxy's host:port is ever shown; its URL may carry credentials.
        const via = proxy ? new URL(proxy).host : undefined;
        let tunnel;
        if (proxy) {
            try {
                tunnel = await openProxiedSocket(proxy, this.host, this.port, { timeoutMs: CONNECT_TIMEOUT_MS });
            }
            catch (error) {
                throw new EwsHttpError('经代理 ' + via + ' 连接 Exchange 失败（' + String(error?.message ?? error).slice(0, 200) + '）。'
                    + PROXY_HINT_ZH + ' / Connecting to Exchange through the proxy ' + via + ' failed. ' + PROXY_HINT_EN);
            }
        }
        if (this.url.protocol === 'http:') {
            if (tunnel)
                return tunnel;
            return await settle(connectTcp({ host: this.host, port: this.port }), 'connect');
        }
        const socket = connectTls({
            ...(tunnel ? { socket: tunnel } : { host: this.host, port: this.port }),
            servername: isIP(this.host) === 0 ? this.host : undefined,
            ALPNProtocols: ['http/1.1'],
            ...mailTlsOptions(),
            ...this.options.tls,
        });
        try {
            return await settle(socket, 'secureConnect');
        }
        catch (error) {
            tunnel?.destroy();
            // A proxy that cannot reach an intranet host often fails here instead of at CONNECT.
            if (via && error && typeof error === 'object')
                error.viaProxy = via;
            throw error;
        }
    }
    send(body, authorization, signal, limit) {
        return new Promise((resolve, reject) => {
            const req = request({
                agent: this.agent,
                method: 'POST',
                host: this.host,
                port: this.port,
                path: this.url.pathname + this.url.search,
                signal,
                headers: {
                    host: this.url.host,
                    'content-type': 'text/xml; charset=utf-8',
                    'content-length': String(body.length),
                    accept: 'text/xml',
                    'user-agent': 'dsh-email',
                    ...(this.endpoint.mailbox ? { 'x-anchormailbox': this.endpoint.mailbox } : {}),
                    ...(authorization ? { authorization } : {}),
                },
            }, res => {
                // Node detaches the socket from the response before 'end'; keep it for the NTLM checks.
                const socket = res.socket;
                const certificate = typeof socket?.getPeerCertificate === 'function'
                    ? socket.getPeerCertificate(true)?.raw
                    : undefined;
                const chunks = [];
                let size = 0;
                res.on('data', (chunk) => {
                    size += chunk.length;
                    if (size > limit) {
                        req.destroy(new EwsHttpError('Exchange 响应过大，已停止读取 / The Exchange response is too large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    challenges: parseAuthenticate(res.headersDistinct['www-authenticate'] ?? []),
                    body: Buffer.concat(chunks),
                    socket,
                    ...(certificate && certificate.length > 0 ? { certificate } : {}),
                }));
                res.on('error', reject);
            });
            let written = false;
            req.on('finish', () => { written = true; });
            req.on('error', error => {
                if (req.reusedSocket)
                    error.reusedSocket = true;
                // Once a SOAP body has left, Exchange may have acted on it.
                if (written && body.length > 0)
                    error.afterRequest = true;
                reject(error);
            });
            req.end(body);
        });
    }
    /** One request; repeated once on a fresh connection when it only met a stale keep-alive socket. */
    async sendFresh(body, authorization, signal, limit, retry) {
        try {
            return await this.send(body, authorization, signal, limit);
        }
        catch (error) {
            if (!retry || !staleSocket(error) || signal.aborted)
                throw error;
            return await this.send(body, authorization, signal, limit);
        }
    }
    basicAllowed() {
        return this.url.protocol === 'https:' || isLoopback(this.host);
    }
    basic() {
        if (!this.basicAllowed())
            throw new EwsHttpError('Basic 认证只能用于 HTTPS 地址 / Basic authentication requires an HTTPS address');
        return 'Basic ' + Buffer.from(this.endpoint.login + ':' + this.endpoint.password, 'utf8').toString('base64');
    }
    /** Learn the offered schemes: an empty POST without credentials. */
    async probe(signal) {
        const reply = await this.sendFresh(EMPTY, undefined, signal, 64 * 1024, true);
        if (reply.status !== 401) {
            if (reply.status >= 300 && reply.status < 400)
                throw new EwsHttpError(this.failure(reply), reply.status);
            return 'none';
        }
        const offered = new Set(reply.challenges.map(item => item.scheme));
        if (offered.has('ntlm'))
            return 'ntlm';
        if (offered.has('negotiate'))
            return 'negotiate';
        if (offered.has('basic') && this.basicAllowed())
            return 'basic';
        const names = [...offered].join(', ') || 'unknown';
        throw new EwsHttpError('Exchange 只提供 ' + names + ' 认证，本插件支持 NTLM 与 Basic / Exchange offers only ' + names + ' authentication; NTLM and Basic are supported', 401);
    }
    async ntlm(scheme, body, signal, limit) {
        const label = scheme === 'negotiate' ? 'Negotiate' : 'NTLM';
        const negotiate = negotiateMessage();
        // The first leg has no body and changes nothing, so a stale socket is retried safely.
        const first = await this.sendFresh(EMPTY, label + ' ' + negotiate.toString('base64'), signal, 64 * 1024, true);
        if (first.status !== 401)
            throw new EwsHttpError(this.failure(first), first.status);
        const token = first.challenges.find(item => item.scheme === scheme && item.token)?.token;
        if (!token) {
            // Some servers offer NTLM only inside Negotiate.
            if (scheme === 'ntlm' && first.challenges.some(item => item.scheme === 'negotiate'))
                return this.ntlm('negotiate', body, signal, limit);
            // No password was checked yet, so this is not a failed sign-in.
            const names = [...new Set(first.challenges.map(item => item.scheme))].join(', ') || 'unknown';
            throw new EwsHttpError('Exchange 没有接受 NTLM 登录（服务器提供：' + names + '）；可在高级设置把「Exchange 登录方式」改为 Basic / Exchange did not accept NTLM (offered: ' + names + '); you can switch the sign-in method to Basic', 401);
        }
        const raw = Buffer.from(token, 'base64');
        if (!raw.subarray(0, 8).equals(Buffer.from('NTLMSSP\0', 'latin1'))) {
            throw new EwsHttpError('Exchange 要求 Kerberos 登录，本插件支持 NTLM；请让管理员为 EWS 启用 NTLM / Exchange requires Kerberos; ask your administrator to enable NTLM for EWS', 401);
        }
        const challenge = parseChallengeMessage(raw);
        // MsvAvNbDomainName: the server's own domain, named in the sign-in hint after a 401.
        const nbDomain = challenge.pairs.find(pair => pair.id === 2)?.value.toString('utf16le').trim();
        if (nbDomain && /^[^\\/:*?"<>|\s]{1,15}$/.test(nbDomain))
            this.serverDomain = nbDomain;
        const { user, domain } = splitNtlmLogin(this.endpoint.login);
        const authenticate = authenticateMessage(negotiate, challenge, {
            user, domain, password: this.endpoint.password, ...(this.endpoint.workstation ? { workstation: this.endpoint.workstation } : {}),
        }, {
            ...(first.certificate ? { channelBinding: tlsChannelBinding(first.certificate) } : {}),
            targetName: 'HTTP/' + this.host,
        });
        const second = await this.send(body, label + ' ' + authenticate.toString('base64'), signal, limit);
        if (second.status === 401 && second.socket !== first.socket) {
            throw new EwsHttpError('Exchange 在 NTLM 认证中途换了连接；如经过代理，请确认代理保持连接 / The connection changed during NTLM authentication; if a proxy is in the way, make sure it keeps connections open', 401);
        }
        return second;
    }
    /** POST one SOAP request; resolves with the XML of a 200 or SOAP-fault 500 response. */
    async post(xml, signal, options = {}) {
        if (this.closed)
            throw new EwsHttpError('Exchange 账号已关闭，请重试 / The Exchange account was closed; retry');
        if (this.authFailedAt !== undefined && Date.now() - this.authFailedAt < AUTH_BACKOFF_MS) {
            throw new EwsHttpError('Exchange 刚刚拒绝了这个密码，为避免域账号被锁定，5 分钟内不再自动登录；请核对登录名和密码后再「测试连接」 / Exchange just refused this password. To avoid locking the domain account, sign-in pauses for 5 minutes; check the login and password, then test the connection.', 401);
        }
        const limit = options.limit ?? 8 * 1024 * 1024;
        const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(options.timeoutMs ?? 60000)]);
        const body = Buffer.from(xml, 'utf8');
        const scheme = this.scheme ?? await this.probe(combined);
        let reply;
        try {
            reply = scheme === 'basic' ? await this.sendFresh(body, this.basic(), combined, limit, options.idempotent === true)
                : scheme === 'none' ? await this.sendFresh(body, undefined, combined, limit, options.idempotent === true)
                    : await this.ntlm(scheme, body, combined, limit);
        }
        catch (error) {
            if (options.idempotent !== true && !combined.aborted && error?.afterRequest === true) {
                throw new EwsHttpError('与 Exchange 的连接在请求发出后中断，无法确认服务器是否已处理；如果是在发信，请先查看「已发送邮件」再决定是否重发 / The connection to Exchange dropped after the request was sent, so it may or may not have been processed. If you were sending, check Sent Items before resending.');
            }
            throw error;
        }
        if (reply.status === 200 || reply.status === 500) {
            const type = String(reply.headers['content-type'] ?? '');
            if (reply.status === 500 && !/xml/i.test(type))
                throw new EwsHttpError(this.failure(reply), reply.status);
            this.scheme = scheme;
            this.authFailedAt = undefined;
            return reply.body.toString('utf8');
        }
        if (reply.status === 401 && scheme !== 'none')
            this.authFailedAt = Date.now();
        throw new EwsHttpError(this.failure(reply, scheme), reply.status);
    }
    failure(reply, scheme) {
        const status = reply.status;
        if (status === 401)
            return this.signInFailure(reply, scheme);
        if (status === 403)
            return 'Exchange 拒绝访问 EWS（HTTP 403）：管理员可能为此邮箱关闭了 EWS / Exchange denied EWS access (HTTP 403); EWS may be disabled for this mailbox';
        if (status === 404)
            return 'EWS 地址不存在（HTTP 404）：请核对服务器地址，通常是 https://邮件服务器/EWS/Exchange.asmx / EWS was not found (HTTP 404); check the server address';
        if (status >= 300 && status < 400) {
            let target = '';
            try {
                target = new URL(String(reply.headers.location ?? ''), this.url).host;
            }
            catch { /* no usable Location */ }
            return 'EWS 地址返回了跳转（HTTP ' + status + (target ? ' → ' + target : '') + '），为免把密码发给其他地址不会跟随；请填写最终的 EWS 地址 / EWS redirected (HTTP ' + status + '); enter the final EWS address';
        }
        if (status === 503 || status === 429)
            return 'Exchange 暂时繁忙（HTTP ' + status + '），请稍后重试 / Exchange is busy; retry later';
        if (status === 413)
            return 'Exchange 拒收这么大的请求（HTTP 413）：请减小附件，邮件没有发出 / The request is too large for Exchange (HTTP 413); reduce the attachments. Nothing was sent.';
        return 'Exchange 请求失败（HTTP ' + status + '） / The Exchange request failed (HTTP ' + status + ')';
    }
    /** The likeliest causes of a refused sign-in, most likely first. */
    signInFailure(reply, scheme) {
        const login = this.endpoint.login;
        const local = login.includes('@') && !login.includes('\\') ? login.slice(0, login.indexOf('@')) : '';
        // Many domains use a UPN or DOMAIN\user that is not the email address.
        const loginZh = local && this.serverDomain
            ? '现在用 ' + login + ' 登录；服务器所在的域是 ' + this.serverDomain + '，可以把「Windows 登录名」改成「' + this.serverDomain + '\\' + local + '」（换成你登录公司电脑用的用户名）。'
            : '登录名可写「域\\用户名」或 UPN（user@公司域名）。';
        const loginEn = local && this.serverDomain
            ? ' The server\'s domain is ' + this.serverDomain + '; try ' + this.serverDomain + '\\' + local + ' (your Windows user name) as the Windows sign-in name.'
            : ' Use DOMAIN\\user or a UPN.';
        const basic = scheme !== 'basic' && this.basicAllowed() && reply.challenges.some(item => item.scheme === 'basic');
        // Extended Protection binds NTLM to the server certificate, so HTTPS scanning makes a right password fail.
        const intercepted = scheme !== 'basic' && this.url.protocol === 'https:';
        return 'Exchange 拒绝登录（HTTP 401）：请核对密码和登录名。' + loginZh
            + (basic ? '如果管理员开启了 Basic，也可以在高级设置把「Exchange 登录方式」改为 Basic。' : '')
            + (intercepted ? '如果密码确认无误，检查杀毒软件或代理是否在解密 HTTPS：Exchange 的扩展保护会拒绝这类连接。' : '')
            + ' / Exchange rejected the sign-in (HTTP 401): check the password and the sign-in name.' + loginEn
            + (basic ? ' If Basic is enabled, try the Basic sign-in method.' : '')
            + (intercepted ? ' If the password is right, check whether antivirus or a proxy decrypts HTTPS; Extended Protection rejects such connections.' : '');
    }
    close() {
        this.closed = true;
        this.agent.destroy();
    }
}
