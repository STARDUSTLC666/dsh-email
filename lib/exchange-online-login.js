import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { MicrosoftBrowserOAuth } from './microsoft-browser-oauth.js';
import { readOAuth2Document, writeOAuth2Document } from './oauth2-storage.js';
import { createOAuthFetcher, oauthNetworkContext } from './network.js';
import { readBoundedText } from './loopback-oauth.js';
import { assertGraphScopes, ExchangeOnlineGraph, graphScopes } from './exchange-online-graph.js';
const tokenUrl = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token';
const authorizeUrl = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize';
function normalizedClient(config) {
    const id = config.clientId?.trim().toLowerCase() ?? '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
        throw new Error('Enter an approved Microsoft Entra application (client) ID.');
    return id;
}
function checkedToken(value) {
    return typeof value === 'string' && value.length <= 32768 && /^[\x21-\x7e]+$/.test(value);
}
function tokenDocument(doc, write, previous) {
    const access = doc.access_token;
    const refresh = doc.refresh_token ?? previous?.refresh;
    const scope = doc.scope ?? previous?.scope;
    const seconds = Number(doc.expires_in);
    assertGraphScopes(scope, write);
    if (!checkedToken(access) || !checkedToken(refresh) || typeof scope !== 'string' || !Number.isFinite(seconds) || seconds < 1) {
        throw new Error('Microsoft Graph did not return usable delegated credentials.');
    }
    return { version: 1, access, refresh, scope, expiresAt: Date.now() + Math.min(seconds, 24 * 60 * 60) * 1000 };
}
export class ExchangeOnlineLogin {
    directory;
    proxyFetch;
    refreshed = new Map();
    readFlow;
    writeFlow;
    constructor(directory, proxyFetch) {
        this.directory = directory;
        this.proxyFetch = proxyFetch;
        this.readFlow = this.createFlow(false);
        this.writeFlow = this.createFlow(true);
    }
    createFlow(write) {
        return new MicrosoftBrowserOAuth({
            authorizeEndpoint: authorizeUrl,
            tokenEndpoint: tokenUrl,
            scopeText: graphScopes(write),
            proxyFetch: this.proxyFetch,
            verifyMailbox: async (user, token, proxy, scope, context = oauthNetworkContext(user, { proxy })) => {
                assertGraphScopes(scope, write);
                if (!checkedToken(token))
                    throw new Error('Invalid Microsoft Graph access token.');
                const fetcher = createOAuthFetcher({ proxyFetch: this.proxyFetch });
                await new ExchangeOnlineGraph(async () => token, false, proxy, (url, init, p) => fetcher(context, url, init, p)).verify(user);
            },
            persist: (name, login, response) => {
                const file = this.file(name, { ...login, write });
                const doc = tokenDocument(response, write);
                mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
                const unlock = lockfile.lockSync(file, { realpath: false });
                try {
                    writeOAuth2Document(file, doc);
                }
                finally {
                    unlock();
                }
                return doc.access;
            },
        });
    }
    file(name, config) {
        const hash = createHash('sha256').update(JSON.stringify([name, config.user.trim().toLowerCase(), normalizedClient(config), !!config.write])).digest('hex');
        return join(this.directory(), hash + '.json');
    }
    flow(config) { return config.write ? this.writeFlow : this.readFlow; }
    cancel(name) { this.readFlow.cancel(name); this.writeFlow.cancel(name); }
    dispose() { this.readFlow.dispose(); this.writeFlow.dispose(); }
    start(name, config, current) {
        const clientId = normalizedClient(config);
        this.cancel(name);
        return this.flow(config).start(name, { ...config, clientId }, () => {
            const next = current();
            if (!next || !!next.write !== !!config.write)
                return undefined;
            try {
                return { ...next, clientId: normalizedClient(next) };
            }
            catch {
                return undefined;
            }
        });
    }
    poll(name, config) { return this.flow(config).poll(name, { ...config, clientId: normalizedClient(config) }); }
    submit(name, config, text) { return this.flow(config).submitCallback(name, { ...config, clientId: normalizedClient(config) }, text); }
    state(name, config) {
        if (!config.clientId)
            return 'none';
        try {
            if (this.flow(config).flowState(name, { ...config, clientId: normalizedClient(config) }) === 'pending')
                return 'pending';
            return this.read(this.file(name, config), !!config.write) ? 'logged-in' : 'none';
        }
        catch {
            return 'none';
        }
    }
    read(file, write) {
        if (!existsSync(file))
            return undefined;
        const doc = readOAuth2Document(file);
        if (!doc || doc.version !== 1 || !checkedToken(doc.access) || !checkedToken(doc.refresh) || typeof doc.expiresAt !== 'number' || !Number.isFinite(doc.expiresAt))
            throw new Error('Microsoft Graph credentials are unavailable. Sign in again.');
        assertGraphScopes(doc.scope, write);
        return doc;
    }
    logout(name, config) {
        this.cancel(name);
        try {
            normalizedClient(config);
        }
        catch {
            return;
        } // Invalid IDs can never have a token file.
        for (const write of [false, true]) {
            const file = this.file(name, { ...config, write });
            if (!existsSync(file))
                continue;
            const unlock = lockfile.lockSync(file, { realpath: false });
            try {
                readOAuth2Document(file);
                unlinkSync(file);
            }
            finally {
                unlock();
            }
        }
    }
    async token(name, config) {
        const file = this.file(name, config);
        const prior = this.read(file, !!config.write);
        if (!prior)
            throw new Error('Sign in to the configured Microsoft 365 mailbox first.');
        if (prior.expiresAt > Date.now() + 120000)
            return prior.access;
        const running = this.refreshed.get(file);
        if (running)
            return running;
        const job = this.refresh(name, file, config).finally(() => this.refreshed.delete(file));
        this.refreshed.set(file, job);
        return job;
    }
    async refresh(name, file, config) {
        // Serialize renewals, but never hold the credential lock while waiting for the network.
        const unlock = await lockfile.lock(file + '.refresh', { realpath: false });
        try {
            const prior = this.read(file, !!config.write);
            if (!prior)
                throw new Error('Microsoft Graph sign-in was removed.');
            if (prior.expiresAt > Date.now() + 120000)
                return prior.access;
            let next;
            try {
                const fetcher = createOAuthFetcher({ proxyFetch: this.proxyFetch });
                const response = await fetcher(oauthNetworkContext(name, config), tokenUrl, {
                    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: normalizedClient(config), refresh_token: prior.refresh, scope: graphScopes(!!config.write) }).toString(),
                }, config.proxy);
                const body = JSON.parse(await readBoundedText(response, 65536));
                if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body))
                    throw new Error();
                next = tokenDocument(body, !!config.write, prior);
            }
            catch {
                throw new Error('Microsoft Graph could not renew authorization. Check your connection or sign in again.');
            }
            // An account edit, logout or new login may have won the race against this request.
            const release = lockfile.lockSync(file, { realpath: false });
            try {
                const current = this.read(file, !!config.write);
                if (!current || current.refresh !== prior.refresh || current.access !== prior.access || current.expiresAt !== prior.expiresAt) {
                    throw new Error('Microsoft Graph sign-in changed during renewal.');
                }
                writeOAuth2Document(file, next);
                return next.access;
            }
            finally {
                release();
            }
        }
        finally {
            await unlock();
        }
    }
}
export const graphLogin = new ExchangeOnlineLogin(() => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'data', 'dsh-email', 'graph-oauth'));
export const graphAuth = (cfg) => ({ user: cfg.user, clientId: cfg.clientId, proxy: cfg.proxy, network: cfg.network, write: cfg.graphWrite });
