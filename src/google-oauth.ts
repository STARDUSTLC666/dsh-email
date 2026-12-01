/**
 * Google native desktop OAuth: PKCE through the shared loopback sign-in
 * (`loopback-oauth.ts`), issuer-bound tokens and single-flight refresh.
 *
 * The redirect stays `http://127.0.0.1:<port>/oauth/google/callback`: Google's
 * native-app guide lists the loopback IP literals (127.0.0.1 or [::1]) and
 * warns that `localhost` "may cause issues with client firewalls".
 *
 * Thunderbird mode (`oauthFlow: thunderbird`, no own `clientId`) swaps in
 * Mozilla's Google Desktop registration and secret (`googleOAuthClientOf`).
 * That client is a Desktop type, which accepts any loopback redirect; the host
 * stays 127.0.0.1 as recommended above, and the path is dropped so the
 * redirect is the bare `http://127.0.0.1:<port>` origin Thunderbird itself
 * sends. The endpoints are the ones this module already uses
 * (accounts.google.com/o/oauth2/v2/auth, oauth2.googleapis.com/token); Mozilla
 * lists the older aliases (/o/oauth2/auth, www.googleapis.com/oauth2/v3/token)
 * of the same Google authorization server. Every entry point normalises the
 * configuration first, so a raw settings card and a resolved account bind and
 * match identically, and the secret used for a refresh is always the one of
 * the application that minted the token.
 */
import type { OAuth2TokenEntry, OAuth2TokenStore } from './oauth2.js';
import { fetchWithProxy } from './proxy.js';
import { BoundedReadError, LoopbackOAuth, readBoundedText, type PastedCallbackResult } from './loopback-oauth.js';
import { googleOAuthClientOf, THUNDERBIRD_GOOGLE_CLIENT_ID } from './config.js';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_MAIL_SCOPE = 'https://mail.google.com/';
export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';
export interface GoogleAccount {
    user: string;
    clientId?: string;
    clientSecret?: string;
    oauthProvider?: 'google' | 'microsoft';
    /** `thunderbird` selects Thunderbird's Google registration when no clientId is named. */
    oauthFlow?: string;
    proxy?: string;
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
export class GoogleOAuthError extends Error {
}
/** Fill in the application the account actually signs in with (idempotent). */
const normalize = <T extends GoogleAccount>(cfg: T): T => ({ ...cfg, ...googleOAuthClientOf(cfg) });
/** Whether this login runs on Thunderbird's Google registration. */
const thunderbirdApp = (cfg: GoogleAccount) => cfg.oauthFlow === 'thunderbird' && cfg.clientId?.trim() === THUNDERBIRD_GOOGLE_CLIENT_ID;
const binding = (cfg: GoogleAccount) => JSON.stringify([cfg.user.trim().toLowerCase(), cfg.clientId?.trim(), cfg.clientSecret || '']);
const client = (cfg: GoogleAccount) => {
    const id = cfg.clientId?.trim() || '';
    if (!/^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(id))
        throw new GoogleOAuthError('请在 Google Cloud 创建 Desktop app 客户端，并填写 Google 客户端 ID / Enter a Google Desktop app client ID');
    return id;
};
const matches = (entry: OAuth2TokenEntry | undefined, cfg: GoogleAccount): entry is OAuth2TokenEntry => entry?.provider === 'google' && entry.clientId === cfg.clientId?.trim() && entry.user.trim().toLowerCase() === cfg.user.trim().toLowerCase();
const UNREACHABLE = '无法连接 Google 登录服务，请检查网络后重试；已有登录数据保留 / Google connection failed; existing login data kept';
export class GoogleOAuth {
    private readonly loop: LoopbackOAuth<GoogleAccount>;
    private readonly refreshing = new Map<string, Promise<string>>();
    private readonly fetcher: (input: string | URL, init?: RequestInit, proxy?: string) => Promise<Response>;
    private now: () => number;
    constructor(private readonly repo: Repository, dependencies: Dependencies = {}) {
        this.fetcher = dependencies.proxyFetch
            ?? (dependencies.fetch ? ((input, init) => dependencies.fetch!(input, init)) : ((input, init, proxy) => fetchWithProxy(input, init, proxy)));
        this.now = dependencies.now ?? Date.now;
        this.loop = new LoopbackOAuth<GoogleAccount>({
            callbackPath: cfg => thunderbirdApp(cfg) ? '' : GOOGLE_CALLBACK_PATH,
            redirectHost: '127.0.0.1',
            binding: cfg => binding(normalize(cfg)),
            authorizeUrl: (cfg, { state, challenge, redirect }) => {
                const url = new URL(GOOGLE_AUTH_URL);
                for (const [k, v] of Object.entries({ client_id: client(cfg), redirect_uri: redirect, response_type: 'code', scope: GOOGLE_MAIL_SCOPE + ' openid email', state, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', login_hint: cfg.user }))
                    url.searchParams.set(k, v);
                return url.href;
            },
            redeem: input => this.redeem(input),
            narrow: cfg => ({ user: cfg.user, ...(cfg.clientId !== undefined ? { clientId: cfg.clientId } : {}), ...(cfg.oauthFlow !== undefined ? { oauthFlow: cfg.oauthFlow } : {}) }),
            error: message => new GoogleOAuthError(message),
            isError: caught => caught instanceof GoogleOAuthError,
            fallback: '无法安全保存 Google 登录数据，已有文件保留 / Could not safely save Google login',
            doneText: 'Google 登录完成，请返回 DSH / Google sign-in complete; return to DSH',
        }, { now: () => this.now() });
    }
    cancel(name: string): void {
        this.loop.cancel(name);
    }
    dispose(): void {
        this.loop.dispose();
    }
    state(name: string, raw: GoogleAccount): {
        state: 'none' | 'pending' | 'logged-in';
        user?: string;
    } {
        const cfg = normalize(raw);
        if (this.loop.isPending(name, cfg))
            return { state: 'pending' };
        return matches(this.repo.read().accounts[name], cfg) ? { state: 'logged-in', user: cfg.user } : { state: 'none' };
    }
    async start(name: string, raw: GoogleAccount, current?: () => GoogleAccount | undefined): Promise<{
        url: string;
        expiresIn: number;
    }> {
        const cfg = normalize(raw);
        client(cfg);
        return this.loop.start(name, cfg, current === undefined ? undefined : () => {
            const latest = current();
            return latest === undefined ? undefined : normalize(latest);
        });
    }
    submitCallback(name: string, cfg: GoogleAccount, text: unknown): Promise<PastedCallbackResult> {
        return this.loop.submitCallback(name, normalize(cfg), text);
    }
    private async json(url: string, init?: RequestInit, proxy?: string): Promise<{
        response: Response;
        doc: Record<string, unknown>;
    }> {
        let result: Response;
        try {
            result = await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) }, proxy);
        }
        catch {
            throw new GoogleOAuthError(UNREACHABLE);
        }
        let text: string;
        try {
            text = await readBoundedText(result, 65536);
        }
        catch (error) {
            throw new GoogleOAuthError(error instanceof BoundedReadError && error.reason === 'too-large' ? 'Google 响应过大 / Google response too large' : UNREACHABLE);
        }
        let doc: Record<string, unknown>;
        try {
            doc = JSON.parse(text);
        }
        catch {
            throw new GoogleOAuthError('Google 返回了无效响应 / Invalid Google response');
        }
        if (!doc || typeof doc !== 'object' || Array.isArray(doc))
            throw new GoogleOAuthError('Google 返回了无效响应 / Invalid Google response');
        return { response: result, doc };
    }
    private validAccess(doc: Record<string, unknown>): string {
        if (typeof doc.access_token !== 'string' || !doc.access_token || doc.access_token.length > 8192)
            throw new GoogleOAuthError('Google 未返回有效访问令牌 / Google returned no usable access token');
        if (typeof doc.scope === 'string' && !doc.scope.split(/\s+/).includes(GOOGLE_MAIL_SCOPE))
            throw new GoogleOAuthError('授权缺少 Gmail IMAP/SMTP 权限 / Gmail mail scope was not granted');
        return doc.access_token;
    }
    /** Exchange the code, verify the mailbox, and return the store write. */
    private async redeem(input: { name: string; code: string; redirect: string; verifier: string; cfg: GoogleAccount; proxy?: string }): Promise<() => void> {
        const cfg = input.cfg;
        const parameters = { grant_type: 'authorization_code', client_id: client(cfg), code: input.code, redirect_uri: input.redirect, code_verifier: input.verifier, ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}) };
        const { response: result, doc } = await this.json(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(parameters) }, input.proxy);
        if (!result.ok)
            throw new GoogleOAuthError(thunderbirdApp(cfg)
                ? 'Google 授权码交换失败（Thunderbird 兼容模式），请重新登录；该方式可能已失效 / Google code exchange failed (Thunderbird compatibility mode); sign in again, this method may no longer work'
                : 'Google 授权码交换失败，请核对 Desktop app 客户端配置后重新登录 / Google code exchange failed; check Desktop app credentials');
        const accessToken = this.validAccess(doc), identity = await this.json(GOOGLE_USERINFO_URL, { headers: { authorization: 'Bearer ' + accessToken } }, input.proxy);
        if (!identity.response.ok || identity.doc.email_verified !== true || typeof identity.doc.email !== 'string' || identity.doc.email.toLowerCase() !== cfg.user.trim().toLowerCase())
            throw new GoogleOAuthError('登录邮箱与该账号不一致，未保存令牌 / Signed-in mailbox differs from this account; tokens were not saved');
        return () => {
            const store = this.repo.read(), previous = store.accounts[input.name], refreshToken = typeof doc.refresh_token === 'string' && doc.refresh_token ? doc.refresh_token : matches(previous, cfg) ? previous.refreshToken : '';
            if (!refreshToken || refreshToken.length > 8192)
                throw new GoogleOAuthError('Google 未返回离线刷新令牌，请重新授权 / Google returned no offline refresh token; grant consent again');
            store.accounts[input.name] = { provider: 'google', user: cfg.user.trim(), clientId: client(cfg), accessToken, refreshToken, expiresAt: this.now() + Math.max(0, Math.min(Number(doc.expires_in) || 0, 86400)) * 1000 };
            this.repo.write(store);
        };
    }
    poll(name: string, raw: GoogleAccount): {
        status: 'pending' | 'ok';
        user?: string;
    } {
        const cfg = normalize(raw);
        const view = this.loop.peek(name);
        if (view?.status === 'failed')
            throw new GoogleOAuthError(view.message || 'Google 登录失败 / Google sign-in failed');
        const state = this.state(name, cfg);
        if (state.state === 'logged-in')
            return { status: 'ok', user: cfg.user };
        if (state.state === 'pending')
            return { status: 'pending' };
        throw new GoogleOAuthError('请先开始 Google 登录 / Start Google sign-in first');
    }
    async accessToken(name: string, raw: GoogleAccount, force = false): Promise<string> {
        const cfg = normalize(raw);
        const entry = this.repo.read().accounts[name];
        if (!matches(entry, cfg))
            throw new GoogleOAuthError('尚未登录或 Google 账号/客户端已改变，请在设置中重新登录 / Sign in to this Google account in settings');
        if (!force && entry.accessToken && entry.expiresAt - this.now() > 120000)
            return entry.accessToken;
        const key = name + '|' + binding(cfg), running = this.refreshing.get(key);
        if (running)
            return running;
        const generation = this.loop.generationOf(name), task = (async () => {
            const { response: result, doc } = await this.json(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client(cfg), refresh_token: entry.refreshToken, ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}) }) }, cfg.proxy);
            const store = this.repo.read(), current = store.accounts[name];
            if (generation !== this.loop.generationOf(name) || !matches(current, cfg) || current.refreshToken !== entry.refreshToken)
                throw new GoogleOAuthError('Google 登录已改变，请重新操作 / Google login changed');
            if (!result.ok) {
                if (doc.error === 'invalid_grant') {
                    delete store.accounts[name];
                    this.repo.write(store);
                    throw new GoogleOAuthError('Google 登录已失效，请重新登录 / Google login expired; sign in again');
                }
                throw new GoogleOAuthError('Google 刷新失败，原登录数据保留，请稍后重试 / Google refresh failed; stored login was kept');
            }
            const accessToken = this.validAccess(doc);
            store.accounts[name] = { ...entry, accessToken, refreshToken: typeof doc.refresh_token === 'string' && doc.refresh_token ? doc.refresh_token : entry.refreshToken, expiresAt: this.now() + Math.max(0, Math.min(Number(doc.expires_in) || 0, 86400)) * 1000 };
            this.repo.write(store);
            return accessToken;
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
