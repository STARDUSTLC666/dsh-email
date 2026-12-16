/** Outgoing-mail approval is independent of tool execution. */
import { realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { matchRecipients, parseRecipientPolicies } from './recipient-policy.js';
import { createHash, randomUUID } from 'node:crypto';
import { folderPath } from './imap-folders.js';
const approvedReplies = new WeakMap();
const approvedFolders = new WeakMap();
const folderTools = new Set(['email_folder_create', 'email_folder_rename', 'email_folder_delete', 'email_folder_purge']);
const folderStamp = (runtime, args, account) => createHash('sha256').update(JSON.stringify({ args, account: runtime.getEffectiveSettings().accounts.get(account) })).digest('hex');
export function takeFolderAuthorization(args, runtime) {
    const permit = args && typeof args === 'object' ? approvedFolders.get(args) : undefined;
    if (!permit)
        throw new Error('文件夹操作需要单独确认，请在邮件面板操作 / Folder changes require separate confirmation; use the mailbox panel');
    approvedFolders.delete(args);
    if (permit.expires < Date.now() || permit.stamp !== folderStamp(runtime, args, permit.account))
        throw new Error('账号或确认已改变，请重新确认 / Account or confirmation changed; confirm again');
    return permit;
}
function replyStamp(runtime, prepared, args) {
    const config = runtime.getEffectiveSettings().accounts.get(prepared.account), value = runtime.getSettingsValue();
    return createHash('sha256').update(JSON.stringify({ config, rules: value.trustedRecipientsYaml, allowTrustedReply: value.allowTrustedReply, args })).digest('hex');
}
/** The official pipeline passes the same frozen argument object to gate and body. */
export function takeReplyAuthorization(args, runtime) {
    if (!args || typeof args !== 'object')
        return;
    const plan = approvedReplies.get(args);
    if (!plan)
        return;
    approvedReplies.delete(args);
    if (plan.expires < Date.now() || plan.stamp !== replyStamp(runtime, plan.prepared, args))
        throw new Error('回复的账号或规则已改变，或确认已过期；请重新确认，邮件未发送');
    return plan.prepared;
}
const invocationRecords = new WeakMap();
const intentInvocations = new WeakMap();
const activeAttempts = new WeakMap();
const sendPermits = new WeakMap();
const allocatedRequestIds = new WeakMap();
const preparedMails = new WeakMap();
const confirmedReviews = new WeakMap();
function authRequired() {
    return Object.assign(new Error('A current host-backed mail invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
}
function captureExecution(exec) {
    const agent = exec.agent;
    return { name: exec.name, callId: exec.callId, agent: exec.agent, session: agent?.session,
        header: agent?.session?.header, cwd: agent?.session?.header?.cwd, signal: exec.signal };
}
function sameExecution(exec, captured) {
    const current = captureExecution(exec);
    // Hosts may replace exec.signal with a live fused caller/wrapper signal before invoking the tool body.
    // Signal identity is therefore not stable; cancellation still is, so require both signals to be live.
    return current.name === captured.name && current.callId === captured.callId && current.agent === captured.agent
        && current.session === captured.session && current.header === captured.header && current.cwd === captured.cwd
        && !captured.signal?.aborted && !current.signal?.aborted;
}
function stableIntent(value) {
    try {
        const text = JSON.stringify(value);
        if (typeof text !== 'string')
            throw authRequired();
        return text;
    }
    catch {
        throw authRequired();
    }
}
function requestUuid(value) {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw Object.assign(new Error('The requestId must be a UUID'), { code: 'REQUEST_ID_INVALID' });
    }
    return value.toLowerCase();
}
function copyPlan(plan) {
    if (!plan || !plan.intent || typeof plan.intent !== 'object' || !Object.isFrozen(plan.intent) || typeof plan.account !== 'string' || !plan.account
        || typeof plan.identityRevision !== 'string' || typeof plan.policyRevision !== 'string'
        || !Array.isArray(plan.paths) || !plan.paths.every(path => typeof path === 'string')
        || !Array.isArray(plan.allowedDirectories) || !plan.allowedDirectories.every(path => typeof path === 'string')
        || (plan.workspace !== undefined && typeof plan.workspace !== 'string')
        || (plan.approvalReason !== undefined && typeof plan.approvalReason !== 'string'))
        throw authRequired();
    return {
        intent: plan.intent, requestId: requestUuid(plan.intent.requestId !== undefined ? plan.intent.requestId : plan.requestId ?? allocatedRequestIds.get(plan.intent) ?? allocateRequestId(plan.intent)),
        contentRevision: plan.contentRevision, approvalReason: plan.approvalReason, account: plan.account, identityRevision: plan.identityRevision, policyRevision: plan.policyRevision,
        paths: Object.freeze([...plan.paths]), workspace: plan.workspace,
        allowedDirectories: Object.freeze([...plan.allowedDirectories]), transport: plan.transport,
        autonomous: plan.autonomous === true, strategy: plan.strategy ?? (plan.autonomous === true ? 'autonomous' : 'approval'),
        intentFingerprint: stableIntent(plan.intent),
    };
}
function allocateRequestId(intent) {
    const id = randomUUID();
    allocatedRequestIds.set(intent, id);
    return id;
}
function equivalentPlan(a, b) {
    return a.intent === b.intent && a.intentFingerprint === b.intentFingerprint && a.account === b.account
        && a.requestId === b.requestId && a.contentRevision === b.contentRevision && a.approvalReason === b.approvalReason
        && a.identityRevision === b.identityRevision && a.policyRevision === b.policyRevision
        && a.workspace === b.workspace && a.transport === b.transport && a.autonomous === b.autonomous && a.strategy === b.strategy
        && a.paths.length === b.paths.length && a.paths.every((path, index) => path === b.paths[index])
        && a.allowedDirectories.length === b.allowedDirectories.length && a.allowedDirectories.every((path, index) => path === b.allowedDirectories[index]);
}
async function makeInvocationBinding(plan) {
    const roots = [];
    for (const path of [plan.workspace, ...plan.allowedDirectories].filter((value) => typeof value === 'string' && value.length > 0)) {
        if (!isAbsolute(path))
            throw authRequired();
        const resolved = await realpath(path);
        const identity = await stat(resolved);
        if (!identity.isDirectory())
            throw authRequired();
        roots.push(Object.freeze({ path, resolved, identity: Object.freeze(identity) }));
    }
    const binding = {
        intent: plan.intent, requestId: plan.requestId, contentRevision: plan.contentRevision, approvalReason: plan.approvalReason, account: plan.account,
        identityRevision: plan.identityRevision, policyRevision: plan.policyRevision,
        paths: Object.freeze([...plan.paths]), workspace: plan.workspace,
        allowedDirectories: Object.freeze([...plan.allowedDirectories]), transport: plan.transport,
        autonomous: plan.autonomous, strategy: plan.strategy, roots: Object.freeze(roots),
    };
    if (!binding.requestId)
        throw authRequired();
    return Object.freeze(binding);
}
/** Host approval is necessary but never sufficient: the downstream host chain must allow before minting. */
export function createMailInvocationBroker(host, resolvePlan) {
    return createInvocationBroker(host, resolvePlan, { source: 'tool' });
}
function createInvocationBroker(host, resolvePlan, source) {
    return {
        async run(exec, next) {
            const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : undefined;
            if (args) {
                const old = intentInvocations.get(args);
                if (old)
                    invocationRecords.delete(old);
                intentInvocations.delete(args);
            }
            const attempt = {};
            const execution = captureExecution(exec);
            if (args)
                activeAttempts.set(args, attempt);
            let before;
            try {
                if (!args || !['email_send', 'email_reply', 'email_draft_send', 'email_schedule_submit', 'email_task_reply'].includes(exec.name))
                    throw authRequired();
                if (source.validate && !await source.validate(exec))
                    throw authRequired();
                const carrier = source.currentCarrier?.();
                if (source.source === 'web' && !validCarrier(carrier))
                    throw authRequired();
                const initial = await resolvePlan(exec);
                before = copyPlan(initial);
                if (before.intent !== args)
                    throw authRequired();
                const approval = host?.get('approval');
                if (source.source === 'tool' && !before.autonomous && !approval) {
                    if (args && activeAttempts.get(args) === attempt)
                        activeAttempts.delete(args);
                    return { kind: 'deny', reason: 'headless 环境缺少审批通道；请在草稿页核对后手动发送。' };
                }
                const outcome = source.source !== 'tool' || before.autonomous ? 'allowed-once' : await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId,
                    reason: before.approvalReason ?? ('Send email for ' + before.account + ' to ' + String(args.to ?? '')), signal: exec.signal });
                if (outcome !== 'allowed-once') {
                    if (args && activeAttempts.get(args) === attempt)
                        activeAttempts.delete(args);
                    return { kind: 'deny', reason: outcome === 'cancelled' ? 'Host confirmation was cancelled' : outcome === 'unavailable' ? 'Host confirmation is unavailable' : '发信审批未通过；Full Access 也保留本次确认。可信回复免审默认关闭；请在草稿页核对后手动发送。' };
                }
                exec.signal?.throwIfAborted();
                const expires = Date.now() + (source.source === 'web' ? 600_000 : 60_000);
                const decision = await next();
                if (decision?.kind !== 'allow') {
                    if (args && activeAttempts.get(args) === attempt)
                        activeAttempts.delete(args);
                    return decision;
                }
                if (source.validate && !await source.validate(exec))
                    throw authRequired();
                if (source.currentCarrier && !sameCarrier(carrier, source.currentCarrier()))
                    throw authRequired();
                const after = copyPlan(await resolvePlan(exec));
                if (!sameExecution(exec, execution) || !equivalentPlan(before, after) || exec.arguments !== before.intent || stableIntent(exec.arguments) !== before.intentFingerprint) {
                    if (args && activeAttempts.get(args) === attempt)
                        activeAttempts.delete(args);
                    return { kind: 'deny', reason: 'The approved account, policy, or file plan changed; confirm again' };
                }
                const binding = await makeInvocationBinding(after);
                const latest = copyPlan(await resolvePlan(exec));
                if (!sameExecution(exec, execution) || !equivalentPlan(before, latest) || expires <= Date.now()
                    || !args || activeAttempts.get(args) !== attempt) {
                    if (args && activeAttempts.get(args) === attempt)
                        activeAttempts.delete(args);
                    return { kind: 'deny', reason: 'The approved request changed or was superseded' };
                }
                const context = Object.freeze({});
                invocationRecords.set(context, { source: source.source, carrier, currentCarrier: source.currentCarrier, validate: source.validate, binding, resolver: resolvePlan, exec, execution,
                    intentFingerprint: before.intentFingerprint, expires });
                intentInvocations.set(args, context);
                activeAttempts.delete(args);
                return decision;
            }
            catch (error) {
                if (args && activeAttempts.get(args) === attempt)
                    activeAttempts.delete(args);
                throw error;
            }
        },
        take(intent) {
            const context = intent && typeof intent === 'object' ? intentInvocations.get(intent) : undefined;
            const record = context ? invocationRecords.get(context) : undefined;
            if (!context || !record || record.expires <= Date.now() || record.binding.intent !== intent
                || record.exec.arguments !== intent || !sameExecution(record.exec, record.execution)
                || stableIntent(intent) !== record.intentFingerprint)
                throw authRequired();
            return context;
        },
    };
}
/** Validate the opaque invocation against its original execution and current account/policy/path plan. */
export async function inspectMailInvocation(context) {
    const record = context && typeof context === 'object' ? invocationRecords.get(context) : undefined;
    if (!record || record.expires <= Date.now() || record.exec.arguments !== record.binding.intent
        || (record.currentCarrier && !sameCarrier(record.carrier, record.currentCarrier()))
        || (record.validate && !await record.validate(record.exec))
        || !sameExecution(record.exec, record.execution) || stableIntent(record.binding.intent) !== record.intentFingerprint
        || intentInvocations.get(record.binding.intent) !== context)
        throw authRequired();
    let current;
    try {
        current = copyPlan(await record.resolver(record.exec));
    }
    catch (failure) {
        if (['ACCOUNT_CANNOT_SEND', 'BCC_UNSUPPORTED', 'recipient-denied'].includes(String(failure?.code)))
            throw failure;
        throw authRequired();
    }
    if (record.expires <= Date.now() || !sameExecution(record.exec, record.execution)
        || record.exec.arguments !== record.binding.intent
        || stableIntent(record.binding.intent) !== record.intentFingerprint
        || intentInvocations.get(record.binding.intent) !== context
        || !equivalentPlan(current, { ...record.binding, intentFingerprint: record.intentFingerprint }))
        throw authRequired();
    for (const root of record.binding.roots) {
        let resolved, identity;
        try {
            resolved = await realpath(root.path);
            identity = await stat(resolved);
        }
        catch {
            throw authRequired();
        }
        if (resolved !== root.resolved || !identity.isDirectory() || (root.identity.dev && identity.dev && root.identity.ino && identity.ino
            ? root.identity.dev !== identity.dev || root.identity.ino !== identity.ino
            : root.identity.birthtimeMs !== identity.birthtimeMs))
            throw authRequired();
    }
    return record.binding;
}
/** Bind authenticated reader snapshots to one short-lived, single-use send permit. */
export async function bindSendPermit(context, files) {
    const binding = await inspectMailInvocation(context);
    const { copyAuthenticSnapshots } = await import('./file-access.js');
    const snapshots = copyAuthenticSnapshots(files, context);
    await inspectMailInvocation(context);
    const permit = Object.freeze({});
    sendPermits.set(permit, { context: context, account: binding.account, requestId: binding.requestId,
        identityRevision: binding.identityRevision, policyRevision: binding.policyRevision,
        paths: Object.freeze([...binding.paths]), files: snapshots, expires: Date.now() + 60_000 });
    return permit;
}
export async function takeSendPermit(permit, context) {
    const data = permit && typeof permit === 'object' ? sendPermits.get(permit) : undefined;
    if (permit && typeof permit === 'object')
        sendPermits.delete(permit);
    if (!data || data.context !== context || data.expires <= Date.now())
        throw authRequired();
    const binding = await inspectMailInvocation(context);
    if (binding.account !== data.account || binding.requestId !== data.requestId
        || binding.identityRevision !== data.identityRevision || binding.policyRevision !== data.policyRevision)
        throw authRequired();
    return Object.freeze({ account: data.account, requestId: data.requestId,
        identityRevision: data.identityRevision, policyRevision: data.policyRevision,
        paths: data.paths, files: data.files });
}
function validCarrier(value) {
    return !!value && !!value.carrier && typeof value.carrier === 'object' && !!value.session && typeof value.session === 'object';
}
function sameCarrier(a, b) {
    return validCarrier(a) && validCarrier(b) && a.carrier === b.carrier && a.session === b.session;
}
/** Task 5 calls this factory only from its authenticated request continuation. */
export function createWebMailInvocationBroker(resolvePlan, currentCarrier) {
    const broker = createInvocationBroker(undefined, resolvePlan, { source: 'web', currentCarrier });
    return { ...broker,
        async preview(mail, context) {
            const data = await inspectPreparedMail(mail, context), record = invocationRecords.get(context);
            if (!record || record.source !== 'web' || !sameCarrier(record.carrier, currentCarrier()))
                throw authRequired();
            const review = Object.freeze({}), nonce = randomUUID();
            confirmedReviews.set(review, { mail, context: data.context, carrier: record.carrier, nonce, confirmed: false, expires: Date.now() + 600_000 });
            return { review, nonce };
        },
        async confirm(review, context, nonce) {
            const data = confirmedReviews.get(review);
            await inspectMailInvocation(context);
            if (!data || data.context !== context || data.confirmed || data.expires <= Date.now() || data.nonce !== nonce
                || !sameCarrier(data.carrier, currentCarrier()))
                throw authRequired();
            data.confirmed = true;
            return review;
        },
    };
}
/** validate must re-read the confirmed scheduled record under its existing lock. JSON keys grant nothing. */
export function createScheduleMailInvocationBroker(resolvePlan, validate) {
    return createInvocationBroker(undefined, resolvePlan, { source: 'schedule', validate });
}
/** Internal mail bridge. The batch must originate in ScopedFileReader for the identical invocation. */
export async function bindPreparedMail(context, contents, files, attachmentCount) {
    const binding = await inspectMailInvocation(context);
    const { copyAuthenticSnapshots } = await import('./file-access.js');
    const copied = copyAuthenticSnapshots(files, context);
    if (!Number.isSafeInteger(attachmentCount) || attachmentCount < 0 || attachmentCount > 10 || attachmentCount > copied.length
        || binding.account !== contents.account || binding.requestId !== contents.requestId || binding.identityRevision !== contents.identityRevision
        || binding.policyRevision !== contents.policyRevision)
        throw authRequired();
    const snapshot = Object.freeze({ ...contents,
        envelope: Object.freeze(contents.envelope.map(row => Object.freeze({ field: row.field, address: row.address, ...(row.name ? { name: row.name } : {}) }))),
        ...(contents.reply ? { reply: Object.freeze({ ...contents.reply }) } : {}),
        attachments: Object.freeze(copied.slice(0, attachmentCount)),
    });
    const mail = Object.freeze({});
    preparedMails.set(mail, { context, snapshot, files });
    return mail;
}
/** Package-internal inspection; opaque objects and private Buffer copies remain identity-bound. */
export async function inspectPreparedMail(mail, context) {
    const data = readPreparedMail(mail);
    if (context && data.context !== context)
        throw authRequired();
    await inspectMailInvocation(data.context);
    return data;
}
/** Package-internal original snapshot lookup. It grants no send; submit still needs its exact unclaimed permit. */
export function readPreparedMail(mail) {
    const data = mail && typeof mail === 'object' ? preparedMails.get(mail) : undefined;
    if (!data)
        throw authRequired();
    return Object.freeze({ ...data });
}
export async function bindPreparedSendPermit(mail, context, review) {
    const data = await inspectPreparedMail(mail, context), invocation = invocationRecords.get(context);
    if (!invocation)
        throw authRequired();
    if (invocation.source === 'web') {
        const proof = review && typeof review === 'object' ? confirmedReviews.get(review) : undefined;
        if (!proof || !proof.confirmed || proof.mail !== mail || proof.context !== context || proof.expires <= Date.now()
            || !sameCarrier(proof.carrier, invocation.currentCarrier?.()))
            throw authRequired();
        confirmedReviews.delete(review);
    }
    else if (review !== undefined)
        throw authRequired();
    const permit = await bindSendPermit(context, data.files);
    sendPermits.get(permit).prepared = mail;
    return permit;
}
/** Claim the local permit once even when the durable ledger returns an existing result. */
export function claimOutgoingSendPermit(mail, permit) {
    const data = permit && typeof permit === 'object' ? sendPermits.get(permit) : undefined;
    if (!data || data.prepared !== mail || data.claimed || data.expires <= Date.now())
        throw authRequired();
    data.claimed = true;
    return () => { sendPermits.delete(permit); };
}
/** Arm once inside the durable reservation; only the exact final dispatch may consume the permit. */
export async function armOutgoingSendPermit(mail, permit, guard) {
    const data = permit && typeof permit === 'object' ? sendPermits.get(permit) : undefined;
    if (!data || data.prepared !== mail || !data.claimed || data.dispatch || data.expires <= Date.now())
        throw authRequired();
    const dispatch = Object.freeze({});
    data.dispatch = dispatch;
    data.guard = guard;
    await inspectPreparedMail(mail, data.context);
    return { dispatch, consumed: () => data.consumed === true, revoke: () => { sendPermits.delete(permit); } };
}
class MailPrecommitError extends Error {
    code;
    constructor(error) { super('The final outgoing guard stopped transport'); this.code = typeof error?.code === 'string' ? error.code : 'AUTHORIZATION_REQUIRED'; }
}
export function isMailPrecommitError(error) { return error instanceof MailPrecommitError; }
/** Final SMTP/API sink MUST call this before network bytes, forwarding this exact dispatch and permit through every service layer. */
export async function takeOutgoingSendPermit(permit, dispatch, signal, retainGuard) {
    const data = permit && typeof permit === 'object' ? sendPermits.get(permit) : undefined;
    if (!data || !data.prepared || data.dispatch !== dispatch || !data.guard)
        throw authRequired();
    sendPermits.delete(permit);
    try {
        if (data.expires <= Date.now())
            throw authRequired();
        signal?.throwIfAborted();
        const prepared = await inspectPreparedMail(data.prepared, data.context);
        await data.guard(signal);
        signal?.throwIfAborted();
        if (data.expires <= Date.now())
            throw authRequired();
        data.consumed = true;
        retainGuard?.(async () => {
            try {
                signal?.throwIfAborted();
                if (data.expires <= Date.now())
                    throw authRequired();
                await inspectPreparedMail(data.prepared, data.context);
                await data.guard(signal);
                signal?.throwIfAborted();
                if (data.expires <= Date.now())
                    throw authRequired();
            }
            catch (error) {
                throw new MailPrecommitError(error);
            }
        });
        return prepared.snapshot;
    }
    catch (error) {
        throw new MailPrecommitError(error);
    }
}
/** Check whether `targetPath` escapes `base`, including symlinks/junctions, without misclassifying `..foo.txt`. */
function isOutsideWorkspace(base, targetPath) {
    const resolvedBase = resolve(base);
    const resolvedTarget = resolve(resolvedBase, targetPath);
    const escapes = (root, candidate) => {
        const rel = relative(root, candidate);
        return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
    };
    if (escapes(resolvedBase, resolvedTarget))
        return true;
    try {
        return escapes(realpathSync(resolvedBase), realpathSync(resolvedTarget));
    }
    catch {
        try {
            return escapes(realpathSync(resolvedBase), resolve(realpathSync(dirname(resolvedTarget)), basename(resolvedTarget)));
        }
        catch {
            return false;
        }
    }
}
/** Confirmation metadata from the resolved plan; file contents stay unread. */
export function describeMailApproval(account, input, workspace) {
    const bodyFiles = [input.textFile, input.htmlFile].filter((file) => !!file);
    const paths = [...bodyFiles, ...input.attachments];
    const outside = paths.filter(file => isOutsideWorkspace(workspace ?? process.cwd(), file));
    const action = input.reply?.mode === 'forward' ? '转发邮件' : input.reply?.mode === 'reply-all' ? '全部回复邮件' : input.reply ? '回复邮件' : '发送邮件';
    let reason = action + '，账号 ' + account + '，收件人 To: ' + input.to;
    if (input.cc)
        reason += '，抄送 Cc: ' + input.cc;
    if (input.bcc)
        reason += '，密送 Bcc: ' + input.bcc;
    reason += '，主题「' + input.subject + '」';
    if (input.attachments.length)
        reason += '，附件 ' + input.attachments.length + ' 个：' + input.attachments.join('、');
    if (bodyFiles.length)
        reason += '，正文来自文件 ' + bodyFiles.join('、');
    if (outside.length)
        reason += '（会话工作区之外：' + outside.join('、') + '）';
    if (paths.length)
        reason += '；审批通过后才读取文件，期间文件可能被替换';
    return reason;
}
export function installSendApproval(ctx, runtime) {
    ctx.on('tools/pre-execute', async (exec, next) => {
        if (folderTools.has(exec?.name)) {
            try {
                const args = exec.arguments;
                if (!args || typeof args !== 'object')
                    throw new Error('文件夹参数无效 / Invalid folder arguments');
                const settings = runtime.getEffectiveSettings(), account = typeof args.account === 'string' && args.account.trim() ? args.account.trim() : settings.defaultAccount;
                const config = settings.accounts.get(account), path = folderPath(args.path);
                if (!config || config.transport)
                    throw new Error('文件夹管理仅支持 IMAP 账号 / Folder management requires IMAP');
                const newName = exec.name === 'email_folder_rename' ? folderPath(args.newName) : undefined;
                const destructive = exec.name === 'email_folder_delete' || exec.name === 'email_folder_purge';
                const snapshot = destructive ? await runtime.getPool().previewFolderMutation(account, path, exec.name === 'email_folder_delete' ? 'delete' : 'purge', exec.signal) : undefined;
                const approval = ctx.get('approval');
                if (!approval)
                    return { kind: 'deny', reason: '文件夹操作需要审批界面，请使用邮件面板 / Folder changes need a confirmation UI; use the mailbox panel' };
                const stamp = folderStamp(runtime, args, account);
                const result = await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, signal: exec.signal,
                    reason: `${exec.name} · ${account} · ${path}${newName ? ' → ' + newName : ''}${snapshot ? ' · ' + snapshot.count + ' 封邮件 / messages; permanent operation' : ''}` });
                if (result !== 'allowed-once')
                    return { kind: 'deny', reason: '文件夹操作未获确认，未执行修改 / Folder change was not confirmed; no changes made' };
                exec.signal?.throwIfAborted();
                if (stamp !== folderStamp(runtime, args, account))
                    return { kind: 'deny', reason: '账号已改变，请重新确认 / Account changed; confirm again' };
                approvedFolders.set(args, { account, path, newName, snapshot, stamp, expires: Date.now() + 60000 });
                return next();
            }
            catch (error) {
                return { kind: 'deny', reason: error instanceof Error ? error.message : 'Folder operation refused' };
            }
        }
        if (exec?.name !== 'email_send' && exec?.name !== 'email_reply')
            return next();
        const value = runtime.getSettingsValue();
        try {
            runtime.getEffectiveSettings();
        }
        catch {
            return next(); // unconfigured: let the tool report the actionable hint
        }
        if (exec.name === 'email_send') {
            const args = (exec.arguments ?? {});
            try {
                const settings = runtime.getEffectiveSettings(), account = typeof args.account === 'string' && args.account.trim() ? args.account.trim() : settings.defaultAccount;
                if (settings.accounts.has(account) && typeof args.to === 'string' && (args.cc === undefined || typeof args.cc === 'string')) {
                    const policy = parseRecipientPolicies(value.trustedRecipientsYaml).get(account);
                    if (policy) {
                        const matching = await matchRecipients(args.to, args.cc ?? '', policy);
                        if (matching.blocked)
                            return { kind: 'deny', reason: '收件人被禁止规则拦截，邮件未发送：' + matching.rows.filter(row => row.blocked).map(row => row.address).join(', ') };
                        if (matching.skipsApproval)
                            return next();
                    }
                }
            }
            catch { /* Invalid rules or addresses keep the usual approval; never grant trust on a parse failure. */ }
        }
        let prepared;
        const args = (exec.arguments ?? {});
        const validReply = exec.name === 'email_reply' && args.uid !== undefined && ['reply', 'reply-all', 'forward'].includes(args.mode || 'reply') && (typeof args.text === 'string' && !!args.text.trim() || typeof args.html === 'string' && !!args.html.trim());
        if (validReply && runtime.getPool && value.sendApproval !== false) {
            try {
                const pool = runtime.getPool();
                if (typeof pool.prepareReply === 'function')
                    prepared = await pool.prepareReply(args.account, args.folder || '', args.uid, args.mode || 'reply', args.text || '', args.to || '', args.cc, exec.signal, { html: args.html, locale: args.locale, timeZone: args.timeZone });
            }
            catch {
                return { kind: 'deny', reason: '无法读取原邮件以核对实际收件人；请重新打开邮件后再试，邮件未发送。' };
            }
        }
        const rememberReply = () => { if (prepared && exec.arguments && typeof exec.arguments === 'object')
            approvedReplies.set(exec.arguments, { prepared, stamp: replyStamp(runtime, prepared, exec.arguments), expires: Date.now() + 60000 }); };
        if (prepared && value.allowTrustedReply === true) {
            try {
                const policy = parseRecipientPolicies(value.trustedRecipientsYaml).get(prepared.account);
                if (policy) {
                    const matching = await matchRecipients(prepared.to, prepared.cc, policy);
                    if (matching.blocked)
                        return { kind: 'deny', reason: '回复的实际收件人被禁止规则拦截，邮件未发送。' };
                    if (matching.skipsApproval) {
                        rememberReply();
                        return next();
                    }
                }
            }
            catch { /* Invalid rules never grant trusted reply. */ }
        }
        if (value.sendApproval === false)
            return next();
        const replyHint = exec.name === 'email_reply' ? value.allowTrustedReply === true ? ' 本次回复未满足所有实际 To/Cc 都可信的条件，仍需确认。' : ' 可信回复免审默认关闭；可在设置页单独开启，或在草稿页预览收件人后手动发送。' : '';
        let reason;
        if (exec.name === 'email_send') {
            const args = (exec.arguments ?? {});
            const hasInlineText = typeof args.text === 'string' && args.text.trim() !== '';
            const hasInlineHtml = typeof args.html === 'string' && args.html.trim() !== '';
            // Only body files that will actually be read (when the corresponding inline field is empty)
            // participate in the empty-body check and the approval disclosure.
            const bodyFiles = [
                !hasInlineText ? args.textFile : undefined,
                !hasInlineHtml ? args.htmlFile : undefined,
            ].filter((file) => typeof file === 'string' && file.trim() !== '');
            if (!hasInlineText && !hasInlineHtml && bodyFiles.length === 0)
                return { kind: 'deny', reason: '邮件正文为空（text / html / textFile / htmlFile 都没有内容），未发送 / The message body is empty' };
            const attachCount = Array.isArray(args.attachments) ? args.attachments.length : 0;
            reason = '发送邮件给 ' + args.to + (args.cc ? '，抄送 ' + args.cc : '') + '，主题「' + args.subject + '」' + (attachCount > 0 ? '，附件 ' + attachCount + ' 个' : '');
            if (bodyFiles.length > 0) {
                // The body is read from disk after the user approves, so the dialog has to say which
                // files it is about to trust — and flag paths outside the session workspace.
                const cwd = exec.agent?.session?.header?.cwd;
                const base = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd();
                const outside = bodyFiles.filter(file => isOutsideWorkspace(base, file.trim()));
                reason += '，正文来自文件 ' + bodyFiles.map(file => file.trim()).join('、')
                    + (outside.length > 0 ? '（会话工作区之外，请确认内容：' + outside.map(file => file.trim()).join('、') + '）' : '')
                    + '；审批通过后才读取，期间文件可能被替换';
            }
        }
        else {
            const args = (exec.arguments ?? {});
            const mode = typeof args.mode === 'string' && args.mode.trim() !== '' ? args.mode.trim().toLowerCase() : 'reply';
            const modeLabel = mode === 'forward' ? '转发' : mode === 'reply-all' ? '回复全部' : '回复';
            reason = modeLabel + '邮件（原邮件 uid=' + args.uid + '）' + (prepared ? '，账号 ' + prepared.account + '，收件人 ' + prepared.to + (prepared.cc ? '，抄送 ' + prepared.cc : '') + '，主题「' + prepared.subject + '」' : mode === 'forward' && typeof args.to === 'string' && args.to.trim() !== '' ? '，收件人 ' + args.to : '');
        }
        // Gate-owned approval: we run the approval round-trip ourselves so the
        // denial reason is always honest and actionable — including the Full
        // Access case where the harness policy answers 'rejected' without ever
        // showing a dialog.
        const approval = ctx.get('approval');
        if (approval === undefined) {
            return {
                kind: 'deny',
                reason: exec.name + ' 需要确认，但当前环境没有审批通道（如 headless）。' + replyHint,
            };
        }
        const outcome = await approval.request({
            agent: exec.agent,
            toolName: exec.name,
            callId: exec.callId,
            reason,
            signal: exec.signal,
        });
        if (outcome === 'allowed-once') {
            rememberReply();
            return next();
        }
        if (outcome === 'cancelled')
            return { kind: 'deny', reason: '发信确认被取消，邮件未发送。' };
        if (outcome === 'unavailable')
            return { kind: 'deny', reason: '发信确认不可用（没有可用的审批界面），邮件未发送。' + replyHint };
        return {
            kind: 'deny',
            reason: '发信未获批准：要么你拒绝了，要么当前会话处于 Full Access（审批策略 never，不会弹框）。可切回支持确认的权限模式，或在草稿页预览并手动发送。' + replyHint,
        };
    }, { prepend: true });
}
