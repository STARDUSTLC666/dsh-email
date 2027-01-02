import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createReadStream } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { draftAttachmentLimit, MAX_DRAFT_ATTACHMENT_BYTES, MAX_DRAFTS, normalizeAttachmentLimit } from './config.js';
import { DraftError, DraftStore, draftFields } from './draft-store.js';
import { assertRecipientsAllowed, matchRecipients, parseRecipientPolicies, serializeRecipientPolicies, RecipientPolicyError } from './recipient-policy.js';
import { messageOf, redactCredentials } from './mail-client.js';
import { prepareMailBody } from './outgoing-body.js';
import { richEmailBody } from './rich-body.js';
import { scheduledTime } from './scheduled-time.js';
import { polishText } from './reply-polish.js';
import { createWebMailInvocationBroker, createScheduleMailInvocationBroker, readPreparedMail } from './approval.js';
const authenticatedMail = new AsyncLocalStorage();
const authorizationRequired = () => Object.assign(new Error('A current authenticated mail carrier is required'), { code: 'AUTHORIZATION_REQUIRED' });
function requestIdFor(draft) {
    // The last precommit failure stays visible for diagnostics. A fresh review of an
    // editable revision gets its own ID, while a queued job keeps its approved ID.
    if (draft.state !== 'draft' && draft.requestId)
        return draft.requestId;
    const hex = createHash('sha256').update(draft.id + ':' + draft.revision).digest('hex');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
}
const SCHEDULE_GRACE_MS = 5 * 60 * 1000;
function assertDue(draft, now) {
    const due = Date.parse(draft.sendAt || '');
    if (draft.state !== 'scheduled' || !Number.isFinite(due) || due > now)
        throw new DraftError('定时已取消、改变或尚未到达', 'draft-conflict');
    if (now - due > SCHEDULE_GRACE_MS)
        throw new DraftError('定时延迟超过 5 分钟，未自动补发；请重新确认时间 / Missed schedule; confirm a new time');
}
export const EMAIL_DRAFT_ROUTE = '/api/dsh-email/drafts';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const editable = (draft) => { if (draft.state !== 'draft')
    throw new DraftError('已提交或结果未确定的邮件不能再次发送；请先去邮箱核对，必要时复制为新草稿', 'draft-submitted'); };
const view = (draft) => ({ ...draft, attachments: draft.attachments.map(({ id, filename }) => ({ id, filename })) });
function attachmentSizeError(cap) {
    const size = cap >= 1024 * 1024 ? (cap / 1024 / 1024) + ' MiB' : (cap / 1024) + ' KiB';
    return new DraftError('草稿附件总大小最多 ' + size + ' / Total draft attachments may not exceed ' + size, 'draft-too-large');
}
async function* requestChunks(body, limit, tooLarge, signal) {
    const reader = body.getReader();
    const cancel = () => { void reader.cancel().catch(() => { }); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        let size = 0;
        for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done)
                return;
            size += value.byteLength;
            if (size > limit)
                throw tooLarge;
            yield value;
        }
    }
    finally {
        signal.removeEventListener('abort', cancel);
        cancel();
        reader.releaseLock();
    }
}
/** All mutations use the host's authenticated fetch carrier and an explicit UI action. */
export class EmailDraftBackend {
    runtime;
    settings;
    options;
    store;
    plans = new Map();
    scheduleTimer;
    scheduleController;
    scheduleWork;
    scheduleGeneration = 0;
    scheduleActive = false;
    startupCutoff;
    missedAtStartup = new Map();
    scheduleError = '';
    scheduleGrants = new WeakMap();
    webBroker = createWebMailInvocationBroker(exec => this.coordinator().plan(exec.arguments, this.store.root), () => authenticatedMail.getStore());
    constructor(runtime, settings, options = {}) {
        this.runtime = runtime;
        this.settings = settings;
        this.options = options;
        this.store = options.store ?? runtime.store ?? new DraftStore(undefined, () => runtime.getSettingsValue()?.maxDrafts);
    }
    coordinator() { if (!this.runtime.outgoing)
        throw authorizationRequired(); return this.runtime.outgoing; }
    raw(draft) { return Object.freeze({ requestId: requestIdFor(draft), account: draft.account, to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, text: draft.text, ...(draft.html ? { html: draft.html } : {}), attachments: Object.freeze(draft.attachments.map(file => file.path)), attachmentNames: Object.freeze(draft.attachments.map(file => file.filename)), ...(draft.reply ? { reply: Object.freeze({ ...draft.reply }) } : {}) }); }
    async prepared(raw, source, signal, validate = () => true, scope = { workspace: this.store.root }) {
        const broker = source === 'web' ? this.webBroker : createScheduleMailInvocationBroker(async (exec) => {
            const plan = await this.coordinator().plan(exec.arguments, scope.workspace);
            return scope.uploads ? { ...plan, allowedDirectories: [...plan.allowedDirectories, scope.uploads] } : plan;
        }, validate);
        const exec = { name: source === 'web' ? 'email_draft_send' : 'email_schedule_submit', arguments: raw, signal };
        const decision = await broker.run(exec, async () => ({ kind: 'allow' }));
        if (decision.kind !== 'allow')
            throw authorizationRequired();
        const context = broker.take(raw), mail = await this.coordinator().prepare(raw, context, signal), snapshot = readPreparedMail(mail).snapshot;
        return { context, mail, attachments: snapshot.attachments.map((file, index) => ({ id: String(index), filename: file.filename, content: Buffer.from(file.content) })) };
    }
    now() { return this.options.now?.() ?? Date.now(); }
    prune() { for (const [id, plan] of this.plans)
        if (this.now() - plan.created > 10 * 60 * 1000)
            this.plans.delete(id); }
    invalidate(id) { for (const [key, plan] of this.plans)
        if (plan.draft.id === id)
            this.plans.delete(key); }
    attachmentCap(account) {
        try {
            const settings = this.runtime.getEffectiveSettings();
            return draftAttachmentLimit(settings.maxAttachmentBytes, settings.accounts.get(account || settings.defaultAccount)?.transport);
        }
        catch { // Local drafts can also have attachments before account setup.
            return draftAttachmentLimit(normalizeAttachmentLimit(this.runtime.getSettingsValue()?.maxAttachmentBytes));
        }
    }
    connection(account) {
        const settings = this.runtime.getEffectiveSettings(), name = account || settings.defaultAccount, config = settings.accounts.get(name);
        if (!config)
            throw new DraftError('发件账号不存在，请重新选择账号');
        const value = this.runtime.getSettingsValue(), policies = parseRecipientPolicies(value.trustedRecipientsYaml);
        return { name, config, cap: draftAttachmentLimit(settings.maxAttachmentBytes, config.transport), policy: policies.get(name), key: hash({ name, config, cap: settings.maxAttachmentBytes, policies: value.trustedRecipientsYaml ?? '', approval: value.sendApproval }) };
    }
    safe(error) {
        let message = redactCredentials(messageOf(error, '操作失败，请稍后重试'));
        try {
            for (const account of this.runtime.getEffectiveSettings().accounts.values())
                for (const secret of [account.password, account.authPassword])
                    if (secret && secret.length >= 4)
                        message = message.split(secret).join('[已隐藏]');
        }
        catch { /* Incomplete account errors are actionable. */ }
        return message.slice(0, 1200);
    }
    async bytes(file, cap, signal) {
        signal?.throwIfAborted();
        let stream;
        try {
            const info = await stat(file.path);
            if (!info.isFile() || info.size > cap)
                throw new Error('size');
            stream = createReadStream(file.path, { signal });
            const parts = [];
            let total = 0;
            for await (const part of stream) {
                signal?.throwIfAborted();
                const chunk = Buffer.from(part);
                total += chunk.length;
                if (total > cap)
                    throw new Error('size');
                parts.push(chunk);
            }
            return Buffer.concat(parts);
        }
        catch {
            signal?.throwIfAborted();
            throw new DraftError('附件「' + file.filename + '」不可读或超过草稿附件上限，请移除后重新添加');
        }
        finally {
            stream?.destroy();
        }
    }
    async attachments(draft, cap, signal) {
        const result = [];
        let used = 0;
        for (const file of draft.attachments) {
            const content = await this.bytes(file, cap - used, signal);
            used += content.length;
            result.push({ id: file.id, filename: file.filename, content });
        }
        return result;
    }
    async attachmentSize(draft) {
        let size = 0;
        for (const file of draft.attachments) {
            const info = await stat(file.path).catch(() => null);
            if (info?.isFile())
                size += info.size;
        }
        return size;
    }
    async create(input, signal) {
        let fields = draftFields(input);
        if (!fields.account) {
            try {
                fields.account = this.runtime.getEffectiveSettings().defaultAccount;
            }
            catch { /* A local draft is useful even before the mailbox is configured. */ }
        }
        const paths = input.attachments ?? [];
        if (!Array.isArray(paths) || paths.length > 10 || paths.some(file => typeof file !== 'string' || !file.trim()))
            throw new DraftError('附件应为最多 10 个本地文件路径');
        const files = paths.map(path => ({ id: randomUUID(), path: resolve(path), filename: basename(path), owned: false }));
        if (files.length) {
            const cap = fields.account ? this.connection(fields.account).cap : this.attachmentCap('');
            await this.attachments({ attachments: files }, cap, signal);
        }
        let reply;
        if (input.reply !== undefined) {
            const reference = input.reply;
            if (!reference || typeof reference !== 'object' || Array.isArray(reference) || !(typeof reference.uid === 'number' && Number.isSafeInteger(reference.uid) && reference.uid > 0 || typeof reference.uid === 'string' && reference.uid.length > 0 && reference.uid.length <= 998 && !/[\r\n\0]/.test(reference.uid)) || reference.folder !== undefined && typeof reference.folder !== 'string' || reference.mode !== undefined && !['reply', 'reply-all', 'forward'].includes(String(reference.mode)))
                throw new DraftError('回复草稿的邮件编号、文件夹或模式无效');
            const prepared = await this.runtime.getPool().prepareReply(fields.account || undefined, String(reference.folder || ''), reference.uid, (reference.mode || 'reply'), fields.text, fields.to, fields.cc, signal, { html: fields.html, locale: typeof input.locale === 'string' ? input.locale : undefined });
            fields = draftFields({ ...fields, ...prepared });
            reply = prepared.reply;
        }
        return this.store.create(fields, files, signal, reply);
    }
    async recover(signal, startupCutoff) {
        const drafts = await this.store.list();
        signal?.throwIfAborted();
        if (startupCutoff !== undefined) {
            // Keep the missed revisions across retries and lock contention. Newly
            // confirmed jobs remain valid even if the system clock is set back.
            this.missedAtStartup.clear();
            for (const draft of drafts) {
                if (draft.state === 'scheduled' && Date.parse(draft.sendAt) <= startupCutoff)
                    this.missedAtStartup.set(draft.id, draft.revision);
            }
        }
        for (const draft of drafts)
            if (draft.state === 'sending') {
                try {
                    await this.store.sendLock(draft.id, async (current) => { await this.store.change(draft.id, draft.revision, value => { if (value.state === 'sending') {
                        value.state = 'uncertain';
                        value.error = '上次提交未留下完整回执；请先去邮箱核对，不会自动重发';
                    } }, current); }, signal);
                }
                catch (error) {
                    if (!(error instanceof DraftError) || !['draft-busy', 'draft-conflict', 'draft-missing'].includes(error.code))
                        throw error;
                }
            }
    }
    async action(body, signal) {
        this.prune();
        signal?.throwIfAborted();
        if (body.action === 'list') {
            await this.recover(signal);
            const snapshot = await this.settings.snapshot();
            let attachmentLimits = {};
            try {
                const settings = this.runtime.getEffectiveSettings();
                attachmentLimits = Object.fromEntries([...settings.accounts].map(([name, config]) => [name, draftAttachmentLimit(settings.maxAttachmentBytes, config.transport)]));
            }
            catch { /* Drafts remain usable before account setup. */ }
            return { drafts: (await this.store.list()).map(view), maxDrafts: this.store.maxDrafts, accounts: snapshot.accounts, attachmentLimits, attachmentLimit: this.attachmentCap(''), revision: snapshot.settings.revision, writable: snapshot.writable, schedulerActive: this.scheduleActive, ...(this.scheduleError ? { scheduleError: this.scheduleError } : {}) };
        }
        if (body.action === 'rules') {
            const snapshot = await this.settings.snapshot();
            const policies = parseRecipientPolicies(snapshot.settings.value.trustedRecipientsYaml);
            return { accounts: snapshot.accounts, revision: snapshot.settings.revision, writable: snapshot.writable, sendApproval: snapshot.settings.value.sendApproval !== false, allowTrustedReply: snapshot.settings.value.allowTrustedReply === true, policies: Object.fromEntries(policies) };
        }
        if (body.action === 'saveRules' || body.action === 'matchRules') {
            if (typeof body.account !== 'string' || !body.account.trim())
                throw new DraftError('请先选择账号');
            const snapshot = await this.settings.snapshot();
            if (!snapshot.accounts.includes(body.account))
                throw new DraftError('账号已改变，请重新加载规则');
            const single = parseRecipientPolicies(JSON.stringify({ [body.account]: body.policy })).get(body.account);
            if (!single)
                throw new DraftError('请填写完整的收件人规则');
            if (body.action === 'matchRules')
                return matchRecipients(String(body.to ?? ''), String(body.cc ?? ''), single, String(body.bcc ?? ''));
            const all = parseRecipientPolicies(snapshot.settings.value.trustedRecipientsYaml);
            all.set(body.account, single);
            await this.settings.saveRecipientRules(serializeRecipientPolicies(all), body.revision);
            return this.action({ action: 'rules' }, signal);
        }
        if (body.action === 'create')
            return view(await this.create({ ...body, attachments: [] }, signal)); // Browser attachments only come from its file chooser.
        if (body.action === 'deleteMany') {
            if (body.confirmed !== true)
                throw new DraftError('请先确认删除所选本地草稿与上传副本');
            if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_DRAFTS)
                throw new DraftError('请选择 1 到 ' + MAX_DRAFTS + ' 份要删除的草稿');
            const items = body.items.map(entry => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry))
                    throw new DraftError('草稿编号或版本号无效，请刷新列表后重试');
                const raw = entry;
                return { id: raw.id, revision: raw.revision };
            });
            const result = await this.store.removeMany(items, signal);
            for (const removedId of result.removed)
                this.invalidate(removedId);
            if (result.removedScheduled)
                void this.armSchedule();
            return { removed: result.removed, skipped: result.skipped };
        }
        const id = typeof body.id === 'string' ? body.id : '', draft = await this.store.get(id);
        if (body.action === 'polishReply') {
            if (!authenticatedMail.getStore() || body.confirmed !== true)
                throw authorizationRequired();
            editable(draft);
            if (!draft.reply || draft.reply.mode === 'forward' || body.revision !== draft.revision) {
                throw new DraftError('请重新打开回复草稿。 / Reopen the reply draft.', 'draft-conflict');
            }
            if (!this.options.polish)
                throw new DraftError('DSH 模型不可用。 / DSH model unavailable.');
            const text = await this.options.polish(polishText(body.text), signal);
            signal?.throwIfAborted();
            const fresh = await this.store.get(id);
            if (fresh.revision !== draft.revision || fresh.state !== 'draft') {
                throw new DraftError('草稿已改变，请重新打开。 / The draft changed. Reopen it.', 'draft-conflict');
            }
            return { text };
        }
        if (body.action === 'cancelSchedule') {
            return this.store.sendLock(id, async (current) => {
                const active = await this.store.get(id);
                if (active.state !== 'scheduled' || body.revision !== undefined && body.revision !== active.revision)
                    throw new DraftError('定时已改变或已开始提交，请刷新后核对邮箱', 'draft-conflict');
                const cancelled = await this.store.change(id, active.revision, value => { value.state = 'draft'; delete value.scheduleKey; delete value.scheduledAttachments; delete value.sendAt; value.error = '定时已取消，邮件未发送 / Schedule cancelled; no email sent'; }, current);
                this.invalidate(id);
                void this.armSchedule();
                return view(cancelled);
            }, signal);
        }
        if (body.action === 'get') {
            if (body.checkAttachments !== true)
                return view(draft);
            editable(draft);
            if (draft.revision !== body.revision)
                throw new DraftError('草稿已改变，请重新打开后添加附件', 'draft-conflict');
            const used = await this.attachmentSize(draft);
            return { attachmentCount: draft.attachments.length, attachmentSize: used, attachmentLimit: this.attachmentCap(draft.account) };
        }
        if (body.action === 'cancelPreview') {
            this.invalidate(id);
            return { cancelled: true };
        }
        if (body.action === 'update') {
            editable(draft);
            const fields = draftFields(body), keep = body.attachments ?? draft.attachments.map(file => file.id);
            if (draft.reply && (fields.account !== draft.account || fields.subject !== draft.subject))
                throw new DraftError('回复草稿须保留原发件账号和主题；如需更换请新建邮件');
            if (!Array.isArray(keep) || keep.some(key => !draft.attachments.some(file => file.id === key)) || new Set(keep).size !== keep.length)
                throw new DraftError('附件列表无效，请重新打开草稿');
            const changed = await this.store.change(id, body.revision, value => { editable(value); Object.assign(value, fields); value.attachments = value.attachments.filter(file => keep.includes(file.id)); }, signal);
            this.invalidate(id);
            for (const file of draft.attachments)
                if (!changed.attachments.some(kept => kept.id === file.id))
                    await this.store.removeOwnedFile(id, file);
            return view(changed);
        }
        if (body.action === 'delete') {
            if (body.confirmed !== true)
                throw new DraftError('请先确认删除本地草稿与上传副本');
            await this.store.remove(id, body.revision, signal);
            this.invalidate(id);
            if (draft.state === 'scheduled')
                void this.armSchedule();
            return { removed: true };
        }
        if (body.action === 'copy') {
            if (draft.revision !== body.revision)
                throw new DraftError('草稿已改变，请重新打开后复制', 'draft-conflict');
            if (draft.state === 'sending')
                throw new DraftError('邮件还在提交，请结束后再复制', 'draft-busy');
            if (body.confirmed !== true)
                throw new DraftError('请先核对邮箱，再确认复制为新草稿');
            // A local copy can be edited even if the sender's limit was lowered after drafting.
            const contents = await this.attachments(draft, MAX_DRAFT_ATTACHMENT_BYTES, signal), created = await this.store.create(draftFields(draft), [], signal), files = [];
            try {
                for (const file of contents) {
                    const owned = this.store.uploadPath(created.id, file.filename), stored = { id: randomUUID(), ...owned, owned: true };
                    files.push(stored);
                    await this.writeUpload(owned.path, file.content, signal);
                }
                const changed = await this.store.change(created.id, created.revision, value => { value.attachments = files; if (draft.reply)
                    value.reply = { ...draft.reply }; }, signal);
                return view(changed);
            }
            catch (error) {
                for (const file of files)
                    await this.store.removeOwnedFile(created.id, file);
                await this.store.remove(created.id, created.revision).catch(() => { });
                throw error;
            }
        }
        if (body.action === 'preview') {
            editable(draft);
            if (draft.revision !== body.revision)
                throw new DraftError('草稿已改变，请保存后重新预览', 'draft-conflict');
            if (!draft.subject)
                throw new DraftError('请先填写并保存邮件主题');
            if (!authenticatedMail.getStore())
                throw authorizationRequired();
            const connection = this.connection(draft.account), matching = await matchRecipients(draft.to, draft.cc, connection.policy);
            if (draft.bcc) {
                const hidden = await matchRecipients(draft.bcc, '', connection.policy);
                matching.rows.push(...hidden.rows.map(row => ({ ...row, field: 'bcc' })));
                matching.blocked ||= hidden.blocked;
                matching.skipsApproval &&= hidden.skipsApproval;
            }
            const raw = this.raw(draft), prepared = matching.blocked ? undefined : await this.prepared(raw, 'web', signal);
            const attachments = prepared?.attachments.map((file, index) => ({ ...file, id: draft.attachments[index].id, filename: draft.attachments[index].filename })) ?? [];
            const proof = prepared ? await this.webBroker.preview(prepared.mail, prepared.context) : undefined;
            if (connection.config.transport === 'pop3' && !connection.config.smtp.host)
                throw new DraftError('此账号只配置了 POP3 收信；请先补全 SMTP 发信设置。草稿未发送且仍可编辑。', 'smtp-missing');
            if (connection.key !== this.connection(draft.account).key || (await this.store.get(id)).revision !== draft.revision)
                throw new DraftError('草稿或账号已改变，请重新预览', 'draft-conflict');
            const rendered = prepareMailBody(draft.text, draft.html);
            this.invalidate(id);
            if (this.plans.size >= 3)
                this.plans.delete(this.plans.keys().next().value);
            const plan = { id: randomUUID(), created: this.now(), key: connection.key, draft, raw, ...prepared, ...proof, attachments, blocked: matching.blocked, source: 'web' };
            this.plans.set(plan.id, plan);
            return { id: plan.id, nonce: plan.nonce, requestId: raw.requestId, draft: view(draft), body: { ...rendered, rich: richEmailBody(rendered.html, [], true) }, from: { address: connection.config.user, name: connection.config.senderName }, matching, attachments: attachments.map(({ id, filename, content }) => ({ id, filename, size: content.length, sha256: createHash('sha256').update(content).digest('hex') })), expiresAt: plan.created + 10 * 60 * 1000 };
        }
        if (body.action === 'schedule') {
            if (body.confirmed !== true)
                throw new DraftError('请核对正文、收件人和时间后确认定时发送');
            const plan = typeof body.preview === 'string' ? this.plans.get(body.preview) : undefined;
            if (!plan || plan.draft.id !== id)
                throw new DraftError('预览已过期或已用过，请重新预览', 'draft-preview-expired');
            if (plan.source !== 'web' || !plan.context || !plan.mail || !plan.review || typeof body.nonce !== 'string')
                throw authorizationRequired();
            await this.webBroker.confirm(plan.review, plan.context, body.nonce);
            await this.coordinator().authorize(plan.mail, plan.context, plan.review);
            return this.queuePlan(plan, scheduledTime(body.sendAt ?? draft.sendAt, this.now()), signal);
        }
        if (body.action === 'send') {
            if (draft.sendAt)
                throw new DraftError('此草稿已填写定时时间；请确认定时发送，或先清除时间再立即发送');
            if (body.confirmed !== true)
                throw new DraftError('请核对预览后明确确认发送');
            const plan = typeof body.preview === 'string' ? this.plans.get(body.preview) : undefined;
            if (!plan || plan.draft.id !== id)
                throw new DraftError('预览已过期或已用过，请重新预览', 'draft-preview-expired');
            if (plan.blocked)
                throw new RecipientPolicyError(['One or more recipients are denied']);
            if (plan.source !== 'web' || !plan.context || !plan.review || typeof body.nonce !== 'string')
                throw authorizationRequired();
            await this.webBroker.confirm(plan.review, plan.context, body.nonce);
            return this.sendPlan(plan, signal);
        }
        throw new DraftError('不支持此草稿操作');
    }
    async queuePlan(plan, sendAt, signal) {
        const id = plan.draft.id, draft = plan.draft, copies = [];
        try {
            for (const item of plan.attachments) {
                const owned = { id: item.id, ...this.store.uploadPath(id, item.filename), owned: true };
                copies.push(owned);
                await this.writeUpload(owned.path, item.content, signal);
            }
            const queued = await this.store.sendLock(id, async (current) => {
                const before = await this.store.get(id);
                editable(before);
                if (before.revision !== plan.draft.revision || plan.key !== this.connection(before.account).key)
                    throw new DraftError('草稿、账号或规则已改变，请重新预览', 'draft-conflict');
                await assertRecipientsAllowed(before.to, before.cc, this.connection(before.account).policy);
                return this.store.change(id, before.revision, value => { editable(value); value.state = 'scheduled'; value.requestId = plan.raw?.requestId; value.sendAt = sendAt; value.scheduleKey = plan.key; value.attachments = copies; value.scheduledAttachments = Object.fromEntries(plan.attachments.map(item => [item.id, createHash('sha256').update(item.content).digest('hex')])); delete value.error; }, current);
            }, signal);
            this.invalidate(id);
            for (const item of draft.attachments)
                await this.store.removeOwnedFile(id, item);
            void this.armSchedule();
            return { draft: view(queued) };
        }
        catch (error) {
            for (const item of copies)
                await this.store.removeOwnedFile(id, item);
            throw error;
        }
    }
    /** Called only by the installed host tool hook; no JSON action can create this grant. */
    async approveSchedule(exec, next, approval) {
        const args = exec.arguments;
        if (!args || typeof args !== 'object' || !Object.isFrozen(args))
            throw authorizationRequired();
        this.scheduleGrants.delete(args);
        const { agent, callId, signal, name } = exec;
        const session = agent?.session, header = session?.header, cwd = header?.cwd;
        const sameCall = () => exec.name === name && exec.arguments === args && exec.agent === agent &&
            exec.callId === callId && agent?.session === session && session?.header === header &&
            header?.cwd === cwd && !signal?.aborted && !exec.signal?.aborted;
        const draft = await this.store.get(args.id), sendAt = scheduledTime(args.sendAt, this.now()), key = this.connection(draft.account).key;
        if (args.revision !== undefined && args.revision !== draft.revision)
            throw new DraftError('草稿已改变，请重新确认', 'draft-conflict');
        if (!approval)
            return { kind: 'deny', reason: '定时发送需要单独确认，请打开邮件草稿页' };
        const files = draft.attachments.length ? '；附件 ' + draft.attachments.map(f => f.filename).join('、') : '';
        const decision = await approval.request({ agent, toolName: name, callId, signal, reason: '定时发送 ' + sendAt + '；账号 ' + draft.account + '；收件人 ' + draft.to + '；Cc ' + draft.cc + '；Bcc ' + (draft.bcc || '') + '；主题 ' + draft.subject + files + '；正文 ' + draft.text.slice(0, 2000) });
        if (decision !== 'allowed-once')
            return { kind: 'deny', reason: '定时发送尚未确认，未安排发送' };
        const downstream = await next();
        if (downstream?.kind !== 'allow')
            return downstream;
        const validate = async () => { const current = await this.store.get(draft.id); return sameCall() && current.state === 'draft' && current.revision === draft.revision && this.connection(current.account).key === key; };
        if (!await validate())
            throw authorizationRequired();
        // External files belong to the invoking session. Delivery later reads only queued copies.
        const external = draft.attachments.some(file => !file.owned);
        const workspace = external && typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined;
        const uploads = draft.attachments.some(file => file.owned)
            ? resolve(this.store.root, 'draft-uploads', draft.id) : undefined;
        const raw = this.raw(draft), prepared = await this.prepared(raw, 'tool', signal, validate, { workspace, uploads });
        if (!sameCall())
            throw authorizationRequired();
        const plan = { id: randomUUID(), created: this.now(), key, draft, raw, ...prepared, source: 'tool' };
        plan.attachments = plan.attachments.map((file, index) => ({ ...file, id: draft.attachments[index].id, filename: draft.attachments[index].filename }));
        this.scheduleGrants.set(args, { plan, sendAt, exec, agent, callId, signal, expires: Date.now() + 60000 });
        return downstream;
    }
    async executeSchedule(args, exec) {
        const grant = this.scheduleGrants.get(args);
        this.scheduleGrants.delete(args);
        if (!grant || grant.expires <= Date.now() || grant.exec !== exec || exec.arguments !== args || exec.agent !== grant.agent || exec.callId !== grant.callId || grant.signal?.aborted || exec.signal?.aborted)
            throw authorizationRequired();
        await this.coordinator().authorize(grant.plan.mail, grant.plan.context);
        const active = [grant.signal, exec.signal].filter(Boolean);
        return this.queuePlan(grant.plan, grant.sendAt, active.length ? AbortSignal.any(active) : undefined);
    }
    async sendPlan(plan, signal, scheduled = false) {
        const id = plan.draft.id;
        const canSend = (draft) => scheduled ? assertDue(draft, this.now()) : editable(draft);
        return this.store.sendLock(id, async (current) => {
            const before = await this.store.get(id);
            canSend(before);
            if (before.revision !== plan.draft.revision || plan.key !== this.connection(before.account).key)
                throw new DraftError('草稿、账号或规则已改变，请重新预览', 'draft-conflict');
            await assertRecipientsAllowed(before.to, before.cc, this.connection(before.account).policy);
            current.throwIfAborted();
            if (scheduled) {
                const raw = this.raw(before), prepared = await this.prepared(raw, 'tool', current, async () => {
                    const latest = await this.store.get(id);
                    const elapsed = this.now() - Date.parse(before.sendAt);
                    return elapsed >= 0 && elapsed <= SCHEDULE_GRACE_MS
                        && (latest.state === 'scheduled' && latest.revision === before.revision || latest.state === 'sending' && latest.revision === before.revision + 1)
                        && latest.requestId === raw.requestId && latest.scheduleKey === this.connection(latest.account).key;
                });
                if (prepared.attachments.length !== before.attachments.length || prepared.attachments.some((file, index) => createHash('sha256').update(file.content).digest('hex') !== before.scheduledAttachments?.[before.attachments[index].id]))
                    throw new DraftError('定时附件已改变，邮件未提交');
                Object.assign(plan, { raw, ...prepared });
            }
            const pending = await this.store.change(id, before.revision, value => {
                canSend(value);
                value.state = 'sending';
                value.requestId = plan.raw?.requestId;
                value.attemptAt = new Date(this.now()).toISOString();
            }, current);
            this.invalidate(id);
            let unchanged = false;
            try {
                unchanged = plan.key === this.connection(before.account).key;
            }
            catch { }
            if (!unchanged) {
                await this.store.change(id, pending.revision, value => { value.state = 'draft'; delete value.attemptAt; });
                throw new DraftError('账号或规则已改变，邮件未提交；请重新预览', 'draft-conflict');
            }
            try {
                if (!plan.mail || !plan.context)
                    throw authorizationRequired();
                const permit = await this.coordinator().authorize(plan.mail, plan.context, scheduled ? undefined : plan.review);
                const outcome = await this.coordinator().submit(plan.mail, permit, current);
                const result = await this.store.change(id, pending.revision, value => {
                    value.requestId = outcome.requestId;
                    if (outcome.state === 'submitted') {
                        value.state = 'sent';
                        value.receipt = outcome.receipt;
                        delete value.error;
                    }
                    else if (outcome.state === 'blocked' || outcome.state === 'failed') {
                        value.state = 'draft';
                        value.error = outcome.reason;
                        delete value.attemptAt;
                    }
                    else {
                        value.state = 'uncertain';
                        value.error = '提交结果待核对 / ' + (outcome.reason || outcome.state);
                    }
                });
                return { draft: view(result) };
            }
            catch (error) {
                const code = error?.code;
                if (error instanceof RecipientPolicyError || ['AUTHORIZATION_REQUIRED', 'ACCOUNT_CANNOT_SEND', 'BCC_UNSUPPORTED'].includes(code || '')) {
                    await this.store.change(id, pending.revision, value => { value.state = 'draft'; delete value.attemptAt; });
                    throw error;
                }
                const failed = await this.store.change(id, pending.revision, value => { value.state = 'uncertain'; value.error = '提交结果待核对；不会自动重发。' + this.safe(error); }).catch(() => null);
                if (!failed)
                    throw new DraftError('提交回执保存失败，请核对邮箱', 'draft-storage');
                return { draft: view(failed) };
            }
        }, signal);
    }
    async runScheduled(signal) {
        for (const draft of await this.store.list()) {
            signal?.throwIfAborted();
            if (draft.state !== 'scheduled')
                continue;
            const due = Date.parse(draft.sendAt);
            if (due > this.now())
                continue;
            if (this.missedAtStartup.get(draft.id) === draft.revision) {
                try {
                    await this.store.sendLock(draft.id, current => this.returnDueToDraft(draft, 'DSH 关闭期间错过发送时间，未自动补发；请重新确认 / DSH was closed; confirm a new send time', current), signal);
                }
                catch (error) {
                    if (!(error instanceof DraftError) || error.code !== 'draft-busy')
                        throw error;
                }
                continue;
            }
            try {
                const attempt = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120000)]);
                assertDue(draft, this.now());
                if (draft.scheduleKey !== this.connection(draft.account).key)
                    throw new DraftError('账号或收件人规则已改变，定时已停止；请重新预览 / Account or policy changed; review again');
                await this.sendPlan({ id: randomUUID(), created: this.now(), key: draft.scheduleKey, draft, attachments: [] }, attempt, true);
            }
            catch (error) {
                if (error instanceof DraftError && error.code === 'draft-busy')
                    continue;
                await this.returnDueToDraft(draft, this.safe(error));
            }
        }
    }
    async returnDueToDraft(draft, message, signal) {
        // Only the revision observed by this scheduler can be retired. A second host
        // can cancel and re-queue the same draft while the old worker is waiting.
        try {
            await this.store.change(draft.id, draft.revision, value => {
                if (value.state !== 'scheduled' || Date.parse(value.sendAt) > this.now())
                    throw new DraftError('定时已改变或尚未到达', 'draft-conflict');
                value.state = 'draft';
                value.error = message;
                delete value.scheduleKey;
                delete value.scheduledAttachments;
            }, signal);
        }
        catch (error) {
            if (!(error instanceof DraftError) || !['draft-conflict', 'draft-missing', 'draft-busy'].includes(error.code))
                throw error;
        }
    }
    async armSchedule() {
        const signal = this.scheduleController?.signal;
        if (!signal || signal.aborted || this.scheduleWork)
            return;
        const generation = ++this.scheduleGeneration;
        if (this.scheduleTimer)
            clearTimeout(this.scheduleTimer);
        // A transient read error must not leave an active scheduler without a timer.
        let delay = 5000;
        if (!this.scheduleError) {
            try {
                const times = (await this.store.list()).filter(d => d.state === 'scheduled').map(d => Date.parse(d.sendAt));
                delay = times.length ? Math.max(500, Math.min(60000, Math.min(...times) - this.now())) : 60000;
            }
            catch (error) {
                if (!signal.aborted && generation === this.scheduleGeneration)
                    this.scheduleError = this.safe(error);
            }
        }
        if (signal.aborted || generation !== this.scheduleGeneration)
            return;
        this.scheduleTimer = setTimeout(() => { void this.schedulerPass(signal); }, delay);
        this.scheduleTimer.unref?.();
    }
    async schedulerPass(signal) {
        if (signal.aborted || this.scheduleWork)
            return;
        // Queue edits during this pass are picked up when it re-arms. Never replace
        // the in-flight promise that stopScheduler must drain.
        this.scheduleWork = (async () => {
            try {
                if (this.startupCutoff !== undefined) {
                    await this.recover(signal, this.startupCutoff);
                    signal.throwIfAborted();
                    this.startupCutoff = undefined;
                }
                await this.runScheduled(signal);
                if (!signal.aborted)
                    this.scheduleError = '';
            }
            catch (error) {
                if (!signal.aborted)
                    this.scheduleError = this.safe(error);
            }
        })();
        await this.scheduleWork;
        this.scheduleWork = undefined;
        if (!signal.aborted)
            await this.armSchedule();
    }
    async startScheduler() {
        if (this.scheduleActive)
            return;
        this.scheduleActive = true;
        const controller = this.scheduleController = new AbortController();
        this.startupCutoff = this.now();
        if (this.scheduleWork)
            await this.scheduleWork;
        await this.schedulerPass(controller.signal);
    }
    async stopScheduler() {
        this.scheduleActive = false;
        this.scheduleGeneration++;
        if (this.scheduleTimer)
            clearTimeout(this.scheduleTimer);
        this.scheduleController?.abort();
        await this.scheduleWork;
    }
    async writeUpload(path, content, signal) {
        signal?.throwIfAborted();
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const file = await open(path, 'wx', 0o600);
        try {
            await file.writeFile(content);
            signal?.throwIfAborted();
            await file.sync();
        }
        finally {
            await file.close();
        }
    }
    async upload(request, body, signal) {
        const id = request.headers.get('x-dsh-draft-id') ?? '', revision = Number(request.headers.get('x-dsh-draft-revision')), draft = await this.store.get(id);
        editable(draft);
        if (draft.revision !== revision || draft.attachments.length >= 10)
            throw new DraftError('草稿已改变或附件已达 10 个，请保存并重新打开后添加', 'draft-conflict');
        let filename;
        try {
            filename = decodeURIComponent(request.headers.get('x-dsh-draft-filename') ?? '');
        }
        catch {
            throw new DraftError('附件名称无效');
        }
        if (!filename || filename.length > 500)
            throw new DraftError('附件名称为空或过长');
        const existingSize = await this.attachmentSize(draft);
        const cap = this.attachmentCap(draft.account), remaining = cap - existingSize;
        const tooLarge = attachmentSizeError(cap);
        if (remaining < 0 || Number(request.headers.get('content-length')) > remaining)
            throw tooLarge;
        const owned = { id: randomUUID(), ...this.store.uploadPath(id, filename), owned: true };
        try {
            await this.writeUpload(owned.path, requestChunks(body, remaining, tooLarge, signal), signal);
            const total = existingSize + (await stat(owned.path)).size;
            const changed = await this.store.change(id, revision, value => {
                editable(value);
                const currentCap = this.attachmentCap(value.account);
                if (total > currentCap)
                    throw attachmentSizeError(currentCap);
                value.attachments.push(owned);
            }, signal);
            this.invalidate(id);
            return view(changed);
        }
        catch (error) {
            await this.store.removeOwnedFile(id, owned);
            throw error;
        }
    }
    async fetch(request) {
        const site = request.headers.get('sec-fetch-site'), origin = request.headers.get('origin'), desktop = origin === 'dsh-app://app';
        const fail = (status, error) => json(status, { ok: false, error: { code: error instanceof DraftError ? error.code : error?.code === 'SETTINGS_CONFLICT' ? 'settings-conflict' : 'draft-invalid', message: this.safe(error) } });
        if (site && !['same-origin', 'none'].includes(site) && !desktop)
            return fail(403, new DraftError('请从邮件草稿面板操作'));
        if (origin && !desktop) {
            try {
                const url = new URL(origin);
                if (!['http:', 'https:'].includes(url.protocol) || url.host !== (request.headers.get('host') || new URL(request.url).host))
                    return fail(403, new DraftError('拒绝跨源操作'));
            }
            catch {
                return fail(403, new DraftError('无效来源'));
            }
        }
        try {
            this.prune();
            if (request.method === 'GET') {
                const url = new URL(request.url), plan = this.plans.get(url.searchParams.get('preview') ?? ''), file = plan?.attachments.find(file => file.id === url.searchParams.get('attachment'));
                if (!plan || !file || plan.key !== this.connection(plan.draft.account).key)
                    return fail(404, new DraftError('附件预览已失效，请重新预览'));
                return new Response(new Uint8Array(file.content), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename), 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
            }
            if (request.method !== 'POST')
                return fail(405, new DraftError('请使用草稿面板支持的操作'));
            const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
            if (request.headers.get('x-dsh-email-draft') !== '1' || !['application/json', 'application/octet-stream'].includes(type ?? ''))
                return fail(403, new DraftError('请从邮件草稿面板操作'));
            if (!request.body)
                throw new DraftError('请求为空');
            const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120000)]);
            if (type === 'application/octet-stream')
                return json(200, { ok: true, value: await this.upload(request, request.body, signal) });
            const chunks = [];
            for await (const chunk of requestChunks(request.body, 256 * 1024, new DraftError('请求超过大小上限', 'draft-too-large'), signal))
                chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!body || typeof body !== 'object' || Array.isArray(body))
                throw new DraftError('请求必须为对象');
            return json(200, { ok: true, value: await this.action(body, signal) });
        }
        catch (error) {
            if (error instanceof DraftError && error.code === 'draft-too-large')
                return fail(413, error);
            return fail(error instanceof DraftError && ['draft-conflict', 'draft-busy', 'draft-submitted'].includes(error.code) || error?.code === 'SETTINGS_CONFLICT' ? 409 : 400, error);
        }
    }
}
export function installEmailDrafts(ctx, backend) {
    ctx.inject?.(['connection'], (host) => {
        const secret = randomBytes(32), generation = {}, sessions = new Map();
        let active = true;
        const cleanup = () => { active = false; sessions.clear(); };
        host.effect?.(() => cleanup);
        host.on?.('dispose', cleanup);
        host.on?.('connection/request', async (request, _response, next) => {
            let path = '';
            try {
                path = new URL(request.url || '', 'http://dsh.local').pathname;
            }
            catch { }
            const cookie = request.headers?.cookie;
            if (!active || !path.startsWith(EMAIL_DRAFT_ROUTE) || typeof cookie !== 'string' || !cookie || cookie.length > 8192)
                return next();
            const key = createHmac('sha256', secret).update(cookie).digest('hex');
            let carrier = sessions.get(key);
            if (!carrier) {
                carrier = { carrier: generation, session: {} };
                if (sessions.size >= 128)
                    sessions.delete(sessions.keys().next().value);
                sessions.set(key, carrier);
            }
            return authenticatedMail.run(carrier, () => next());
        });
        host.connection?.fetch?.register?.({ path: EMAIL_DRAFT_ROUTE, methods: ['POST', 'GET'], requestBody: 'buffered', fetch: (request) => active ? backend.fetch(request) : Promise.resolve(json(403, { ok: false })) });
        host.connection?.fetch?.register?.({ path: EMAIL_DRAFT_ROUTE + '/upload', methods: ['POST'], requestBody: 'streaming', fetch: (request) => active ? backend.fetch(request) : Promise.resolve(json(403, { ok: false })) });
    });
}
