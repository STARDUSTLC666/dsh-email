import { homedir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { createOAuthFetcher, oauthNetworkContext } from './network.js';
import { graphRequest } from './graph-sdk.js';
import { readOAuth2Document, writeOAuth2Document } from './oauth2-storage.js';
import { readBoundedText } from './loopback-oauth.js';
import { redactCredentials } from './credential-redaction.js';
import { normalizeGraphLoginUser } from './config.js';
export const GRAPH_SCOPES = ['offline_access', 'https://graph.microsoft.com/User.Read', 'https://graph.microsoft.com/Mail.Send'];
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0/';
const GRAPH = 'https://graph.microsoft.com/v1.0/';
const binding = (cfg) => JSON.stringify([cfg.user.trim().toLowerCase(), cfg.clientId?.trim() ?? '', (cfg.graphLoginUser?.trim() || cfg.user.trim()).toLowerCase()]);
const fail = (code, message) => Object.assign(new Error(message), { code });
const timeoutSignal = (signal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
function grant(scope) {
    if (typeof scope !== 'string')
        throw fail('GRAPH_SCOPE_REQUIRED', 'Graph 未返回权限清单，请重新授权 User.Read 和 Mail.Send。');
    const scopes = scope.toLowerCase().split(/\s+/).map(s => s.replace('https://graph.microsoft.com/', ''));
    if (!['user.read', 'mail.send'].every(s => scopes.includes(s)))
        throw fail('GRAPH_SCOPE_REQUIRED', '请在应用注册中添加 Microsoft Graph 的 User.Read 和 Mail.Send 委托权限，再授权发信。');
}
export class GraphOAuth {
    deps;
    pending = new Map();
    starting = new Map();
    polling = new WeakMap();
    refreshing = new Map();
    generation = new Map();
    fetcher;
    constructor(deps) {
        this.deps = deps;
        this.fetcher = createOAuthFetcher(deps);
    }
    now() { return (this.deps.now ?? Date.now)(); }
    checked(cfg) {
        if (!cfg.clientId?.trim())
            throw fail('GRAPH_CLIENT_REQUIRED', 'Graph 发信请填写自己的 Microsoft Entra 应用客户端 ID，并启用公共客户端流。');
        if (!cfg.user?.trim())
            throw fail('GRAPH_ACCOUNT_REQUIRED', '请先填写 Outlook 邮箱。');
        normalizeGraphLoginUser(cfg.graphLoginUser);
    }
    entry(name, cfg) {
        const e = this.deps.read().accounts[name];
        return e && binding(e) === binding(cfg) && typeof e.accessToken === 'string' && !!e.accessToken && typeof e.refreshToken === 'string' && !!e.refreshToken && Number.isFinite(e.expiresAt) ? e : undefined;
    }
    state(name, cfg) {
        if (this.entry(name, cfg))
            return 'logged-in';
        const p = this.pending.get(name);
        if (p && p.expiresAt > this.now() && p.binding === binding(cfg))
            return 'pending';
        return 'none';
    }
    cancel(name) { this.pending.delete(name); this.starting.delete(name); this.generation.set(name, {}); }
    clear(name) {
        this.cancel(name);
        const store = this.deps.read();
        if (!Object.hasOwn(store.accounts, name))
            return;
        delete store.accounts[name];
        this.deps.write(store);
    }
    dispose() { for (const name of new Set([...this.pending.keys(), ...this.starting.keys(), ...this.generation.keys()]))
        this.cancel(name); }
    async post(name, cfg, endpoint, fields) {
        const response = await this.fetcher(oauthNetworkContext(name, cfg), AUTHORITY + endpoint, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), signal: timeoutSignal() }, cfg.proxy);
        let doc;
        try {
            doc = JSON.parse(await readBoundedText(response, 65536));
        }
        catch {
            throw fail('GRAPH_LOGIN_RESPONSE', 'Graph 登录响应无效，请重新授权。');
        }
        if (!doc || typeof doc !== 'object' || Array.isArray(doc))
            throw fail('GRAPH_LOGIN_RESPONSE', 'Graph 登录响应无效。');
        return { response, doc };
    }
    async start(name, cfg) {
        this.checked(cfg);
        this.cancel(name);
        const marker = {};
        this.starting.set(name, marker);
        const frozen = structuredClone(cfg);
        try {
            const { response, doc } = await this.post(name, frozen, 'devicecode', { client_id: cfg.clientId.trim(), scope: GRAPH_SCOPES.join(' ') });
            if (this.starting.get(name) !== marker)
                throw fail('GRAPH_LOGIN_CANCELLED', 'Graph 授权已取消或被替换。');
            if (!response.ok || typeof doc.device_code !== 'string' || typeof doc.user_code !== 'string')
                throw fail('GRAPH_LOGIN_FAILED', 'Graph 授权启动失败，请核对客户端 ID、公共客户端流和个人账号支持。');
            const url = typeof doc.verification_uri === 'string' ? doc.verification_uri : '';
            const parsed = new URL(url);
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !['microsoft.com', 'www.microsoft.com', 'login.microsoft.com', 'login.microsoftonline.com'].includes(parsed.hostname))
                throw fail('GRAPH_LOGIN_RESPONSE', 'Graph 登录网址无效。');
            const seconds = typeof doc.expires_in === 'number' && Number.isFinite(doc.expires_in) ? Math.min(1800, Math.max(1, doc.expires_in)) : 900;
            const interval = typeof doc.interval === 'number' && Number.isFinite(doc.interval) ? Math.min(60, Math.max(1, doc.interval)) : 5;
            this.pending.set(name, { cfg: frozen, binding: binding(frozen), device: doc.device_code, expiresAt: this.now() + seconds * 1000, interval });
            return { flow: 'device', url, code: doc.user_code, interval, expiresIn: seconds };
        }
        finally {
            if (this.starting.get(name) === marker)
                this.starting.delete(name);
        }
    }
    async verify(name, cfg, token) {
        const response = await this.fetcher(oauthNetworkContext(name, cfg), GRAPH + 'me?$select=mail,userPrincipalName', { redirect: 'error', headers: { authorization: 'Bearer ' + token }, signal: timeoutSignal() }, cfg.proxy);
        if (!response.ok)
            throw fail('GRAPH_IDENTITY_FAILED', 'Graph 邮箱身份校验失败，请确认 User.Read 委托权限。');
        let value;
        try {
            value = JSON.parse(await readBoundedText(response, 65536));
        }
        catch {
            throw fail('GRAPH_IDENTITY_RESPONSE', 'Graph 身份响应格式无效，请重试授权。');
        }
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw fail('GRAPH_IDENTITY_RESPONSE', 'Graph 身份响应格式无效，请重试授权。');
        const me = value;
        const addresses = [me.mail, me.userPrincipalName].filter((v) => typeof v === 'string').map(v => v.trim().toLowerCase());
        const expected = normalizeGraphLoginUser(cfg.graphLoginUser) || cfg.user.trim();
        if (addresses.includes(expected.toLowerCase()))
            return;
        // Profile strings alone do not establish that two mailboxes belong to different accounts.
        // Show only these bounded identity fields; never include the token or the full response.
        const shown = (field) => {
            if (field === undefined)
                return '(缺失)';
            if (field === null || typeof field === 'string' && !field.trim())
                return '(空)';
            if (typeof field !== 'string')
                return '(类型异常)';
            return redactCredentials(field).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 254);
        };
        const incomplete = [me.mail, me.userPrincipalName].some(v => typeof v !== 'string' || !v.trim());
        const detail = '卡片预期邮箱：' + shown(cfg.user) + '；微软登录邮箱：' + shown(expected) + '；Graph mail：' + shown(me.mail) + '；Graph userPrincipalName：' + shown(me.userPrincipalName) + '。';
        throw fail(incomplete ? 'GRAPH_IDENTITY_INCOMPLETE' : 'GRAPH_IDENTITY_UNCONFIRMED', (incomplete ? 'Graph 身份字段未完整返回，当前邮箱身份待核实。' : 'Graph 返回地址与卡片邮箱未匹配，当前邮箱身份待核实，可能涉及账号别名。') + detail + '本次 Graph 授权未保存；请保留这条身份对照供排查。');
    }
    save(name, cfg, doc, oldRefresh) {
        const refresh = typeof doc.refresh_token === 'string' && doc.refresh_token ? doc.refresh_token : oldRefresh;
        if (typeof doc.access_token !== 'string' || !doc.access_token || !refresh)
            throw fail('GRAPH_TOKEN_MISSING', 'Graph 未返回有效令牌，请重新授权。');
        const seconds = typeof doc.expires_in === 'number' && Number.isFinite(doc.expires_in) ? Math.max(0, doc.expires_in) : 0;
        const store = this.deps.read();
        const graphLoginUser = normalizeGraphLoginUser(cfg.graphLoginUser);
        store.accounts[name] = { user: cfg.user.trim(), ...(graphLoginUser ? { graphLoginUser } : {}), clientId: cfg.clientId.trim(), accessToken: doc.access_token, refreshToken: refresh, expiresAt: this.now() + seconds * 1000 };
        this.deps.write(store);
        return doc.access_token;
    }
    async poll(name, cfg) {
        const p = this.pending.get(name);
        if (!p || p.binding !== binding(cfg))
            throw fail('GRAPH_LOGIN_REQUIRED', '请先开始当前账号的 Graph 授权。');
        const previous = this.polling.get(p);
        if (previous)
            return previous;
        const task = this.finishPoll(name, cfg);
        this.polling.set(p, task);
        try {
            return await task;
        }
        finally {
            if (this.polling.get(p) === task)
                this.polling.delete(p);
        }
    }
    async finishPoll(name, cfg) {
        const p = this.pending.get(name);
        if (!p || p.binding !== binding(cfg))
            throw fail('GRAPH_LOGIN_REQUIRED', '请先开始当前账号的 Graph 授权。');
        if (p.expiresAt <= this.now()) {
            this.cancel(name);
            throw fail('GRAPH_LOGIN_EXPIRED', 'Graph 设备码已过期，请重新授权。');
        }
        const { response, doc } = await this.post(name, p.cfg, 'token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: p.cfg.clientId.trim(), device_code: p.device });
        if (this.pending.get(name) !== p)
            throw fail('GRAPH_LOGIN_CANCELLED', 'Graph 授权已取消。');
        if (doc.error === 'authorization_pending' || doc.error === 'slow_down') {
            if (doc.error === 'slow_down')
                p.interval = Math.min(60, p.interval + 5);
            return { status: 'pending', interval: p.interval };
        }
        try {
            if (!response.ok)
                throw fail('GRAPH_LOGIN_FAILED', 'Graph 授权失败或设备码失效，请重新授权。');
            grant(doc.scope);
            if (typeof doc.access_token !== 'string' || !doc.access_token)
                throw fail('GRAPH_TOKEN_MISSING', 'Graph 未返回访问令牌。');
            await this.verify(name, p.cfg, doc.access_token);
            if (this.pending.get(name) !== p || p.expiresAt <= this.now())
                throw fail('GRAPH_LOGIN_CANCELLED', 'Graph 授权已取消或过期。');
            this.save(name, p.cfg, doc);
            return { status: 'ok', user: p.cfg.user };
        }
        finally {
            if (this.pending.get(name) === p)
                this.pending.delete(name);
        }
    }
    async token(name, cfg) {
        this.checked(cfg);
        const e = this.entry(name, cfg);
        if (!e)
            throw fail('GRAPH_LOGIN_REQUIRED', '请在账号卡片中完成 Graph 发信授权（Mail.Send）。收信登录保持独立。');
        if (e.expiresAt - this.now() > 120000)
            return e.accessToken;
        const key = JSON.stringify([name, binding(cfg)]);
        const existing = this.refreshing.get(key);
        if (existing)
            return existing;
        if (!this.generation.has(name))
            this.generation.set(name, {});
        const generation = this.generation.get(name), refresh = e.refreshToken;
        const task = (async () => {
            const { response, doc } = await this.post(name, cfg, 'token', { grant_type: 'refresh_token', client_id: cfg.clientId.trim(), refresh_token: refresh, scope: GRAPH_SCOPES.join(' ') });
            if (this.generation.get(name) !== generation || this.entry(name, cfg)?.refreshToken !== refresh)
                throw fail('GRAPH_LOGIN_CHANGED', 'Graph 登录已更新，请重新尝试。');
            if (!response.ok) {
                if (doc.error === 'invalid_grant') {
                    const store = this.deps.read();
                    delete store.accounts[name];
                    this.deps.write(store);
                }
                throw fail('GRAPH_RELOGIN_REQUIRED', 'Graph 登录已失效或刷新失败，请重新授权发信。');
            }
            if (doc.scope !== undefined)
                grant(doc.scope);
            return this.save(name, cfg, doc, refresh);
        })();
        this.refreshing.set(key, task);
        try {
            return await task;
        }
        finally {
            if (this.refreshing.get(key) === task)
                this.refreshing.delete(key);
        }
    }
}
function graphFile() { return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'data', 'dsh-email', 'graph-oauth2-tokens.json'); }
function readStore() {
    let value;
    try {
        value = readOAuth2Document(graphFile());
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return { version: 1, accounts: {} };
        throw error;
    }
    if (!value || typeof value !== 'object' || value.version !== 1 || !value.accounts || typeof value.accounts !== 'object' || Array.isArray(value.accounts))
        throw fail('GRAPH_STORE_INVALID', 'Graph 登录数据损坏，请保留原文件后重新授权。');
    return value;
}
export const graphHttp = {};
export const graphOAuth = new GraphOAuth({ read: readStore, write: store => writeOAuth2Document(graphFile(), store), get fetch() { return graphHttp.fetch; }, get proxyFetch() { return graphHttp.proxyFetch; } });
function submissionReceipt(response, mail) {
    const submission = { transport: 'graph', status: 202, recipients: mail.envelope.map(r => r.address) };
    for (const [header, key] of [['request-id', 'requestId'], ['client-request-id', 'clientRequestId']]) {
        const value = response.headers.get(header);
        if (value && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))
            submission[key] = value.toLowerCase();
    }
    const date = response.headers.get('date');
    if (date && date.length <= 64 && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} [A-Za-z]{3} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(date) && Number.isFinite(Date.parse(date)))
        submission.date = new Date(date).toISOString();
    return submission;
}
/** The caller has already consumed the coordinator's one-use permit. This sink never retries sendMail. */
export async function sendGraphMessage(name, cfg, mail, thread, signal, deps = graphHttp, beforeSend) {
    if (signal?.aborted)
        return { state: 'blocked', precommit: true, reason: 'GRAPH_CANCELLED' };
    const threaded = !!thread.inReplyTo || !!thread.references;
    if (threaded && mail.envelope.some(r => r.field === 'bcc'))
        return { state: 'blocked', precommit: true, reason: 'GRAPH_THREAD_BCC_UNSUPPORTED' };
    const recipients = (field) => mail.envelope.filter(r => r.field === field).map(r => ({ emailAddress: { address: r.address, ...(r.name ? { name: r.name } : {}) } }));
    let body, contentType;
    if (mail.attachments.some(f => f.content.length >= 3 * 1024 * 1024))
        return { state: 'blocked', precommit: true, reason: 'GRAPH_MESSAGE_TOO_LARGE' };
    if (threaded) {
        const info = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail({ from: { address: cfg.user, name: cfg.senderName ?? '' }, to: mail.envelope.filter(r => r.field === 'to').map(r => ({ address: r.address, name: r.name ?? '' })), cc: mail.envelope.filter(r => r.field === 'cc').map(r => ({ address: r.address, name: r.name ?? '' })), subject: mail.subject, text: mail.text, html: mail.html, inReplyTo: typeof thread.inReplyTo === 'string' ? thread.inReplyTo : undefined, references: Array.isArray(thread.references) ? thread.references.map(String) : typeof thread.references === 'string' ? thread.references : undefined, attachments: mail.attachments.map((f, i) => ({ filename: f.filename, content: f.content, ...(mail.html?.includes('src="cid:img' + (i + 1) + '"') ? { cid: 'img' + (i + 1), contentDisposition: 'inline' } : {}) })), disableFileAccess: true, disableUrlAccess: true });
        if (!Buffer.isBuffer(info.message))
            throw fail('GRAPH_MIME_FAILED', 'Graph 邮件内容生成失败。');
        body = info.message.toString('base64');
        contentType = 'text/plain';
    }
    else {
        body = JSON.stringify({ message: { subject: mail.subject, from: { emailAddress: { address: cfg.user, ...(cfg.senderName ? { name: cfg.senderName } : {}) } }, body: { contentType: mail.html ? 'HTML' : 'Text', content: mail.html ?? mail.text }, toRecipients: recipients('to'), ccRecipients: recipients('cc'), bccRecipients: recipients('bcc'), attachments: mail.attachments.map((f, i) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.filename, contentBytes: f.content.toString('base64'), ...(mail.html?.includes('src="cid:img' + (i + 1) + '"') ? { isInline: true, contentId: 'img' + (i + 1) } : {}) })) }, saveToSentItems: true });
        contentType = 'application/json';
    }
    if (Buffer.byteLength(body) > 4 * 1024 * 1024 - 65536)
        return { state: 'blocked', precommit: true, reason: 'GRAPH_MESSAGE_TOO_LARGE' };
    let token;
    try {
        token = await (deps.token ?? ((n, c) => graphOAuth.token(n, c)))(name, cfg);
    }
    catch (error) {
        const code = error.code;
        return { state: 'blocked', precommit: true, reason: code && /^GRAPH_[A-Z_]+$/.test(code) ? code : 'GRAPH_LOGIN_REQUIRED' };
    }
    if (signal?.aborted)
        return { state: 'blocked', precommit: true, reason: 'GRAPH_CANCELLED' };
    await beforeSend?.();
    let response;
    try {
        const fetcher = createOAuthFetcher(deps);
        response = await graphRequest('/me/sendMail', {}, 'POST', {
            authorization: 'Bearer ' + token, 'content-type': contentType, 'client-request-id': mail.requestId, 'return-client-request-id': 'true',
        }, body, timeoutSignal(signal), (url, init) => fetcher(oauthNetworkContext(name, cfg), url.href, init, cfg.proxy));
    }
    catch {
        return { state: 'uncertain', reason: signal?.aborted ? 'GRAPH_CANCELLED' : 'GRAPH_RESULT_UNKNOWN' };
    }
    void response.body?.cancel().catch(() => { });
    if (response.status === 202)
        return { state: 'submitted', accepted: [], rejected: [], receipt: { messageId: '', submission: submissionReceipt(response, mail) }, reason: 'GRAPH_ACCEPTED' };
    if (response.status >= 400 && response.status < 500 && response.status !== 408)
        return { state: 'failed', precommit: true, reason: response.status === 401 ? 'GRAPH_RELOGIN_REQUIRED' : response.status === 403 ? 'GRAPH_PERMISSION_DENIED' : response.status === 429 ? 'GRAPH_THROTTLED' : response.status === 413 ? 'GRAPH_MESSAGE_TOO_LARGE' : 'GRAPH_REQUEST_REJECTED' };
    return { state: 'uncertain', reason: 'GRAPH_RESULT_UNKNOWN' };
}
