import { graphAuth, graphLogin } from './exchange-online-login.js';
import { resolve } from 'node:path';
import { clampInt, PROVIDER_PRESETS } from './config.js';
import { messageOf } from './mail-client.js';
import { NOT_LOGGED_IN_MESSAGE, oauth2StateOf } from './oauth2.js';
import { takeFolderAuthorization } from './approval.js';
import { readPreparedMail } from './approval.js';
import { scheduleTool } from './schedule-tool.js';
import { descriptions, parameters, MAX_LIMIT, MARK_ACTIONS, REPLY_MODES, executionSignal, normalizeAttachmentPaths, parseEmailDay, attachmentSchema, foldersSchema, listSchema, markSchema, readSchema, replySchema, sendSchema, watchSchema, renderAttachment, renderFolder, renderFolders, renderHealth, renderList, renderMark, renderRead, renderReply, renderSearch, renderSend, renderWatch, } from './tool-contract.js';
/** 单次工具调用的 deadline：普通查询 60s，正文扫描/watch 这类整批操作 120s。 */
const QUERY_TIMEOUT_MS = 60000;
const BATCH_TIMEOUT_MS = 120000;
const DRAFT_PARAMETERS = { type: 'object', properties: {
        account: { type: 'string', description: 'Sending account; default when omitted' }, to: { type: 'string', description: 'Recipients; forward destination when reply.mode is forward' }, cc: { type: 'string' }, subject: { type: 'string' }, text: { type: 'string', description: 'Plain text; optional when html is supplied' }, html: { type: 'string', description: 'Safe HTML body; reviewed in Drafts before sending' }, locale: { type: 'string', description: 'Reply quote language override: zh, en or fr' }, sendAt: { type: 'string', description: 'Optional proposed send time in ISO 8601 with timezone. Saving a draft does not schedule it; confirm in Drafts or use email_schedule.' },
        reply: { type: 'object', properties: { uid: { oneOf: [{ type: 'integer' }, { type: 'string' }] }, folder: { type: 'string' }, mode: { type: 'string', enum: ['reply', 'reply-all', 'forward'] } }, required: ['uid'], additionalProperties: false },
        attachments: { type: 'array', items: { type: 'string' }, description: 'Up to ten local attachment paths, relative to this conversation workspace' }
    }, additionalProperties: false };
function validUid(uid) { return typeof uid === 'number' ? Number.isSafeInteger(uid) && uid > 0 : typeof uid === 'string' && uid.length > 0 && uid.length <= 998 && !/[\r\n\0]/.test(uid); }
function attachmentPaths(value, exec) {
    const context = exec;
    const cwd = context?.agent?.session?.header?.cwd;
    const base = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd();
    return normalizeAttachmentPaths(value)?.map(path => resolve(base, path));
}
export function buildEmailTools(runtime, drafts) {
    const { getPool, getEffectiveSettings, watch: watchCore } = runtime;
    return [
        ...(drafts?.action && drafts.store ? [scheduleTool(drafts)] : []),
        ...(drafts ? [{
                name: 'email_draft',
                description: 'Prepare an editable plain-text or HTML draft without delivering it. reply quotes the original message and keeps the reply/forward thread. The user reviews the body and attachments in Settings → Email → Drafts and sends only after confirming a preview.',
                parameters: DRAFT_PARAMETERS,
                output: { schema: { type: 'object', properties: { id: { type: 'string' }, state: { type: 'string' }, subject: { type: 'string' } }, required: ['id', 'state', 'subject'] }, render: (_args, value) => [{ type: 'text', text: '本地草稿已保存，邮件未发送。请在设置 → 邮件 → 草稿中打开并检查。\n草稿编号：' + value.id + '\n主题：' + value.subject }] },
                timeoutMs: QUERY_TIMEOUT_MS,
                async execute(args, exec) { const input = args; const draft = await drafts.create({ ...input, attachments: attachmentPaths(input.attachments, exec) }, executionSignal(exec)); return { id: draft.id, state: draft.state, subject: draft.subject }; },
            }] : []),
        {
            name: 'email_list',
            description: descriptions.email_list,
            parameters: parameters.email_list,
            output: {
                schema: listSchema,
                render: (_args, value) => renderList(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                const limit = clampInt(args.limit, 20, 1, MAX_LIMIT);
                const offset = clampInt(args.offset, 0, 0, 10000);
                const since = args.since?.trim() ? parseEmailDay(args.since, 'since') : undefined;
                const until = args.until?.trim() ? parseEmailDay(args.until, 'until', true) : undefined;
                return await getPool().list(args.account, args.folder?.trim() || '', limit, offset, args.unreadOnly === true, since, until, executionSignal(exec));
            }
        },
        {
            name: 'email_read',
            description: descriptions.email_read,
            parameters: parameters.email_read,
            output: {
                schema: readSchema,
                render: (_args, value) => renderRead(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!validUid(args.uid)) {
                    throw new Error('uid 必须是正整数（IMAP）或 email_list 返回的字符串邮件标识（AgentMail）');
                }
                // markRead false: peek without touching the unread state. Anything else follows the
                // setting, so an explicit true cannot override a markReadOnOpen the user turned off.
                const options = args.markRead === false ? { markRead: false } : {};
                return await getPool().read(args.account, args.uid, args.folder?.trim() || '', executionSignal(exec), options);
            }
        },
        {
            name: 'email_mark',
            description: descriptions.email_mark,
            parameters: parameters.email_mark,
            output: {
                schema: markSchema,
                render: (_args, value) => renderMark(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!validUid(args.uid)) {
                    throw new Error('uid 必须是正整数（IMAP）或 email_list 返回的字符串邮件标识（AgentMail）');
                }
                const action = (typeof args.action === 'string' ? args.action.trim().toLowerCase() : '');
                if (!MARK_ACTIONS.includes(action)) {
                    throw new Error('action 必须是 ' + MARK_ACTIONS.join('、') + ' 之一');
                }
                if (action === 'move' && (typeof args.toFolder !== 'string' || args.toFolder.trim() === '')) {
                    throw new Error('action=move 时需要 toFolder 参数（用 email_folders 查看可用文件夹）');
                }
                return await getPool().mark(args.account, args.folder?.trim() || '', args.uid, action, args.toFolder, executionSignal(exec));
            }
        },
        {
            name: 'email_search',
            description: descriptions.email_search,
            parameters: parameters.email_search,
            output: {
                schema: listSchema,
                render: (_args, value) => renderSearch(value),
            },
            timeoutMs: BATCH_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (typeof args.query !== 'string' || args.query.trim() === '')
                    throw new Error('query 不能为空');
                const limit = clampInt(args.limit, 10, 1, MAX_LIMIT);
                const offset = clampInt(args.offset, 0, 0, 10000);
                const since = args.since?.trim() ? parseEmailDay(args.since, 'since') : undefined;
                const until = args.until?.trim() ? parseEmailDay(args.until, 'until', true) : undefined;
                return await getPool().search(args.account, args.query.trim(), args.folder?.trim() || '', limit, offset, since, until, executionSignal(exec), {
                    headerScanLimit: clampInt(args.headerScanLimit, 5000, 1, 20000),
                    headerScanOffset: clampInt(args.headerScanOffset, 0, 0, 1_000_000_000),
                });
            }
        },
        {
            name: 'email_send',
            description: descriptions.email_send,
            parameters: parameters.email_send,
            output: {
                schema: sendSchema,
                render: (_args, value) => renderSend(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (typeof args.to !== 'string' || args.to.trim() === '')
                    throw new Error('to 不能为空');
                if (typeof args.subject !== 'string' || args.subject.trim() === '')
                    throw new Error('subject 不能为空');
                if (!runtime.outgoing || !runtime.broker)
                    throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
                const context = runtime.broker.take(rawArgs), mail = await runtime.outgoing.prepare(rawArgs, context, executionSignal(exec));
                const permit = await runtime.outgoing.authorize(mail, context);
                const outcome = await runtime.outgoing.submit(mail, permit, executionSignal(exec));
                return { ...outcome.receipt, ...outcome, messageId: outcome.receipt?.messageId ?? '', response: outcome.receipt?.response ?? '' };
            }
        },
        {
            name: 'email_reply',
            description: descriptions.email_reply,
            parameters: parameters.email_reply,
            output: { schema: replySchema, render: (_args, value) => renderReply(value) },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!validUid(args.uid)) {
                    throw new Error('uid 必须是正整数（IMAP）或 email_list 返回的字符串邮件标识（AgentMail）');
                }
                if (!(typeof args.text === 'string' && args.text.trim()) && !(typeof args.html === 'string' && args.html.trim()))
                    throw new Error('请填写 text 或 html 正文');
                const mode = ((typeof args.mode === 'string' && args.mode.trim() !== '' ? args.mode.trim().toLowerCase() : 'reply'));
                if (!REPLY_MODES.includes(mode)) {
                    throw new Error('mode 必须是 ' + REPLY_MODES.join('、') + ' 之一');
                }
                if (mode === 'forward' && (typeof args.to !== 'string' || args.to.trim() === '')) {
                    throw new Error('mode=forward 时需要 to 参数指定转发收件人');
                }
                if (!runtime.outgoing || !runtime.broker)
                    throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
                const context = runtime.broker.take(rawArgs), mail = await runtime.outgoing.prepare(rawArgs, context, executionSignal(exec)), snapshot = readPreparedMail(mail).snapshot;
                const permit = await runtime.outgoing.authorize(mail, context), outcome = await runtime.outgoing.submit(mail, permit, executionSignal(exec));
                const to = snapshot.envelope.filter(row => row.field === 'to').map(row => row.address), cc = snapshot.envelope.filter(row => row.field === 'cc').map(row => row.address).join(', ');
                return { ...outcome.receipt, ...outcome, messageId: outcome.receipt?.messageId ?? '', response: outcome.receipt?.response ?? '', mode, originalUid: args.uid, to, ...(cc ? { cc } : {}), subject: snapshot.subject };
            }
        },
        {
            name: 'email_folders',
            description: descriptions.email_folders,
            parameters: parameters.email_folders,
            output: {
                schema: foldersSchema,
                render: (_args, value) => renderFolders(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                return await getPool().folders(args.account, args.subscribedOnly === true, executionSignal(exec));
            }
        },
        {
            name: 'email_health',
            description: descriptions.email_health,
            parameters: parameters.email_health,
            output: { schema: { type: 'object', additionalProperties: true }, render: renderHealth },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(_rawArgs, exec) {
                executionSignal(exec)?.throwIfAborted();
                const checks = [];
                try {
                    const effective = getEffectiveSettings();
                    const entries = [...effective.accounts.entries()];
                    for (const [accountName, account] of entries.slice(0, 8)) {
                        const provider = Object.entries(PROVIDER_PRESETS).find(([, preset]) => (preset.imap.host === account.imap.host && preset.smtp.host === account.smtp.host))?.[0] ?? 'custom';
                        const base = account.transport === 'graph' ? 'Microsoft 365 / Graph / ' + account.user : account.transport === 'agentmail' ? 'AgentMail / ' + account.user + ' / ' + account.apiBase : account.transport === 'ews' ? 'Exchange / ' + account.user + ' / EWS ' + account.ews.url : account.transport === 'pop3' ? account.user + ' / POP3 ' + account.pop3?.host + ':' + account.pop3?.port + ' / SMTP ' + (account.smtp.host || '尚未配置（只收信）') : provider + ' / ' + account.user + ' / IMAP ' + account.imap.host + ' / SMTP ' + account.smtp.host;
                        // An OAuth2 account with no token is configured, not broken: the
                        // missing piece is a browser login, and saying so is the whole
                        // point of this check.
                        if (account.authKind === 'oauth2') {
                            // The address is passed along so a token belonging to a different
                            // mailbox is not reported as a working login. `clientId` stays
                            // undefined when unset so an account that names no application is
                            // use the effective application and sign-in method from the account.
                            const state = account.transport === 'graph'
                                ? { state: graphLogin.state(accountName, graphAuth(account)), user: account.user }
                                : oauth2StateOf(accountName, account.user, account.clientId ?? '', account.oauthProvider, account.clientSecret, account.oauthFlow);
                            const loggedIn = state.state === 'logged-in';
                            checks.push({
                                name: '账号 ' + accountName,
                                ok: true,
                                detail: loggedIn
                                    ? base + ' / OAuth2 已登录' + (state.user !== undefined ? '（' + state.user + '）' : '')
                                    : base + ' / OAuth2 ' + (account.transport === 'graph' ? '尚未登录：请先在设置页完成 Microsoft 365（Graph）登录' : account.oauthFlow === 'browser'
                                        ? '尚未登录：请先在设置页用浏览器完成 Outlook 登录'
                                        : account.oauthProvider === 'google' ? '尚未登录：请先在设置页完成 Google 登录' : NOT_LOGGED_IN_MESSAGE),
                            });
                            continue;
                        }
                        checks.push({ name: '账号 ' + accountName, ok: true, detail: base });
                    }
                    return { ok: true, plugin: 'dsh-email', accountCount: entries.length, checks };
                }
                catch (error) {
                    checks.push({ name: '邮箱配置', ok: false, detail: messageOf(error, '未配置邮箱账号') });
                    return { ok: false, plugin: 'dsh-email', accountCount: 0, checks };
                }
            }
        },
        {
            name: 'email_attachment',
            description: descriptions.email_attachment,
            parameters: parameters.email_attachment,
            output: {
                schema: attachmentSchema,
                render: (_args, value) => renderAttachment(value),
            },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!validUid(args.uid)) {
                    throw new Error('uid 必须是正整数（IMAP）或 email_list 返回的字符串邮件标识（AgentMail）');
                }
                const index = clampInt(args.index, 0, 0, 999);
                const workspaceHint = typeof exec?.agent?.session?.header?.cwd === 'string' ? exec.agent.session.header.cwd : undefined;
                return await getPool().downloadAttachment(args.account, args.folder?.trim() || '', args.uid, index, workspaceHint, executionSignal(exec));
            }
        },
        {
            name: 'email_watch',
            description: descriptions.email_watch,
            parameters: parameters.email_watch,
            output: { schema: watchSchema, render: (_args, value) => renderWatch(value) },
            timeoutMs: BATCH_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                const limit = clampInt(args.limit, 20, 1, MAX_LIMIT);
                return await watchCore(args.account?.trim() || '', args.folder?.trim() || '', limit, 'tool', executionSignal(exec));
            }
        },
        {
            name: 'email_folder_create',
            description: descriptions.email_folder_create,
            parameters: parameters.email_folder_create,
            output: { schema: { type: 'object', properties: { account: { type: 'string' }, action: { type: 'string' }, path: { type: 'string' } }, required: ['account', 'action', 'path'] }, render: (_a, v) => renderFolder(v) },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!args.path?.trim())
                    throw new Error('path 参数不能为空');
                const permit = takeFolderAuthorization(rawArgs, runtime);
                await getPool().createFolder(permit.account, permit.path, executionSignal(exec));
                return { account: permit.account, action: 'create', path: permit.path };
            }
        },
        {
            name: 'email_folder_rename',
            description: descriptions.email_folder_rename,
            parameters: parameters.email_folder_rename,
            output: { schema: { type: 'object', properties: { account: { type: 'string' }, action: { type: 'string' }, path: { type: 'string' }, newName: { type: 'string' } }, required: ['account', 'action', 'path'] }, render: (_a, v) => renderFolder(v) },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!args.path?.trim())
                    throw new Error('path 参数不能为空');
                if (!args.newName?.trim())
                    throw new Error('newName 参数不能为空');
                const permit = takeFolderAuthorization(rawArgs, runtime);
                await getPool().renameFolder(permit.account, permit.path, permit.newName, executionSignal(exec));
                return { account: permit.account, action: 'rename', path: permit.path, newName: permit.newName };
            }
        },
        {
            name: 'email_folder_delete',
            description: descriptions.email_folder_delete,
            parameters: parameters.email_folder_delete,
            output: { schema: { type: 'object', properties: { account: { type: 'string' }, action: { type: 'string' }, path: { type: 'string' } }, required: ['account', 'action', 'path'] }, render: (_a, v) => renderFolder(v) },
            timeoutMs: QUERY_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!args.path?.trim())
                    throw new Error('path 参数不能为空');
                const permit = takeFolderAuthorization(rawArgs, runtime);
                await getPool().deleteFolder(permit.account, permit.path, permit.snapshot, executionSignal(exec));
                return { account: permit.account, action: 'delete', path: permit.path };
            }
        },
        {
            name: 'email_folder_purge',
            description: descriptions.email_folder_purge,
            parameters: parameters.email_folder_purge,
            output: { schema: { type: 'object', properties: { account: { type: 'string' }, action: { type: 'string' }, path: { type: 'string' }, count: { type: 'number' } }, required: ['account', 'action', 'path'] }, render: (_a, v) => renderFolder(v) },
            timeoutMs: BATCH_TIMEOUT_MS,
            async execute(rawArgs, exec) {
                const args = rawArgs;
                if (!args.path?.trim())
                    throw new Error('path 参数不能为空');
                const permit = takeFolderAuthorization(rawArgs, runtime);
                const result = await getPool().purgeFolder(permit.account, permit.path, permit.snapshot, executionSignal(exec));
                return { account: permit.account, action: 'purge', path: permit.path, count: result.count };
            }
        }
    ];
}
