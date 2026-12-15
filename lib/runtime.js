/** Live settings, account-pool ownership, and independent tool/web watch cursors. */
import { clampInt, mergeAccountDefaults, presetNamesIn, resolveEmailSettings, serializeAccountsYaml } from './config.js';
import { messageOf } from './mail-client.js';
import { EmailService } from './mail-service.js';
import { EmailSettingsSchema, SETTINGS_NAMESPACE, toEmailConfig, toSettingsBase, validateSettingsValue } from './settings.js';
import { liveConfig } from './host-config.js';
import { createHash } from 'node:crypto';
import { DraftStore } from './draft-store.js';
import { OutgoingCoordinator } from './outgoing-coordinator.js';
import { createMailInvocationBroker, readPreparedMail } from './approval.js';
import { recentNetworkRecords } from './network.js';
function fingerprintSettings(settings) {
    return JSON.stringify({
        accounts: [...settings.accounts.entries()].map(([name, account]) => [name, account]),
        defaultAccount: settings.defaultAccount,
        sendApproval: settings.sendApproval,
        maxBodyChars: settings.maxBodyChars,
        downloadDir: settings.downloadDir,
        downloadDirExplicit: settings.downloadDirExplicit,
        maxAttachmentBytes: settings.maxAttachmentBytes,
        bodySearchFallback: settings.bodySearchFallback,
        bodySearchLimit: settings.bodySearchLimit,
        idleTimeoutMs: settings.idleTimeoutMs,
    });
}
/** Register live settings and own exactly one pool for their effective value. */
export function createEmailRuntime(ctx, config, createPool = settings => new EmailService(settings), options = {}) {
    config = liveConfig(config);
    const legacy = typeof ctx.settings.register === 'function';
    const namespace = legacy ? SETTINGS_NAMESPACE : ctx.fiber?.entry?.options.id ?? 'tool-email';
    const settingsScope = legacy ? ctx.settings.register(SETTINGS_NAMESPACE, EmailSettingsSchema, {
        base: toSettingsBase(config),
        applies: 'live',
        // The provider dropdown offers the custom preset names beside the built-ins,
        // so validation must accept whatever the table in effect defines.
        validate: value => validateSettingsValue(value, presetNamesIn(value?.serverPresets ?? config.serverPresets)),
    }) : {
        namespace,
        config,
        get: () => {
            let endpointDefaults = {};
            try {
                const settings = resolveEmailSettings({ ...config });
                const account = settings.accounts.get(settings.defaultAccount);
                if (account)
                    endpointDefaults = { imap: account.imap, smtp: account.smtp };
            }
            catch { /* A fresh installation remains editable before credentials exist. */ }
            const shared = Object.fromEntries(['provider', 'user', 'password', 'apiKey', 'senderName', 'authUser', 'authPassword', 'clientId', 'clientSecret', 'oauthProvider', 'oauthFlow', 'sendTransport', 'graphLoginUser', 'authKind', 'imap', 'smtp', 'inboxFolder', 'saveSent', 'sentFolder']
                .filter(key => config[key] !== undefined).map(key => [key, config[key]]));
            const cards = config.accounts && Object.keys(config.accounts).length > 0
                ? Object.fromEntries(Object.entries(config.accounts).map(([key, account]) => {
                    const projected = mergeAccountDefaults(shared, account);
                    // Inherited OAuth settings must stay inherited when the form serializes the projected account.
                    for (const field of ['oauthFlow', 'clientId', 'clientSecret']) {
                        if (!Object.hasOwn(account, field))
                            delete projected[field];
                    }
                    return [key, projected];
                }))
                : typeof config.user === 'string' && config.user !== '' ? { default: shared } : {};
            return EmailSettingsSchema({ ...toSettingsBase(config), ...endpointDefaults,
                accountsYaml: config.accountsYaml ?? serializeAccountsYaml(cards, config.defaultAccount),
                serverPresets: config.serverPresets ?? '',
            });
        },
    };
    const getSettingsValue = () => settingsScope.get();
    const effectiveConfig = () => {
        // Form defaults must not overwrite row settings or provider presets.
        if (!legacy)
            return { ...config };
        const descriptor = (ctx.settings.describe?.() ?? []).find(row => row.ns === namespace);
        const value = getSettingsValue();
        // serverPresets is a *lookup source* for provider ids, not part of the
        // resolved config: it is handed to resolution here and never stored on the
        // result, so editing a preset no account references cannot change the pool
        // fingerprint. toEmailConfig deliberately drops the field, so it is re-added
        // from the scope value — which already merges the row's text with the user's.
        const presets = value.serverPresets;
        return {
            ...config,
            ...toEmailConfig(value, descriptor?.user),
            // Preserve the explicit global network source until the settings projection is extended.
            ...(descriptor?.user?.network !== undefined ? { network: descriptor.user.network } : {}),
            ...(typeof presets === 'string' ? { serverPresets: presets } : {}),
        };
    };
    const getEffectiveSettings = () => resolveEmailSettings(effectiveConfig());
    const getMailboxSettings = () => {
        const raw = effectiveConfig();
        // An untouched profile has no identities, named rows or connection data.
        // Keep partial credentials and malformed YAML on the normal validation path.
        const configured = Object.keys(raw.accounts ?? {}).length > 0 ||
            raw.accountsYaml?.split('\n').some(line => line.trim() && !line.trim().startsWith('#')) ||
            [raw.user, raw.provider, raw.defaultAccount, raw.password, raw.authUser, raw.authPassword,
                raw.apiKey, raw.clientId, raw.clientSecret, raw.imap?.host, raw.smtp?.host, raw.pop3?.host]
                .some(value => String(value ?? '').trim() !== '');
        return configured ? resolveEmailSettings(raw) : undefined;
    };
    let pool = null;
    let poolSettings = null;
    let poolFingerprint = '';
    let disposed = false;
    const getPool = () => {
        if (disposed)
            throw new Error('dsh-email 已卸载，不能继续使用邮箱连接池。');
        const effective = getEffectiveSettings();
        const fingerprint = fingerprintSettings(effective);
        if (pool === null || fingerprint !== poolFingerprint) {
            pool?.dispose();
            pool = createPool(effective);
            const revisions = new Map([...effective.accounts.keys()].map(account => [account, identity(account).identityRevision]));
            pool.bindOutgoing?.(outgoing, (account, direction, state, reason) => { const revision = revisions.get(account); if (revision)
                observeCapability(account, revision, direction, state, reason); });
            poolSettings = effective;
            pool.startIdleSweep();
            poolFingerprint = fingerprint;
        }
        // Rules change without disrupting an IMAP connection or watch cursor. The
        // pool reads this shared settings object at its SMTP submission boundary.
        if (poolSettings) {
            poolSettings.recipientPolicies = effective.recipientPolicies;
            // Read-on-open is a per-read policy, so flipping the switch must not tear
            // down live connections: hand the new value to the pool in place.
            poolSettings.markReadOnOpen = effective.markReadOnOpen;
        }
        return pool;
    };
    const store = options.store ?? new DraftStore();
    const observed = new Map();
    const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const identity = (account) => {
        const cfg = getEffectiveSettings().accounts.get(account);
        if (!cfg)
            throw new Error('Unknown email account');
        const principal = { account, transport: cfg.transport ?? 'imap', user: cfg.user, authUser: cfg.authUser, authKind: cfg.authKind,
            imap: cfg.imap, smtp: cfg.smtp, sendTransport: cfg.sendTransport ?? 'smtp', graphLoginUser: cfg.graphLoginUser?.trim().toLowerCase() || undefined, apiBase: cfg.apiBase, clientId: cfg.clientId, oauthProvider: cfg.oauthProvider };
        return { accountIdentity: digest(principal), identityRevision: digest({ principal, password: cfg.password, authPassword: cfg.authPassword, clientSecret: cfg.clientSecret, network: cfg.network }) };
    };
    const policyRevision = (account, settings = getEffectiveSettings()) => digest({ account, config: settings.accounts.get(account)?.agentSendPolicy,
        mailMode: settings.accounts.get(account)?.mailMode, policy: settings.recipientPolicies?.get(account), sendApproval: settings.sendApproval,
        allowTrustedReply: settings.allowTrustedReply, roots: settings.allowedDirectories, max: settings.maxAttachmentBytes,
        self: [...settings.accounts].map(([name, cfg]) => [name, cfg.user]) });
    const capability = (account) => {
        const current = identity(account), cfg = getEffectiveSettings().accounts.get(account), previous = observed.get(account);
        const value = previous?.identityRevision === current.identityRevision ? previous : {
            identityRevision: current.identityRevision, receive: { state: 'unknown' },
            send: { state: cfg.mailMode === 'receive-only' || !cfg.smtp.host && cfg.transport !== 'agentmail' ? 'receive-only' : 'unknown', source: 'config' },
            bcc: cfg.transport === 'agentmail' ? 'unknown' : 'supported'
        };
        return { ...value, receive: { ...value.receive }, send: { ...value.send } };
    };
    const observeCapability = (account, revision, direction, state, reason) => {
        if (revision !== identity(account).identityRevision)
            return;
        const value = capability(account), checkedAt = new Date().toISOString();
        if (direction === 'send')
            value.send = { state, source: 'observed', checkedAt, ...(reason ? { reason } : {}) };
        else
            value.receive = { state, checkedAt, ...(reason ? { reason } : {}) };
        observed.set(account, value);
    };
    const invocationSignals = new WeakMap();
    const permits = new WeakMap();
    const freshReceipts = new WeakMap();
    class ApplicationCoordinator extends OutgoingCoordinator {
        async authorize(...args) {
            const permit = await super.authorize(...args);
            permits.set(permit, readPreparedMail(args[0]).snapshot.account);
            return permit;
        }
        async submit(...args) {
            try {
                const outcome = await super.submit(...args), fresh = freshReceipts.get(args[1]);
                if (!fresh || !outcome.receipt || fresh.requestId !== outcome.requestId || fresh.account !== outcome.account || fresh.messageId !== outcome.receipt.messageId)
                    return outcome;
                return { ...outcome, receipt: { ...outcome.receipt, response: fresh.response, ...(fresh.sentCopy ? { sentCopy: { ...fresh.sentCopy } } : {}) } };
            }
            finally {
                freshReceipts.delete(args[1]);
                permits.delete(args[1]);
            }
        }
    }
    const outgoing = new ApplicationCoordinator({ store, settings: getEffectiveSettings, identity: (account) => identity(account),
        policyRevision, capability: (account, revision) => { const value = capability(account); if (value.identityRevision !== revision)
            throw Object.assign(new Error('Account changed'), { code: 'AUTHORIZATION_REQUIRED' }); return value; },
        resolveIntent: async (raw) => {
            const args = raw;
            if (args.uid === undefined)
                return args;
            const built = await getPool().prepareReply(args.account, args.folder || '', args.uid, args.mode || 'reply', args.text || '', args.to || '', args.cc, invocationSignals.get(raw), { html: args.html, locale: args.locale, timeZone: args.timeZone });
            return { ...args, ...built, bcc: args.bcc, attachments: args.attachments };
        },
        dispatch: async (dispatch, permit, signal) => {
            const account = permits.get(permit);
            permits.delete(permit);
            const pool = getPool();
            if (!account || !pool.dispatchOutgoing)
                throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
            return pool.dispatchOutgoing(account, dispatch, permit, signal, receipt => {
                freshReceipts.set(permit, Object.freeze({ ...receipt, accepted: [...receipt.accepted], rejected: [...receipt.rejected], ...(receipt.sentCopy ? { sentCopy: Object.freeze({ ...receipt.sentCopy }) } : {}) }));
            });
        } });
    const broker = createMailInvocationBroker({ get: name => ctx.get?.(name) }, exec => {
        exec.signal?.throwIfAborted();
        if (exec.signal && exec.arguments && typeof exec.arguments === 'object')
            invocationSignals.set(exec.arguments, exec.signal);
        const cwd = exec.agent?.session?.header?.cwd;
        return outgoing.plan(exec.arguments, typeof cwd === 'string' && cwd.trim() ? cwd : undefined);
    });
    // Tool and browser watches share the implementation but never consume each
    // other's cursor. The first call per scope/account/folder seeds a baseline.
    const watchCursors = new Map();
    const watch = async (account, folder, limit, scope, signal) => {
        const capped = clampInt(limit, 20, 1, 100);
        const pool = getPool();
        // 先只 SEARCH UNSEEN 拿 uid 列表与 totalUnread，再只为本轮要报告的最旧
        // limit 封取信封：网页弹窗每 30 秒轮询一次，不能因为未读多就整批 FETCH。
        const apiWatch = await pool.watchApi?.(account, folder, capped, scope, signal);
        if (apiWatch)
            return apiWatch;
        const index = await pool.unseenUids(account, folder, signal);
        const key = scope + '\u0000' + index.account + '\u0000' + index.folder;
        const stored = watchCursors.get(key);
        const uidValidity = typeof index.uidValidity === 'number' ? index.uidValidity : 0;
        // A UIDVALIDITY change renumbers every message in the mailbox: keeping the
        // old cursor would either report the whole folder as new or miss everything
        // that renumbered below it. Re-seed the baseline instead and say so.
        const reset = stored !== undefined && stored.uidValidity !== 0 && uidValidity !== 0 && stored.uidValidity !== uidValidity;
        const isFirst = stored === undefined || reset;
        const cursor = stored === undefined || reset ? 0 : stored.uid;
        const fresh = isFirst ? [] : index.uids.filter(uid => uid > cursor);
        // 后续每次只返回 fresh 中最旧的 limit 条，游标也只推进到这批的最大 uid：
        // 窗口里更旧的新邮件留给下一轮，不能因为本次只返回 limit 条就被永久跳过。
        const batch = fresh.slice(Math.max(0, fresh.length - capped));
        const messages = batch.length > 0 ? await pool.fetchByUids(account, folder, batch, signal) : [];
        if (isFirst) {
            // 首次调用（或 UIDVALIDITY 重建）只落基线：游标取窗口最新一封，旧邮件不算新邮件。
            watchCursors.set(key, {
                uid: index.uids.length > 0 ? index.uids[0] : 0,
                uidValidity,
            });
        }
        else if (batch.length > 0) {
            watchCursors.set(key, { uid: Math.max(...batch), uidValidity });
        }
        return {
            account: index.account,
            folder: index.folder,
            firstRun: stored === undefined,
            ...(reset ? { reset: true } : {}),
            newCount: messages.length,
            messages,
            totalUnread: index.count,
        };
    };
    const dispose = () => {
        if (disposed)
            return;
        disposed = true;
        pool?.dispose();
        pool = null;
        poolFingerprint = '';
        watchCursors.clear();
    };
    // Missing credentials never prevent plugin registration. Account tools and
    // email_health provide the configuration details when invoked.
    try {
        getPool();
    }
    catch (error) {
        ctx.logger?.warn?.('[dsh-email] ' + messageOf(error, '未配置邮箱账号'));
    }
    ctx.effect(() => dispose);
    return { store, outgoing, broker, identity, policyRevision, capability, observeCapability, resetCapability: account => { observed.delete(account); }, networkFacts: recentNetworkRecords, settingsScope, getSettingsValue, getEffectiveSettings, getMailboxSettings, getPool, watch, dispose };
}
