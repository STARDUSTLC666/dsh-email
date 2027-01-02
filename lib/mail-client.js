import { ImapFlow } from 'imapflow';
import { graphAuth, graphLogin } from './exchange-online-login.js';
import { graphHttp, sendGraphMessage } from './microsoft-graph.js';
import { randomUUID } from 'node:crypto';
import { mailContentId, richEmailBody } from './rich-body.js';
import { previewImapTrash, moveImapMessages } from './imap-trash.js';
import { folderPath, assertCustomFolder, previewFolderMutation, purgeConfirmedFolder } from './imap-folders.js';
import nodemailer from 'nodemailer';
import { constants } from 'node:fs';
import { mkdir, open, stat, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { draftAttachmentLimit } from './config.js';
import { getFreshAccessToken, OAuth2Error } from './oauth2.js';
import { redactCredentials } from './credential-redaction.js';
export { redactCredentials } from './credential-redaction.js';
import { prepareMailBody } from './outgoing-body.js';
import { rasterMime } from './rich-body.js';
import { escapeMailHtml } from './mail-html.js';
import { attribution, replyDate, replyWords } from './reply-locale.js';
import { takeOutgoingSendPermit } from './approval.js';
import { assertRecipientsAllowed } from './recipient-policy.js';
import { mailTlsOptions } from './mail-tls.js';
import { imapNetwork, openMailSocketOnRoute, openMailSocketWithRoute } from './network.js';
import { flattenAddresses, parseRawMessage, sanitizeFilename, stripHtml, truncateText } from './parse.js';
export class MailError extends Error {
    constructor(message) {
        super(message);
        this.name = 'MailError';
    }
}
export function messageOf(error, fallback) {
    return error instanceof Error && error.message !== '' ? error.message : fallback;
}
function networkContext(name, cfg) { return { accountId: name, input: cfg.network }; }
function accountOnRoute(cfg, selected) {
    return selected.route === undefined ? cfg : { ...cfg, network: { ...cfg.network, account: { mode: selected.route, ...(selected.route === 'proxy' && selected.proxyUrl ? { proxyUrl: selected.proxyUrl } : {}) } } };
}
function proxyForImap(route) {
    if (route.route === 'direct')
        return undefined;
    if (route.proxyUrl === undefined)
        throw new MailError('IMAP proxy route has no proxy URL');
    // ImapFlow's SOCKS5 connector sends hostnames as domain addresses; normalize
    // the scheme only because that parser does not accept the socks5h alias.
    return route.proxyUrl.replace(/^socks5h:/i, 'socks5:');
}
/**
 * The IMAP `auth` block for one account. Pure so the shape the library
 * receives is testable without a socket: an OAuth2 account authenticates with
 * `accessToken` (imapflow then runs AUTHENTICATE XOAUTH2) and a password
 * account with `pass`, exactly as before.
 */
export function imapAuthOf(cfg, accessToken) {
    return cfg.authKind === 'oauth2'
        ? { user: cfg.authUser, accessToken: accessToken ?? '' }
        : { user: cfg.authUser, pass: cfg.authPassword };
}
/**
 * Nodemailer consumes an OAuth2 token through accessToken, not pass.
 * Refresh remains owned by this plugin; no refresh credentials leave here.
 */
export function smtpAuthOf(cfg, accessToken) {
    return cfg.authKind === 'oauth2'
        ? { type: 'OAuth2', user: cfg.authUser, accessToken: accessToken ?? '' }
        : { user: cfg.authUser, pass: cfg.authPassword };
}
/** The message an OAuth2 account gets when the mailbox has to be logged into again. */
export const OAUTH2_RELOGIN_MESSAGE = '邮箱登录失败：请到设置页重新登录（Microsoft 账号使用设备码登录，不使用授权码）';
/**
 * True for the errors both libraries report when the server rejects the
 * credentials. An expired access token is indistinguishable from a wrong
 * password at this level, so the connection retries once with a forced refresh
 * before it believes the token is really dead.
 */
export function looksLikeAuthFailure(error) {
    const raw = messageOf(error, '').toLowerCase();
    if (raw === '')
        return false;
    return raw.includes('authentication')
        || raw.includes('authenticate')
        || raw.includes('auth failed')
        || raw.includes('login')
        || raw.includes('command failed')
        || raw.includes('invalid credentials')
        || raw.includes('xoauth2');
}
/** True when any bodyStructure node declares an attachment disposition. */
function structureHasAttachment(node) {
    if (node === null || node === undefined || typeof node !== 'object')
        return false;
    if (node.disposition === 'attachment')
        return true;
    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    return children.some(structureHasAttachment);
}
/** Walk a bodyStructure tree collecting attachment parts (DFS, same order as mailparser). */
function collectAttachmentParts(node, out = []) {
    if (node === null || node === undefined || typeof node !== 'object')
        return out;
    const isEmbedded = typeof node.type === 'string' && node.type.startsWith('message/rfc822');
    if (node.part !== undefined && (node.disposition === 'attachment' || (typeof node.type === 'string' && node.type.startsWith('image/')) || (isEmbedded && node.disposition !== 'inline'))) {
        const filename = node.dispositionParameters?.filename ?? node.parameters?.name ?? 'part-' + node.part;
        out.push({
            part: String(node.part),
            filename: String(filename),
            contentType: typeof node.type === 'string' ? node.type : 'application/octet-stream',
            size: typeof node.size === 'number' && Number.isFinite(node.size) && node.size >= 0 ? node.size : 0,
            ...(typeof node.id === 'string' ? { contentId: node.id } : {}),
        });
    }
    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const child of children)
        collectAttachmentParts(child, out);
    return out;
}
/**
 * Map the index in the mailparser attachment list (what email_read showed the
 * model) onto a bodyStructure part. Real IMAP section ids are authoritative.
 * Legacy mailparser indexes need one-to-one name/type/size matching so duplicate
 * filenames cannot repeatedly select the first attachment.
 */
export function selectAttachmentPart(readAttachments, parts, index) {
    const meta = readAttachments[index];
    if (meta === undefined)
        return undefined;
    const hasSectionId = (item) => /^\d+(?:\.\d+)*$/.test(item.part);
    if (hasSectionId(meta))
        return parts.find(part => part.part === meta.part);
    const used = new Set();
    // Reserve exact identities even if mixed with older parsed metadata.
    for (const item of readAttachments)
        if (hasSectionId(item))
            used.add(item.part);
    for (let position = 0; position <= index; position++) {
        const item = readAttachments[position];
        if (hasSectionId(item))
            continue;
        const available = parts.filter(part => !used.has(part.part));
        const sameName = (part) => part.filename === item.filename || sanitizeFilename(part.filename) === item.filename;
        const tolerance = Math.max(64, Math.ceil(item.size * 0.5));
        const sameTypeAndSize = (part) => part.contentType === item.contentType && Math.abs(part.size - item.size) <= tolerance;
        const match = available.find(part => sameName(part) && sameTypeAndSize(part))
            ?? available.find(sameName) ?? available.find(sameTypeAndSize);
        if (position === index)
            return match;
        if (match !== undefined)
            used.add(match.part);
    }
    return undefined;
}
/**
 * Leaf text/* parts that can carry the message body, attachment parts excluded.
 * This is what email_read / the search fallback fetch instead of the whole
 * source: a 20 MiB attachment must not be downloaded just to read the text.
 */
function collectTextParts(node, out = []) {
    if (node === null || node === undefined || typeof node !== 'object')
        return out;
    // message/rfc822 整段是一封内嵌邮件（附件），它的正文分段不是本封的正文。
    if (typeof node.type === 'string' && node.type.toLowerCase().startsWith('message/rfc822'))
        return out;
    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    if (children.length === 0) {
        const type = typeof node.type === 'string' ? node.type.toLowerCase() : '';
        if (type.startsWith('text/') && node.disposition !== 'attachment') {
            out.push({ key: node.part === undefined || node.part === null ? '1' : String(node.part), type });
        }
        return out;
    }
    for (const child of children)
        collectTextParts(child, out);
    return out;
}
/** The body parts worth fetching: text/plain first, text/html as the fallback. */
function selectBodyParts(node) {
    const parts = collectTextParts(node);
    const plain = parts.find(part => part.type === 'text/plain');
    const html = parts.find(part => part.type === 'text/html');
    return {
        ...(plain !== undefined ? { plain } : {}),
        ...(html !== undefined ? { html } : {}),
    };
}
/** The From header: `user` is the visible address, `senderName` only labels it. */
function senderOf(cfg) {
    return cfg.senderName === '' ? cfg.user : { name: cfg.senderName, address: cfg.user };
}
/** Case-insensitive match of a query against subject/from/body text. */
export function messageMatchesQuery(subject, fromText, body, query) {
    const q = query.toLowerCase();
    return subject.toLowerCase().includes(q)
        || fromText.toLowerCase().includes(q)
        || body.toLowerCase().includes(q);
}
/** Explicit Cc recipients are additional to those carried by reply-all. */
export function replyCc(reply, extra) {
    return [reply.cc, extra?.trim()].filter(Boolean).join(', ');
}
/** Pull Message-ID / References out of a raw RFC822 source (header section only). */
export function extractMessageIds(source) {
    const headerEnd = source.indexOf('\r\n\r\n');
    const head = source.slice(0, headerEnd === -1 ? Math.min(source.length, 32768) : headerEnd).toString('latin1');
    const idMatch = head.match(/^message-id:\s*<([^>]+)>/im);
    // References can fold across continuation lines; collect every <id> token up to the next header.
    const refBlock = head.match(/^references:((?:[^\r\n]|\r?\n[ \t])*)/im);
    const refs = refBlock === null ? [] : [...refBlock[1].matchAll(/<([^>]+)>/g)].map(m => m[1]);
    return { messageId: idMatch === null ? '' : idMatch[1], references: refs.join(' ') };
}
function formatAddress(entry) {
    if (entry.address === undefined)
        return entry.name ?? '';
    const name = entry.name?.replace(/[\r\n]+/g, ' ').trim();
    if (!name)
        return entry.address;
    // Quote display names with address-list punctuation, such as "Last, First".
    const label = /[",\\<>()[\]:;@]/.test(name) ? '"' + name.replace(/["\\]/g, '\\$&') + '"' : name;
    return label + ' <' + entry.address + '>';
}
function dedupeAddresses(entries, exclude) {
    const seen = new Set();
    const excluded = new Set((Array.isArray(exclude) ? exclude : [exclude]).map(a => a.trim().toLowerCase()).filter(a => a !== ''));
    const out = [];
    for (const entry of entries) {
        const addr = (entry.address ?? '').toLowerCase();
        if (addr === '' || excluded.has(addr) || seen.has(addr))
            continue;
        seen.add(addr);
        out.push(entry);
    }
    return out;
}
function stripReplyPrefix(subject, prefix) {
    return subject.replace(new RegExp('^(?:' + prefix.source + '\\s*)+', 'i'), '').trim();
}
const QUOTE_MAX_CHARS = 20000;
const FORWARD_MAX_CHARS = 4000;
/**
 * Compose the outgoing message for a reply/reply-all/forward. Pure so it can
 * be tested without a connection: recipients exclude the sending account,
 * subject prefixes never stack, the original text is quoted underneath.
 */
export function buildReplyMessage(original, mode, selfAddress, text, forwardTo = '', options = {}) {
    const words = replyWords(options.locale), body = prepareMailBody(text, options.html);
    const fromText = original.from.map(formatAddress).filter(Boolean).join(', ') || '(' + words.unknownSender + ')';
    const self = (Array.isArray(selfAddress) ? selfAddress : [selfAddress]).filter(a => a.trim() !== '');
    if (mode === 'forward') {
        const to = forwardTo.trim();
        if (to === '')
            throw new MailError('forward 模式需要 to 参数指定转发收件人');
        const fwdBody = original.text.length > FORWARD_MAX_CHARS
            ? original.text.slice(0, FORWARD_MAX_CHARS) + '\n…[' + words.truncated + ']'
            : original.text;
        const header = '---------- ' + words.forward + ' ----------\n' + words.from + ': ' + fromText
            + (original.date !== '' ? '\n' + words.date + ': ' + replyDate(original.date, options) : '')
            + '\n' + words.subject + ': ' + (original.subject || '(' + words.noSubject + ')')
            + (original.to.length > 0 ? '\n' + words.to + ': ' + original.to.map(a => a.address).filter(Boolean).join(', ') : '');
        return {
            to,
            subject: 'Fwd: ' + stripReplyPrefix(original.subject, /fwd:|fw:|re:/),
            text: body.text + '\n\n' + header + '\n\n' + fwdBody,
            ...(body.html ? { html: body.html + '<hr><p>' + escapeMailHtml(header).replace(/\n/g, '<br>') + '</p><blockquote>' + escapeMailHtml(fwdBody).replace(/\n/g, '<br>') + '</blockquote>' } : {}),
            ...(original.messageId !== '' ? { references: (original.references !== '' ? original.references + ' ' : '') + original.messageId } : {}),
        };
    }
    let recipients;
    let copyRecipients = [];
    if (mode === 'reply-all') {
        recipients = dedupeAddresses([...original.from, ...original.to], self);
        copyRecipients = dedupeAddresses(original.cc, [...self, ...recipients.map(entry => entry.address ?? '')]);
        if (recipients.length === 0) {
            // A sent copy may have only external Cc recipients left after removing self.
            recipients = copyRecipients.length ? copyRecipients.splice(0, 1) : dedupeAddresses(original.from, '');
        }
    }
    else {
        recipients = dedupeAddresses(original.from, '');
    }
    if (recipients.length === 0) {
        throw new MailError('原邮件没有可用的发件人地址，无法回复；可用 email_send 手动发送');
    }
    const quoteText = original.text.length > QUOTE_MAX_CHARS
        ? original.text.slice(0, QUOTE_MAX_CHARS) + '\n…[' + words.truncated + ']'
        : original.text;
    const line = attribution(original.date, fromText, options);
    const quote = line + '\n'
        + quoteText.split('\n').map(line => '> ' + line).join('\n');
    const built = {
        to: recipients.map(formatAddress).join(', '),
        ...(copyRecipients.length ? { cc: copyRecipients.map(formatAddress).join(', ') } : {}),
        subject: 'Re: ' + stripReplyPrefix(original.subject, /re:/),
        text: body.text + '\n\n' + quote,
        ...(body.html ? { html: body.html + '<p>' + escapeMailHtml(line) + '</p><blockquote>' + escapeMailHtml(quoteText).replace(/\n/g, '<br>') + '</blockquote>' } : {}),
    };
    if (original.messageId !== '') {
        built.inReplyTo = original.messageId;
        built.references = (original.references !== '' ? original.references + ' ' : '') + original.messageId;
    }
    return built;
}
function flattenAddressText(value) {
    return flattenAddresses(value)
        .map(a => (a.name ?? '') + ' ' + (a.address ?? ''))
        .join(' ');
}
function toIso(date) {
    return date instanceof Date ? date.toISOString() : '';
}
/**
 * \Seen out of a FETCH response, or undefined when the server (or a test double)
 * did not report flags: unknown is not the same as unread.
 */
function seenFlag(flags) {
    if (flags instanceof Set)
        return flags.has('\\Seen');
    if (Array.isArray(flags))
        return flags.includes('\\Seen');
    return undefined;
}
function listedFrom(envelope, size, hasAttachments) {
    return {
        uid: envelope.uid,
        date: toIso(envelope.envelope?.date),
        from: flattenAddresses(envelope.envelope?.from),
        subject: envelope.envelope?.subject ?? '',
        seen: envelope.flags?.has('\\Seen') === true,
        flagged: envelope.flags?.has('\\Flagged') === true,
        size: size ?? 0,
        hasAttachments,
    };
}
/** email_attachment reuses the MIME index email_read already parsed; keep a few. */
const READ_CACHE_MAX = 16;
const READ_CACHE_TTL_MS = 10 * 60 * 1000;
/** Folder names change rarely; a short TTL keeps email_folders off the wire. */
const FOLDER_CACHE_TTL_MS = 60 * 1000;
/**
 * One mailbox pool for the whole plugin: pooled IMAP connections per account.
 */
export class EmailPool {
    settings;
    observeSend;
    imaps = new Map();
    smtps = new Map();
    sentCopyControllers = new Set();
    queues = new Map();
    idleTimer;
    disposed = false;
    /** Exchange (EWS) accounts submit the composed MIME through this hook instead of SMTP. */
    ewsSender;
    constructor(settings, observeSend) {
        this.settings = settings;
        this.observeSend = observeSend;
    }
    account(name) {
        const cfg = this.settings.accounts.get(name);
        if (cfg === undefined) {
            throw new MailError('未知账号 "' + name + '"，可用：' + [...this.settings.accounts.keys()].join('、'));
        }
        return cfg;
    }
    resolveName(name) {
        return name?.trim() || this.settings.defaultAccount;
    }
    /** Serialize operations per account: one IMAP connection serves one op at a time. */
    enqueue(name, task, signal) {
        const prev = this.queues.get(name) ?? Promise.resolve();
        const run = async () => {
            signal?.throwIfAborted();
            return task();
        };
        const next = prev.then(run, run);
        this.queues.set(name, next.then(() => undefined, () => undefined));
        return next;
    }
    readCache = new Map();
    folderCache = new Map();
    /** UIDVALIDITY 变了以后同一 uid 可能指向另一封邮件，缓存键必须带上它。 */
    uidValidityOf(client) {
        const mailbox = client.mailbox;
        const value = mailbox === false ? 0 : Number(mailbox.uidValidity ?? 0);
        return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }
    /** Remember a parsed attachment index so email_attachment can skip the refetch. */
    rememberRead(account, folder, uidValidity, uid, parsed) {
        const key = account + '\u0000' + folder + '\u0000' + uidValidity + '\u0000' + uid;
        this.readCache.delete(key);
        this.readCache.set(key, { ...parsed, at: Date.now() });
        while (this.readCache.size > READ_CACHE_MAX) {
            const oldest = this.readCache.keys().next();
            if (oldest.done === true)
                break;
            this.readCache.delete(oldest.value);
        }
    }
    /**
     * The attachment index for one message: the cached one when email_read already
     * produced it, otherwise a fresh parse of the full source plus its bodyStructure.
     */
    async attachmentIndexOf(client, account, folder, uid, signal) {
        const uidValidity = this.uidValidityOf(client);
        const cached = this.recallRead(account, folder, uidValidity, uid);
        if (cached !== undefined)
            return cached;
        // 附件索引只需要 MIME 结构：bodyStructure 已经给出每个附件的 part/名称/大小，
        // 不必为了拿它先拉整封 source（第一次就下载附件的邮件也一样）。
        const message = await client.fetchOne(uid, { uid: true, bodyStructure: true }, { uid: true });
        if (message === false || message === undefined) {
            throw new MailError('找不到 uid=' + uid + ' 的邮件（可能已被删除，或不在文件夹 "' + folder + '"）');
        }
        signal?.throwIfAborted();
        if (message.bodyStructure !== undefined) {
            const parts = collectAttachmentParts(message.bodyStructure);
            const attachments = parts.map(part => ({ filename: part.filename, contentType: part.contentType, size: part.size, part: part.part }));
            const parsed = { attachments, parts };
            this.rememberRead(account, folder, uidValidity, uid, parsed);
            return parsed;
        }
        // 服务器没给 bodyStructure：退回整封解析，行为和以前一样。
        const full = message.source !== undefined
            ? message
            : await client.fetchOne(uid, { uid: true, source: true, bodyStructure: true }, { uid: true });
        if (full === false || full === undefined || full.source === undefined) {
            throw new MailError('找不到 uid=' + uid + ' 的邮件（可能已被删除，或不在文件夹 "' + folder + '"）');
        }
        const body = await parseRawMessage(full.source, this.settings.maxBodyChars);
        signal?.throwIfAborted();
        const parsed = { attachments: body.attachments, parts: collectAttachmentParts(full.bodyStructure) };
        this.rememberRead(account, folder, uidValidity, uid, parsed);
        return parsed;
    }
    recallRead(account, folder, uidValidity, uid) {
        const key = account + '\u0000' + folder + '\u0000' + uidValidity + '\u0000' + uid;
        const hit = this.readCache.get(key);
        if (hit === undefined)
            return undefined;
        if (Date.now() - hit.at > READ_CACHE_TTL_MS) {
            this.readCache.delete(key);
            return undefined;
        }
        return hit;
    }
    async withImap(accountName, folder, run, readOnly = true, signal) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        return this.enqueue(name, () => this.imapRun(name, cfg, folder, readOnly, run, signal), signal);
    }
    async selectImapRoute(name, cfg, signal) {
        return imapNetwork.selectRoute(networkContext(name, cfg), { protocol: 'imap', host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.secure }, signal);
    }
    createImap(auth, cfg, route) {
        // ImapFlow owns the authenticated connection. The anonymous socket above
        // only selects a route; SOCKS5 keeps the hostname for proxy-side DNS.
        const proxy = proxyForImap(route);
        const client = new ImapFlow({
            host: cfg.imap.host,
            port: cfg.imap.port,
            secure: cfg.imap.secure,
            auth,
            logger: false,
            tls: mailTlsOptions(),
            connectionTimeout: cfg.imap.connectionTimeoutMs ?? 30000,
            greetingTimeout: 30000,
            socketTimeout: cfg.imap.socketTimeoutMs ?? 60000,
            ...(proxy !== undefined ? { proxy } : {}),
        });
        client.on('error', () => {
            for (const [name, entry] of this.imaps) {
                if (entry.client === client && entry.inUse === 0) {
                    void this.evictImap(name);
                    return;
                }
            }
        });
        return client;
    }
    /**
     * Dial and authenticate one fresh IMAP connection.
     *
     * A password account connects once. An OAuth2 account connects with a fresh
     * access token and, when the server rejects it, refreshes once and tries
     * again: a token that expired between the freshness check and the dial is
     * indistinguishable from a wrong password at the socket, and guessing wrong
     * would send the user through a browser login for nothing.
     */
    async connectImap(name, cfg, forceToken = false, signal) {
        const oauth2 = cfg.authKind === 'oauth2';
        let token;
        if (oauth2) {
            try {
                token = await getFreshAccessToken(name, cfg, { force: forceToken });
            }
            catch (error) {
                throw this.oauth2ErrorOf(error);
            }
        }
        signal?.throwIfAborted();
        let route = await this.selectImapRoute(name, cfg, signal);
        let preAuthNetworkFailure = false;
        const attempt = async (accessToken) => {
            signal?.throwIfAborted();
            const client = this.createImap(imapAuthOf(cfg, accessToken), cfg, route);
            preAuthNetworkFailure = false;
            let authenticationStarted = false;
            // ImapFlow 2.2.1 enters this method before emitting LOGIN/AUTHENTICATE.
            const native = client;
            const authenticate = native.authenticate;
            if (authenticate)
                native.authenticate = () => { authenticationStarted = true; return authenticate.call(client); };
            let onAbort;
            const aborted = signal === undefined ? undefined : new Promise((_resolve, reject) => {
                onAbort = () => {
                    try {
                        client.close();
                    }
                    catch { /* connection may already be closed */ }
                    reject(signal.reason ?? new Error('IMAP connection aborted'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted)
                    onAbort();
            });
            try {
                const connecting = client.connect();
                if (aborted === undefined)
                    await connecting;
                else
                    await Promise.race([connecting, aborted]);
                return client;
            }
            catch (error) {
                const code = error instanceof Error ? error.code : undefined;
                preAuthNetworkFailure = !authenticationStarted && !client.authenticated && !signal?.aborted
                    && ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT'].includes(code ?? '');
                try {
                    client.close();
                }
                catch { /* connection may already be closed */ }
                throw error;
            }
            finally {
                if (authenticate)
                    native.authenticate = authenticate;
                if (onAbort !== undefined)
                    signal?.removeEventListener('abort', onAbort);
            }
        };
        const connectSelected = async () => {
            try {
                return await attempt(token);
            }
            catch (error) {
                if (!preAuthNetworkFailure || route.route !== 'direct' || !route.alternateProxyUrl)
                    throw error;
                const alternate = { route: 'proxy', proxyUrl: route.alternateProxyUrl };
                route = await imapNetwork.selectRoute(networkContext(name, cfg), { protocol: 'imap', host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.secure }, signal, alternate);
                return await attempt(token);
            }
        };
        try {
            return await connectSelected();
        }
        catch (error) {
            if (signal?.aborted === true)
                throw error;
            if (!oauth2 || !looksLikeAuthFailure(error))
                throw error;
            try {
                token = await getFreshAccessToken(name, accountOnRoute(cfg, route), { force: true });
            }
            catch (refreshError) {
                throw this.oauth2ErrorOf(refreshError);
            }
            return await attempt(token);
        }
    }
    /** The token store's own errors are already actionable; never dress them as IMAP failures. */
    oauth2ErrorOf(error) {
        if (error instanceof OAuth2Error)
            return new MailError(redactCredentials(error.message));
        if (error instanceof MailError)
            return error;
        return new MailError(OAUTH2_RELOGIN_MESSAGE + '（' + redactCredentials(messageOf(error, '未知错误')) + '）');
    }
    async imapRun(name, cfg, folder, readOnly, run, signal) {
        let entry = this.imaps.get(name);
        let activeClient = entry?.client;
        const onAbort = () => {
            // ImapFlow has no per-command AbortSignal option. Closing the owned
            // connection is its cooperative cancellation mechanism and makes the
            // in-flight command settle before this method returns.
            try {
                activeClient?.close();
            }
            catch { /* already closed */ }
        };
        signal?.throwIfAborted();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            if (entry === undefined || !entry.client.usable) {
                if (entry !== undefined)
                    await this.evictImap(name);
                const client = await this.connectImap(name, cfg, false, signal);
                activeClient = client;
                signal?.throwIfAborted();
                entry = { client, selected: null, selectedReadOnly: true, lastUsed: Date.now(), inUse: 0 };
                this.imaps.set(name, entry);
            }
            activeClient = entry.client;
            entry.lastUsed = Date.now();
            entry.inUse += 1;
            // Reopen when the folder changes or when the caller needs a different
            // access mode (email_mark writes flags / moves messages).
            if (folder !== null && (entry.selected !== folder || entry.selectedReadOnly !== readOnly)) {
                await entry.client.mailboxOpen(folder, { readOnly });
                signal?.throwIfAborted();
                entry.selected = folder;
                entry.selectedReadOnly = readOnly;
            }
            const result = await run(entry.client);
            signal?.throwIfAborted();
            entry.lastUsed = Date.now();
            return result;
        }
        catch (error) {
            await this.evictImap(name);
            signal?.throwIfAborted();
            throw this.normalizeImapError(error, folder, cfg.authKind);
        }
        finally {
            signal?.removeEventListener('abort', onAbort);
            if (entry !== undefined)
                entry.inUse = Math.max(0, entry.inUse - 1);
        }
    }
    normalizeImapError(error, folder, authKind = 'password') {
        const raw = messageOf(error, 'IMAP 操作失败');
        const lower = raw.toLowerCase();
        const safe = redactCredentials(raw);
        if (lower.includes('authentication') || lower.includes('login')) {
            // An OAuth2 account has no 授权码 to check: the only fix is a new login.
            return new MailError(authKind === 'oauth2'
                ? OAUTH2_RELOGIN_MESSAGE + '（' + safe + '）'
                : '邮箱登录失败：' + safe + '（请检查 user 与授权码）');
        }
        if (lower.includes('nonselect') || lower.includes('does not exist') || lower.includes('nonexistent')) {
            return new MailError('找不到邮箱文件夹 "' + (folder ?? '') + '"：' + safe);
        }
        return new MailError(safe);
    }
    async evictImap(name) {
        const entry = this.imaps.get(name);
        if (entry === undefined)
            return;
        this.imaps.delete(name);
        try {
            await entry.client.logout();
        }
        catch { /* already closed */ }
    }
    /** Reap IMAP connections idle for longer than idleTimeoutMs. */
    startIdleSweep() {
        if (this.idleTimer !== undefined)
            return;
        const intervalMs = Math.max(5000, Math.min(this.settings.idleTimeoutMs / 2, 30000));
        this.idleTimer = setInterval(() => {
            const now = Date.now();
            for (const [name, entry] of this.imaps) {
                if (entry.inUse === 0 && now - entry.lastUsed > this.settings.idleTimeoutMs) {
                    void this.evictImap(name);
                }
            }
        }, intervalMs);
        this.idleTimer.unref();
    }
    dispose() {
        this.disposed = true;
        for (const controller of this.sentCopyControllers)
            controller.abort(new Error('邮箱连接池已卸载，已取消保存已发送副本'));
        this.sentCopyControllers.clear();
        if (this.idleTimer !== undefined)
            clearInterval(this.idleTimer);
        this.idleTimer = undefined;
        for (const name of [...this.imaps.keys()])
            void this.evictImap(name);
        for (const [transporter, socket] of this.smtps) {
            socket?.destroy();
            transporter.close();
        }
        this.smtps.clear();
    }
    /**
     * Create an unpooled sender with its own socket. The socket callback exposes
     * only the public SMTP transport hook to the cancellation owner.
     */
    transporter(name, cfg, accessToken, signal, onSocket, selectedRoute) {
        const transporter = nodemailer.createTransport({
            host: cfg.smtp.host,
            port: cfg.smtp.port,
            secure: cfg.smtp.secure,
            servername: cfg.smtp.host,
            tls: mailTlsOptions(),
            auth: smtpAuthOf(cfg, accessToken),
            connectionTimeout: 30000,
            greetingTimeout: 10000,
            socketTimeout: 60000,
            getSocket: (options, callback) => {
                const targetHost = options.host ?? cfg.smtp.host;
                const targetPort = Number(options.port ?? cfg.smtp.port);
                const target = { protocol: 'smtp', host: targetHost, port: targetPort, secure: cfg.smtp.secure };
                const controller = new AbortController();
                const connectionSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
                let socket;
                let settled = false;
                const finish = (error, socketOptions) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    socket?.removeListener('error', onError);
                    signal?.removeEventListener('abort', onAbort);
                    if (error !== null) {
                        controller.abort(error);
                        socket?.destroy();
                    }
                    callback(error, socketOptions);
                };
                const onError = (error) => finish(error);
                const onAbort = () => {
                    controller.abort();
                    finish(signal?.reason instanceof Error ? signal.reason : new Error('SMTP connection aborted'));
                };
                const timer = setTimeout(() => {
                    const error = new Error('SMTP connection timeout');
                    controller.abort(error);
                    finish(error);
                }, 30000);
                signal?.addEventListener('abort', onAbort, { once: true });
                const opening = selectedRoute.route === undefined
                    ? openMailSocketWithRoute(networkContext(name, cfg), target, connectionSignal, mailTlsOptions())
                    : openMailSocketOnRoute(networkContext(name, accountOnRoute(cfg, selectedRoute)), target, selectedRoute.route, connectionSignal, mailTlsOptions());
                opening.then(opened => {
                    if (settled || connectionSignal.aborted) {
                        opened.socket.destroy();
                        return;
                    }
                    selectedRoute.route = opened.route;
                    selectedRoute.proxyUrl = opened.proxyUrl;
                    socket = opened.socket;
                    socket.once('error', onError);
                    onSocket(socket);
                    finish(null, { connection: socket, secured: cfg.smtp.secure });
                }, onError);
                if (signal?.aborted === true)
                    onAbort();
            },
        });
        this.smtps.set(transporter, undefined);
        return transporter;
    }
    /**
     * Give each send its own SMTP connection so cancellation can close that
     * operation without closing another send for the same account.
     *
     * An OAuth2 transporter carries a token that was minted when it was built,
     * so a rejection is retried once against a freshly built one (and a fresh
     * form of whatever stored token state exists). Password accounts keep the
     * single attempt they always had.
     */
    async sendMail(name, cfg, message, signal, recheck) {
        signal?.throwIfAborted();
        if (cfg.transport === 'pop3' && !cfg.smtp.host)
            throw new MailError('此 POP3 账号尚未配置 SMTP 发信服务器；请在账号设置中补全 SMTP 后再发送，草稿仍保留');
        // This is shared by chat sends, prepared drafts, replies and forwards. Enforce
        // before token refresh or opening any SMTP connection, even with approval off.
        await assertRecipientsAllowed(message.to ?? '', message.cc ?? '', this.settings.recipientPolicies?.get(name));
        signal?.throwIfAborted();
        if (cfg.transport === 'ews') {
            if (!recheck)
                throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
            return this.sendThroughEws(name, cfg, message, recheck, signal);
        }
        // Compose once before delivery. SMTP and IMAP receive the same immutable
        // MIME (including Message-ID, thread headers, CID images and attachments).
        let sentSource;
        if (cfg.saveSent) {
            const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
            try {
                const compiled = await composer.sendMail({ ...message, messageId: '<' + randomUUID() + '@' + (cfg.user.split('@').at(-1) || 'localhost') + '>' });
                signal?.throwIfAborted();
                if (!Buffer.isBuffer(compiled.message))
                    throw new MailError('无法生成已发送副本，邮件尚未提交');
                sentSource = { raw: compiled.message, messageId: compiled.messageId };
                message = { envelope: compiled.envelope, raw: sentSource.raw, disableFileAccess: true, disableUrlAccess: true };
            }
            finally {
                composer.close();
            }
        }
        const selectedRoute = {};
        const attempt = async (forceToken) => {
            let token;
            if (cfg.authKind === 'oauth2') {
                const refreshing = getFreshAccessToken(name, accountOnRoute(cfg, selectedRoute), { force: forceToken });
                if (signal === undefined)
                    token = await refreshing;
                else {
                    let onAbort;
                    const aborted = new Promise((_resolve, reject) => {
                        onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
                        signal.addEventListener('abort', onAbort, { once: true });
                        if (signal.aborted)
                            onAbort();
                    });
                    try {
                        token = await Promise.race([refreshing, aborted]);
                    }
                    finally {
                        if (onAbort !== undefined)
                            signal.removeEventListener('abort', onAbort);
                    }
                }
            }
            signal?.throwIfAborted();
            let smtpSocket;
            const transporter = this.transporter(name, cfg, token, signal, socket => {
                smtpSocket = socket;
                this.smtps.set(transporter, socket);
            }, selectedRoute);
            let onAbort;
            const aborted = signal === undefined ? undefined : new Promise((_resolve, reject) => {
                onAbort = () => {
                    smtpSocket?.destroy();
                    transporter.close();
                    reject(new MailError('SMTP发送已取消；服务器是否已接收邮件无法确认，请先检查邮箱再决定是否重发'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
            });
            try {
                const sending = transporter.sendMail(message);
                const info = aborted === undefined ? await sending : await Promise.race([sending, aborted]);
                return info;
            }
            finally {
                if (onAbort !== undefined)
                    signal?.removeEventListener('abort', onAbort);
                smtpSocket?.destroy();
                transporter.close();
                this.smtps.delete(transporter);
            }
        };
        let info;
        try {
            info = await attempt(false);
        }
        catch (error) {
            if (signal?.aborted === true)
                throw error;
            if (cfg.authKind !== 'oauth2') {
                if (error.responseCode === 535)
                    this.observeSend?.(name, 'unavailable', 'SMTP_AUTH_REJECTED');
                throw error;
            }
            // A connection that already authenticated can fail for reasons no
            // token can fix (a rejected recipient, a full mailbox). Only a credential
            // rejection is worth a second, freshly-tokened attempt — and a token
            // store that refused outright is reported as itself.
            if (!looksLikeAuthFailure(error))
                throw this.oauth2ErrorOf(error);
            // A fresh transporter is created for the retry so it cannot reuse the
            // credential that was just refused.
            try {
                info = await attempt(true);
            }
            catch (retryError) {
                if (signal !== undefined && Boolean(signal.aborted))
                    throw retryError;
                if (retryError.responseCode === 535)
                    this.observeSend?.(name, 'unavailable', 'SMTP_AUTH_REJECTED');
                throw this.oauth2ErrorOf(retryError);
            }
        }
        this.observeSend?.(name, 'ready');
        // Nothing below this point may turn an accepted SMTP submission into a
        // failed send, or enter the OAuth SMTP retry path again.
        if (sentSource) {
            info = { ...info, messageId: sentSource.messageId };
            info.sentCopy = await this.saveSentCopy(name, cfg, sentSource.raw, sentSource.messageId, signal);
        }
        return info;
    }
    /**
     * Exchange accounts send the same MIME the SMTP path would, submitted
     * through EWS with SendAndSaveCopy, so the server files the Sent copy.
     */
    async sendThroughEws(name, cfg, message, recheck, signal) {
        if (this.ewsSender === undefined)
            throw new MailError('Exchange 发信通道未就绪，请重试 / Exchange sending is not ready; retry');
        const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
        let compiled;
        try {
            compiled = await composer.sendMail({ ...message, messageId: '<' + randomUUID() + '@' + (cfg.user.split('@').at(-1) || 'localhost') + '>' });
        }
        finally {
            composer.close();
        }
        signal?.throwIfAborted();
        if (!Buffer.isBuffer(compiled.message))
            throw new MailError('无法生成邮件内容，邮件尚未提交 / Could not compose the message; nothing was sent');
        let sent;
        try {
            sent = await this.ewsSender(name, compiled.message, recheck, signal);
        }
        catch (error) {
            const kind = error?.name;
            if (signal?.aborted || kind === 'AbortError' || kind === 'TimeoutError') {
                throw new MailError('Exchange 发送已中断；服务器是否已接收无法确认，请先查看「已发送邮件」再决定是否重发 / Exchange sending was interrupted; check Sent Items before resending');
            }
            throw error;
        }
        return { messageId: compiled.messageId, accepted: [...(compiled.envelope?.to ?? [])].map(String), rejected: [], response: sent.response };
    }
    async saveSentCopy(name, cfg, raw, messageId, signal) {
        const controller = new AbortController();
        this.sentCopyControllers.add(controller);
        // SMTP may settle after disposal. Keep its accepted receipt, but never
        // open an optional connection owned by the replaced or unloaded pool.
        if (this.disposed)
            controller.abort(new Error('邮箱连接池已卸载，已取消保存已发送副本'));
        const onCallerAbort = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', onCallerAbort, { once: true });
        if (signal?.aborted)
            onCallerAbort();
        const timer = setTimeout(() => controller.abort(new Error('保存已发送副本超时')), 15000);
        timer.unref?.();
        const copySignal = controller.signal;
        let client;
        let folder;
        const onAbort = () => { try {
            client?.close();
        }
        catch { /* already closed */ } };
        copySignal.addEventListener('abort', onAbort, { once: true });
        let rejectAborted;
        const aborted = new Promise((_resolve, reject) => {
            rejectAborted = () => reject(copySignal.reason ?? new Error('保存已发送副本已取消'));
            copySignal.addEventListener('abort', rejectAborted, { once: true });
            if (copySignal.aborted)
                rejectAborted();
        });
        const work = async () => {
            copySignal.throwIfAborted();
            if (cfg.transport)
                throw new MailError('此账号不支持 IMAP 已发送副本');
            const token = cfg.authKind === 'oauth2' ? await getFreshAccessToken(name, cfg) : undefined;
            copySignal.throwIfAborted();
            // A separate connection lets cancellation close only this optional copy,
            // leaving a reader or another account operation untouched.
            const route = await this.selectImapRoute(name, cfg, copySignal);
            client = this.createImap(imapAuthOf(cfg, token), cfg, route);
            await client.connect();
            copySignal.throwIfAborted();
            const listed = (await client.list()).filter(row => !row.flags?.has('\\Noselect'));
            copySignal.throwIfAborted();
            const matches = cfg.sentFolder ? listed.filter(row => row.path === cfg.sentFolder) : listed.filter(row => row.specialUse === '\\Sent');
            if (matches.length !== 1)
                throw new MailError(cfg.sentFolder ? '指定的已发送文件夹不存在或不可选择' : '无法唯一识别已发送文件夹，请设置 sentFolder 为已有文件夹路径');
            folder = matches[0].path;
            await client.mailboxOpen(folder, { readOnly: true });
            copySignal.throwIfAborted();
            const existing = await client.search({ header: { 'message-id': messageId } }, { uid: true });
            copySignal.throwIfAborted();
            if (existing && existing.length > 0)
                return { status: 'exists', folder };
            const saved = await client.append(folder, raw, ['\\Seen'], new Date());
            copySignal.throwIfAborted();
            if (!saved)
                throw new MailError('IMAP 未确认已发送副本保存成功');
            this.folderCache.delete(name);
            return { status: 'saved', folder };
        };
        try {
            return await Promise.race([work(), aborted]);
        }
        catch (error) {
            return { status: 'failed', ...(folder ? { folder } : {}), error: '邮件已通过 SMTP 提交；已发送副本未确认保存，请先核对邮箱，不要重发邮件。' + redactCredentials(messageOf(error, 'IMAP 保存失败')).slice(0, 400) };
        }
        finally {
            this.sentCopyControllers.delete(controller);
            clearTimeout(timer);
            signal?.removeEventListener('abort', onCallerAbort);
            copySignal.removeEventListener('abort', onAbort);
            if (rejectAborted)
                copySignal.removeEventListener('abort', rejectAborted);
            try {
                client?.close();
            }
            catch { /* closing this optional connection cannot fail delivery */ }
        }
    }
    /**
     * Download one MIME part through imapflow's decode pipeline: transfer
     * encoding and charset are handled there, maxBytes caps what is fetched.
     */
    async downloadPartText(client, uid, part, maxBytes, signal) {
        const dl = await client.download(uid, part.key, { uid: true, maxBytes });
        signal?.throwIfAborted();
        if (dl.content === undefined)
            throw new MailError('邮件正文分段已不存在；将尝试重新读取邮件');
        const buf = await collectStream(dl.content, maxBytes, signal);
        signal?.throwIfAborted();
        return buf.toString('utf8');
    }
    /**
     * The message body without its attachments. undefined when the structure has
     * no usable text part or the server refuses the part fetch, so the caller can
     * fall back to the full-source path for that one message.
     */
    async bodyTextFromParts(client, uid, structure, maxBytes, signal, onHtml) {
        const { plain, html } = selectBodyParts(structure);
        if (plain !== undefined) {
            const text = await this.downloadPartText(client, uid, plain, maxBytes, signal);
            if (text.trim() !== '' || html === undefined)
                return text;
        }
        if (html !== undefined) {
            const raw = await this.downloadPartText(client, uid, html, maxBytes, signal);
            onHtml?.(raw);
            return stripHtml(raw);
        }
        return undefined;
    }
    async list(accountName, folder, limit, offset, unreadOnly, since, until, signal) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, async (client) => {
            const mailbox = client.mailbox;
            const total = mailbox === false ? 0 : mailbox.exists;
            const uidValidity = this.uidValidityOf(client);
            if (!unreadOnly && since === undefined && until === undefined) {
                // Sequence numbers are contiguous even when UIDs have gaps. Use the
                // selected mailbox's size to request only this page in one command.
                const end = total - offset;
                const start = Math.max(1, end - limit + 1);
                const messages = end >= start ? await this.fetchListed(client, start + ':' + end, signal) : [];
                return { account: name, count: total, folder: folderName, uidValidity, messages };
            }
            const query = {};
            if (unreadOnly)
                query.seen = false;
            if (since !== undefined)
                query.since = since;
            if (until !== undefined)
                query.before = until;
            const found = await client.search(query, { uid: true });
            signal?.throwIfAborted();
            const uids = Array.isArray(found) ? [...found].sort((a, b) => b - a) : [];
            const messages = await this.fetchListed(client, uids.slice(offset, offset + limit), signal);
            return { account: name, count: uids.length, folder: folderName, uidValidity, messages };
        }, true, signal);
    }
    /**
     * The uid index behind email_watch: SEARCH UNSEEN only, no envelopes and no
     * bodies. The caller decides which uids it actually needs to report.
     */
    async unseenUids(accountName, folder, signal) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, async (client) => {
            const mailbox = client.mailbox;
            const uidValidity = mailbox === false ? 0 : Number(mailbox.uidValidity ?? 0);
            const found = await client.search({ seen: false }, { uid: true });
            signal?.throwIfAborted();
            const uids = (Array.isArray(found) ? found : []).slice().sort((a, b) => b - a);
            return { account: name, folder: folderName, uidValidity, count: uids.length, uids };
        }, true, signal);
    }
    /** Fetch the envelopes for one uid batch: the rows email_watch will report. */
    async fetchByUids(accountName, folder, uids, signal, expectedValidity) {
        if (uids.length === 0)
            return [];
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, (client) => {
            if (expectedValidity && expectedValidity !== this.uidValidityOf(client))
                throw new MailError('UIDVALIDITY 已改变，请重新检查新邮件');
            return this.fetchListed(client, uids, signal);
        }, true, signal);
    }
    async search(accountName, query, folder, limit, offset, since, until, signal, options = {}) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, async (client) => {
            // No nested OR and no TEXT search: several servers (QQ among them)
            // silently answer those with empty results, and some answer with a
            // non-empty list that has nothing to do with the query at all (QQ again:
            // an impossible keyword still「matches」every uid in the folder). The
            // server's hit list is therefore a hint, not an answer: confirm it
            // against the envelopes before reporting anything, otherwise scan
            // locally.
            const dateRange = {};
            if (since !== undefined)
                dateRange.since = since;
            if (until !== undefined)
                dateRange.before = until;
            // Older windows explicitly request a local scan.
            const found = options.headerScanOffset ? [] : await Promise.allSettled([
                client.search({ subject: query, ...dateRange }, { uid: true }),
                client.search({ from: query, ...dateRange }, { uid: true }),
                client.search({ to: query, ...dateRange }, { uid: true }),
                client.search({ cc: query, ...dateRange }, { uid: true }),
            ]);
            signal?.throwIfAborted();
            const serverSearchFailed = found.some(result => result.status === 'rejected');
            const uids = [...new Set(found.flatMap(result => result.status === 'fulfilled' && Array.isArray(result.value) ? result.value : []))].sort((a, b) => b - a);
            if (uids.length > 0 && !serverSearchFailed) {
                const end = offset + limit;
                const { confirmed, exhausted } = await this.searchHits(client, uids, query, end + 1, signal, since, until);
                if (confirmed.length > 0) {
                    return {
                        account: name, query, count: uids.length, countExact: false, folder: folderName, offset,
                        messages: confirmed.slice(offset, end), searchSource: 'server', serverMatchCount: uids.length,
                        ...(confirmed.length > end ? { hasMore: true } : exhausted ? { hasMore: false } : {}),
                    };
                }
            }
            // Header search is cheap and independent of the much smaller body scan.
            // Never turn a silent empty SEARCH into a claim about the whole mailbox.
            const headers = await this.searchHeaders(client, query, options, since, until, signal);
            const coverage = { headerScan: headers.scan, ...(found.length ? { serverMatchCount: uids.length, serverSearchFailed } : {}) };
            if (headers.uids.length > 0) {
                const messages = await this.fetchListed(client, headers.uids.slice(offset, offset + limit), signal);
                return { account: name, query, count: headers.uids.length, folder: folderName, offset, messages, hasMore: offset + limit < headers.uids.length,
                    countKind: 'scanned', scannedLimit: headers.scan.scanned, searchSource: 'local-headers', ...coverage };
            }
            if (this.settings.bodySearchFallback && !options.headerScanOffset) {
                const { messages, scanned, hasMore } = await this.searchBodies(client, query, limit, offset, since, until, signal);
                // 本地扫描不知道全文件夹有多少匹配，count 只是本页条数：用 countKind
                // 让渲染说「本页 N 条（仅扫描最近 bodySearchLimit 封）」，不能说「共 N 条」。
                return {
                    account: name, query, count: messages.length, folder: folderName, offset, messages, hasMore,
                    countKind: 'scanned', scannedLimit: this.settings.bodySearchLimit,
                    searchSource: 'local-body', bodyScan: { scanned, scanLimit: this.settings.bodySearchLimit }, ...coverage,
                };
            }
            return { account: name, query, count: 0, folder: folderName, offset, messages: [], hasMore: false, countKind: 'scanned', scannedLimit: headers.scan.scanned, searchSource: 'local-headers', ...coverage };
        }, true, signal);
    }
    async searchHeaders(client, query, options, since, until, signal) {
        const integer = (value, fallback, max) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.trunc(value))) : fallback;
        const scanLimit = Math.max(1, integer(options.headerScanLimit, 5000, 20000));
        const scanOffset = integer(options.headerScanOffset, 0, 1_000_000_000);
        const mailboxTotal = client.mailbox === false ? 0 : client.mailbox.exists;
        const end = Math.max(0, mailboxTotal - scanOffset), start = Math.max(1, end - scanLimit + 1);
        const matches = new Set();
        let scanned = 0;
        for (let last = end; last >= start; last -= 500) {
            signal?.throwIfAborted();
            const first = Math.max(start, last - 499);
            const rows = await client.fetchAll(first + ':' + last, { uid: true, envelope: true, internalDate: true });
            signal?.throwIfAborted();
            scanned += rows.length;
            for (const message of rows) {
                const date = message.internalDate ?? message.envelope?.date;
                if (since !== undefined && (date === undefined || date < since))
                    continue;
                if (until !== undefined && (date === undefined || date >= until))
                    continue;
                const addresses = [message.envelope?.from, message.envelope?.to, message.envelope?.cc].map(flattenAddressText).join(' ');
                if (messageMatchesQuery(message.envelope?.subject ?? '', addresses, '', query))
                    matches.add(message.uid);
            }
        }
        const currentTotal = client.mailbox === false ? 0 : client.mailbox.exists;
        return { uids: [...matches].sort((a, b) => b - a), scan: {
                mailboxTotal, scanned, matched: matches.size, scanOffset, scanLimit,
                complete: scanOffset === 0 && start === 1 && scanned === mailboxTotal && currentTotal === mailboxTotal,
                ...(start > 1 && end > 0 ? { nextScanOffset: scanOffset + (end - start + 1) } : {}),
            } };
    }
    /** Confirm the page and one lookahead match. Buffer only one candidate batch at a time. */
    async searchHits(client, uids, query, need, signal, since, until) {
        const confirmed = [];
        const firstBatchSize = this.settings.bodySearchLimit;
        // Keep the initial trust check independent of the requested page. Once a
        // candidate matches, allow for stale or unrelated hits in later batches.
        const batchLimit = 500;
        const maxCandidates = Math.min(uids.length, Math.max(firstBatchSize, need) + batchLimit);
        let checked = 0;
        while (checked < maxCandidates && confirmed.length < need) {
            signal?.throwIfAborted();
            const batchSize = checked === 0 ? firstBatchSize : batchLimit;
            const batch = uids.slice(checked, Math.min(maxCandidates, checked + batchSize));
            const requested = new Set(batch);
            const fetched = await client.fetchAll(batch, { uid: true, envelope: true, flags: true, size: true, bodyStructure: true, internalDate: true }, { uid: true });
            signal?.throwIfAborted();
            checked += batch.length;
            for (const message of fetched.sort((a, b) => b.uid - a.uid)) {
                if (!requested.delete(message.uid))
                    continue;
                const date = message.internalDate ?? message.envelope?.date;
                if (since !== undefined && (date === undefined || date < since))
                    continue;
                if (until !== undefined && (date === undefined || date >= until))
                    continue;
                const envelope = message.envelope;
                const addressText = [envelope?.from, envelope?.to, envelope?.cc].map(flattenAddressText).join(' ');
                if (!messageMatchesQuery(envelope?.subject ?? '', addressText, '', query))
                    continue;
                confirmed.push(listedFrom(message, message.size, structureHasAttachment(message.bodyStructure)));
                if (confirmed.length === need)
                    break;
            }
            // A whole batch with no confirmed hits is a poor basis for trusting SEARCH.
            // Let the lighter sequence-based header scan cover the mailbox window.
            if (confirmed.length === 0)
                break;
        }
        return { confirmed, exhausted: checked === uids.length };
    }
    /** Client-side scan of the tail of the mailbox, newest first. */
    async searchBodies(client, query, limit, offset, since, until, signal) {
        signal?.throwIfAborted();
        const mailbox = client.mailbox;
        const total = mailbox === false ? 0 : mailbox.exists;
        if (total === 0)
            return { messages: [], scanned: 0, hasMore: false };
        const start = Math.max(1, total - this.settings.bodySearchLimit + 1);
        // 只取信封与 MIME 结构；正文在下面按 text/* 分段下载，附件不进正文匹配。
        const fetched = await client.fetchAll(start + ':*', { uid: true, envelope: true, flags: true, size: true, bodyStructure: true, internalDate: true });
        const out = [];
        let scanned = 0;
        for (const message of fetched.sort((a, b) => b.uid - a.uid)) {
            signal?.throwIfAborted();
            if (out.length > offset + limit)
                break;
            const receivedAt = message.internalDate ?? message.envelope?.date;
            if (since !== undefined && (receivedAt === undefined || receivedAt < since))
                continue;
            if (until !== undefined && (receivedAt === undefined || receivedAt >= until))
                continue;
            const subject = message.envelope?.subject ?? '';
            const recipientSearchText = [message.envelope?.from, message.envelope?.to, message.envelope?.cc]
                .map(flattenAddressText).join(' ');
            let body = '';
            if (message.source !== undefined) {
                // 服务器多送了整封 source（测试/旧行为）：直接解析，不必再多一次往返。
                try {
                    const parsed = await parseRawMessage(message.source, 4096);
                    signal?.throwIfAborted();
                    scanned++;
                    body = parsed.text;
                }
                catch (error) {
                    signal?.throwIfAborted();
                    // 单封邮件解析失败不应中断整批回退扫描，继续用 subject/from/to/cc 匹配。
                }
            }
            else if (message.bodyStructure !== undefined) {
                try {
                    const text = await this.bodyTextFromParts(client, message.uid, message.bodyStructure, 4096 * 4, signal);
                    if (text !== undefined) {
                        scanned++;
                        body = text;
                    }
                }
                catch (error) {
                    signal?.throwIfAborted();
                    // 单封邮件分段下载失败不应中断整批回退扫描，继续用 subject/from/to/cc 匹配。
                }
            }
            if (messageMatchesQuery(subject, recipientSearchText, body, query)) {
                out.push(listedFrom(message, message.size, structureHasAttachment(message.bodyStructure)));
            }
        }
        return { messages: out.slice(offset, offset + limit), scanned, hasMore: out.length > offset + limit };
    }
    async fetchListed(client, range, signal) {
        signal?.throwIfAborted();
        if (range.length === 0)
            return [];
        const fetched = await client.fetchAll(range, { uid: true, envelope: true, flags: true, size: true, bodyStructure: true }, typeof range === 'string' ? undefined : { uid: true });
        signal?.throwIfAborted();
        return fetched
            .map(message => listedFrom(message, message.size, structureHasAttachment(message.bodyStructure)))
            .sort((a, b) => Number(b.uid) - Number(a.uid));
    }
    async read(accountName, uid, folder, signal, options = {}) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        const result = await this.withImap(name, folderName, async (client) => {
            // 先只要信封与 MIME 结构，正文按 text/* 分段下载：带 20 MiB 附件的邮件
            // 只为看正文时不再整封拉下来，附件元数据直接复用 bodyStructure。
            // flags 顺带取回：判断「打开即已读」是否需要一次 STORE，不用第二条命令。
            const message = await client.fetchOne(uid, { uid: true, envelope: true, bodyStructure: true, flags: true }, { uid: true });
            if (message === false || message === undefined) {
                throw new MailError('找不到 uid=' + uid + ' 的邮件（可能已被删除，或不在文件夹 "' + folderName + '"；可用 email_list 重新获取 uid）');
            }
            signal?.throwIfAborted();
            const seen = seenFlag(message.flags);
            if (message.source === undefined && message.envelope !== undefined && message.bodyStructure !== undefined) {
                try {
                    let rawHtml;
                    const text = await this.bodyTextFromParts(client, uid, message.bodyStructure, this.settings.maxBodyChars * 4 + 4096, signal, raw => { rawHtml = raw; });
                    if (text !== undefined) {
                        const limited = truncateText(text, this.settings.maxBodyChars);
                        const parts = collectAttachmentParts(message.bodyStructure);
                        const attachments = parts.map(part => ({
                            filename: part.filename,
                            contentType: part.contentType,
                            size: part.size,
                            part: part.part,
                            ...(part.contentId ? { contentId: part.contentId } : {}),
                        }));
                        this.rememberRead(name, folderName, this.uidValidityOf(client), uid, { attachments, parts });
                        let rich;
                        const html = selectBodyParts(message.bodyStructure).html;
                        if (html !== undefined) {
                            try {
                                rich = richEmailBody(rawHtml ?? await this.downloadPartText(client, uid, html, 256 * 1024, signal), attachments);
                            }
                            catch {
                                signal?.throwIfAborted();
                                rich = { nodes: [], images: [], limited: true };
                            }
                        }
                        const envelopeDate = message.envelope.date;
                        return {
                            account: name,
                            uid,
                            folder: folderName,
                            uidValidity: this.uidValidityOf(client),
                            date: envelopeDate instanceof Date ? envelopeDate.toISOString() : '',
                            from: flattenAddresses(message.envelope.from),
                            to: flattenAddresses(message.envelope.to),
                            cc: flattenAddresses(message.envelope.cc),
                            subject: message.envelope.subject ?? '',
                            text: limited.text,
                            ...(rich ? { rich } : {}),
                            attachments,
                            truncated: limited.truncated,
                            ...(seen === undefined ? {} : { seen }),
                        };
                    }
                }
                catch (error) {
                    signal?.throwIfAborted();
                    // 分段读取失败（服务器拒绝该分段或结构异常）：这一封退回整封解析。
                }
            }
            const full = message.source !== undefined
                ? message
                : await client.fetchOne(uid, { uid: true, source: true, bodyStructure: true }, { uid: true });
            if (full === false || full === undefined || full.source === undefined) {
                throw new MailError('找不到 uid=' + uid + ' 的邮件（可能已被删除，或不在文件夹 "' + folderName + '"；可用 email_list 重新获取 uid）');
            }
            const body = await parseRawMessage(full.source, this.settings.maxBodyChars);
            signal?.throwIfAborted();
            this.rememberRead(name, folderName, this.uidValidityOf(client), uid, { attachments: body.attachments, parts: collectAttachmentParts(full.bodyStructure) });
            return { account: name, uid, folder: folderName, uidValidity: this.uidValidityOf(client), ...body, ...(seen === undefined ? {} : { seen }) };
        }, true, signal);
        return this.afterOpen(name, folderName, uid, result, options.markRead === true, signal);
    }
    /**
     * 打开邮件即标记已读（普通邮件客户端的行为），可用 markReadOnOpen=false 关闭。
     *
     * 读正文本身仍然走只读打开的邮箱与 BODY.PEEK[]，所以这是唯一一次 STORE；它是
     * 尽力而为的：共享/只读邮箱拒绝写入、或邮件在两次命令之间被删除，都不能让已经
     * 读到的正文变成一次失败。
     */
    async afterOpen(name, folder, uid, result, markRead, signal) {
        if (!markRead || result.seen === true)
            return result;
        try {
            const marked = await this.withImap(name, folder, async (client) => {
                // SELECT can reveal a replaced mailbox after the read-only open. A UID
                // only identifies the original message while UIDVALIDITY still matches.
                if (!result.uidValidity || this.uidValidityOf(client) !== result.uidValidity)
                    return false;
                signal?.throwIfAborted();
                const stored = await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
                // Invalidate before releasing the account queue to a pending folders call.
                if (stored === true)
                    this.folderCache.delete(name);
                return stored;
            }, false, signal);
            signal?.throwIfAborted();
            // ImapFlow returns false (rather than throwing) for a refused STORE.
            if (marked !== true)
                return result;
            result.seen = true;
            result.markedRead = true;
        }
        catch (error) {
            signal?.throwIfAborted();
        }
        return result;
    }
    async previewTrash(accountName, folder, uids, target, signal) {
        const name = this.resolveName(accountName), source = folder || this.account(name).inboxFolder;
        return this.withImap(name, source, client => previewImapTrash(client, name, source, uids, target, signal), true, signal);
    }
    async moveMessages(accountName, folder, uids, target, uidValidity, signal) {
        const name = this.resolveName(accountName);
        return this.withImap(name, folder, async (client) => {
            const result = await moveImapMessages(client, folder, uids, target, uidValidity, signal);
            // Both source and target unread counts may have changed.
            this.folderCache.delete(name);
            return result;
        }, false, signal);
    }
    async mark(accountName, folder, uid, action, toFolder, signal) {
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, async (client) => {
            const before = await client.fetchOne(uid, { uid: true, flags: true }, { uid: true });
            signal?.throwIfAborted();
            if (before === false || before === undefined) {
                throw new MailError('找不到 uid=' + uid + ' 的邮件（可能已被删除，或不在文件夹 "' + folderName + '"；可用 email_list 重新获取 uid）');
            }
            let seen = before.flags?.has('\\Seen') === true;
            let flagged = before.flags?.has('\\Flagged') === true;
            if (action === 'read' && !seen) {
                await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
                signal?.throwIfAborted();
                seen = true;
            }
            else if (action === 'unread' && seen) {
                await client.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
                signal?.throwIfAborted();
                seen = false;
            }
            else if (action === 'star' && !flagged) {
                await client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true });
                signal?.throwIfAborted();
                flagged = true;
            }
            else if (action === 'unstar' && flagged) {
                await client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true });
                signal?.throwIfAborted();
                flagged = false;
            }
            else if (action === 'move') {
                const target = (toFolder ?? '').trim();
                if (target === '')
                    throw new MailError('move 操作需要 toFolder 参数（用 email_folders 查看可用文件夹）');
                if (target === folderName)
                    throw new MailError('邮件已在文件夹 "' + folderName + '" 中，无需移动');
                // ImapFlow falls back to COPY + STORE + EXPUNGE without MOVE. Only
                // UIDPLUS can scope that expunge to this UID; plain EXPUNGE also deletes
                // unrelated mail that another client marked \\Deleted.
                if (!client.capabilities?.has('MOVE') && !client.capabilities?.has('UIDPLUS')) {
                    throw new MailError('服务器同时缺少 MOVE 和 UIDPLUS，无法安全移动邮件；操作已取消，源邮件未改动。请用邮箱原生客户端处理或升级服务器。');
                }
                const folders = await client.list();
                signal?.throwIfAborted();
                if (!folders.some(row => row.path === target)) {
                    throw new MailError('找不到目标文件夹 "' + target + '"，可用：' + folders.map(row => row.path).join('、'));
                }
                const moved = await client.messageMove(uid, target, { uid: true });
                signal?.throwIfAborted();
                if (moved === false)
                    throw new MailError('移动 uid=' + uid + ' 到 "' + target + '" 失败（服务器拒绝了 MOVE/COPY）');
                const result = { account: name, uid, folder: folderName, action, seen, flagged, movedTo: target };
                const destUid = moved?.uidMap?.get(uid) ?? moved?.destinationUid;
                if (typeof destUid === 'number')
                    result.movedUid = destUid;
                this.folderCache.delete(name);
                return result;
            }
            this.folderCache.delete(name);
            return { account: name, uid, folder: folderName, action, seen, flagged };
        }, false, signal);
    }
    async previewFolderMutation(accountName, path, action, signal) {
        const name = this.resolveName(accountName);
        return this.withImap(name, folderPath(path), client => previewFolderMutation(client, name, path, action, signal), true, signal);
    }
    async purgeFolder(accountName, path, expected, signal) {
        const name = this.resolveName(accountName);
        if (!expected || expected.account !== name || expected.path !== path)
            throw new Error('请先预览并确认文件夹 / Preview and confirm the folder first');
        return this.withImap(name, folderPath(path), async (client) => {
            const result = await purgeConfirmedFolder(client, expected, signal);
            this.folderCache.delete(name);
            return result;
        }, false, signal);
    }
    async createFolder(accountName, path, signal) {
        const name = this.resolveName(accountName);
        folderPath(path);
        return this.withImap(name, null, async (client) => {
            if ((await client.list()).some(row => row.path === path))
                throw new Error('文件夹已存在 / Folder already exists');
            signal?.throwIfAborted();
            if (!await client.mailboxCreate(path))
                throw new Error('服务器未确认新建文件夹 / Server did not confirm folder creation');
            this.folderCache.delete(name);
        }, true, signal);
    }
    async deleteFolder(accountName, path, expected, signal) {
        const name = this.resolveName(accountName);
        folderPath(path);
        if (!expected || expected.action !== 'delete' || expected.account !== name || expected.path !== path || expected.count !== 0)
            throw new Error('请先预览并确认空文件夹 / Preview and confirm the empty folder first');
        return this.withImap(name, null, async (client) => {
            assertCustomFolder(path, await client.list(), true);
            // SELECT another mailbox rather than CLOSE: CLOSE implicitly expunges messages.
            if (client.mailbox && client.mailbox.path === path)
                await client.mailboxOpen('INBOX', { readOnly: true });
            const state = await client.status(path, { messages: true, uidValidity: true });
            if (!state || state.messages !== 0 || Number(state.uidValidity) !== expected.uidValidity)
                throw new Error('文件夹已改变，请重新预览 / Folder changed; preview again');
            signal?.throwIfAborted();
            if (!await client.mailboxDelete(path))
                throw new Error('删除结果未确认，请刷新核对 / Folder deletion unconfirmed; refresh before retrying');
            this.folderCache.delete(name);
        }, true, signal);
    }
    async renameFolder(accountName, path, newPath, signal) {
        const name = this.resolveName(accountName);
        folderPath(path);
        folderPath(newPath);
        return this.withImap(name, null, async (client) => {
            const rows = await client.list();
            assertCustomFolder(path, rows, true);
            if (rows.some(row => row.path === newPath) || /^INBOX$/i.test(newPath))
                throw new Error('目标文件夹已存在或受保护 / Destination exists or is protected');
            signal?.throwIfAborted();
            if (!await client.mailboxRename(path, newPath))
                throw new Error('重命名结果未确认，请刷新核对 / Folder rename unconfirmed; refresh before retrying');
            this.folderCache.delete(name);
        }, true, signal);
    }
    async folders(accountName, subscribedOnly, signal, options = {}) {
        const name = this.resolveName(accountName);
        return this.withImap(name, null, async (client) => {
            const cached = this.folderCache.get(name);
            let rows;
            if (!options.refresh && cached !== undefined && Date.now() - cached.at < FOLDER_CACHE_TTL_MS) {
                rows = cached.folders;
            }
            else {
                // Unread counts ride along on the same LIST when the server offers
                // LIST-STATUS; otherwise ImapFlow issues one bounded STATUS per folder.
                // Counts are decoration: a rejected STATUS must not hide the folders.
                let list;
                try {
                    list = await client.list({ statusQuery: { unseen: true } });
                }
                catch {
                    signal?.throwIfAborted();
                    list = await client.list();
                }
                signal?.throwIfAborted();
                rows = list.map(row => {
                    const unseen = row.status !== undefined && Number.isSafeInteger(row.status.unseen) && Number(row.status.unseen) >= 0
                        ? Number(row.status.unseen)
                        : undefined;
                    return {
                        name: row.name ?? row.path,
                        path: row.path,
                        specialUse: row.specialUse ?? '',
                        subscribed: row.subscribed !== false,
                        delimiter: typeof row.delimiter === 'string' && row.delimiter !== '' ? row.delimiter : '/',
                        parentPath: typeof row.parentPath === 'string' ? row.parentPath : '',
                        ...(unseen === undefined ? {} : { unseen }),
                    };
                });
                this.folderCache.set(name, { at: Date.now(), folders: rows });
            }
            return { account: name, folders: rows.filter(row => !subscribedOnly || row.subscribed !== false) };
        }, true, signal);
    }
    attachmentLimit(byteLimit) {
        const cap = Math.min(this.settings.maxAttachmentBytes, byteLimit ?? this.settings.maxAttachmentBytes);
        if (!Number.isSafeInteger(cap) || cap < 1)
            throw new MailError('无效下载上限');
        return cap;
    }
    async downloadPart(client, uid, attachment, cap, signal) {
        signal?.throwIfAborted();
        if (attachment.size > cap) {
            throw new MailError('附件 "' + attachment.filename + '" 大小 ' + attachment.size + ' 字节，超过上限 maxAttachmentBytes=' + cap);
        }
        const download = await client.download(uid, attachment.part, { uid: true, maxBytes: cap });
        signal?.throwIfAborted();
        if (download.content === undefined)
            throw new MailError('附件分段已不存在，请重新读取邮件后再下载');
        const bytes = await collectStream(download.content, cap, signal);
        return { bytes, filename: download.meta?.filename ?? attachment.filename };
    }
    /** Read the MIME section selected by the server-issued CID ticket. */
    async readInlineAttachment(account, folder, uid, attachment, expectedValidity, byteLimit, signal) {
        const cap = this.attachmentLimit(byteLimit);
        const cid = mailContentId(attachment.contentId);
        if (!cid)
            throw new MailError('无法定位内嵌图片，请重新打开邮件');
        return this.withImap(account, folder, async (client) => {
            if (expectedValidity && expectedValidity !== this.uidValidityOf(client))
                throw new MailError('UIDVALIDITY 已改变，请重新打开邮件');
            let part = attachment;
            // BODYSTRUCTURE supplies a stable section in the usual read path. Whole
            // MIME fallbacks have parser indexes instead, so resolve by Content-ID.
            const hasSection = /^[1-9]\d*(?:\.[1-9]\d*)*$/.test(attachment.part);
            if (!expectedValidity || !hasSection) {
                const parts = expectedValidity
                    ? (await this.attachmentIndexOf(client, account, folder, uid, signal)).parts
                    : collectAttachmentParts((await client.fetchOne(uid, { uid: true, bodyStructure: true }, { uid: true }) || undefined)?.bodyStructure);
                const matches = parts.filter(part => mailContentId(part.contentId) === cid && (!hasSection || part.part === attachment.part));
                if (matches.length !== 1)
                    throw new MailError('无法定位内嵌图片，请重新打开邮件');
                part = matches[0];
            }
            return (await this.downloadPart(client, uid, part, cap, signal)).bytes;
        }, true, signal);
    }
    async downloadAttachment(accountName, folder, uid, index, workspaceHint, signal, byteLimit, expectedValidity) {
        const cap = this.attachmentLimit(byteLimit);
        const name = this.resolveName(accountName);
        const cfg = this.account(name);
        const folderName = folder || cfg.inboxFolder;
        return this.withImap(name, folderName, async (client) => {
            if (expectedValidity && this.uidValidityOf(client) !== expectedValidity)
                throw new MailError('UIDVALIDITY 已改变，请重新打开邮件');
            // The mailparser list is authoritative for the index email_read showed and
            // the bodyStructure walk supplies the IMAP part to download. email_read
            // already produced both in the usual read-then-download flow, so reuse that
            // instead of pulling the whole message — attachments included — again.
            const { attachments, parts } = await this.attachmentIndexOf(client, name, folderName, uid, signal);
            if (attachments.length === 0)
                throw new MailError('该邮件没有附件');
            if (attachments[index] === undefined) {
                throw new MailError('附件序号 ' + index + ' 越界：共 ' + attachments.length + ' 个附件（序号从 0 开始，与 email_read 返回的 attachments 顺序一致）');
            }
            const att = selectAttachmentPart(attachments, parts, index);
            if (att === undefined) {
                throw new MailError('附件 #' + index + '（' + attachments[index].filename + '）无法在邮件结构中定位（可能是内嵌图片，暂不支持下载）');
            }
            const { bytes: buf, filename } = await this.downloadPart(client, uid, att, cap, signal);
            const safeName = sanitizeFilename(filename);
            // Default the destination to the session workspace so the model can
            // read the file back; an explicit downloadDir always wins.
            const dir = this.settings.downloadDirExplicit
                ? this.settings.downloadDir
                : (typeof workspaceHint === 'string' && workspaceHint !== ''
                    ? join(workspaceHint, '.dsh-email-downloads')
                    : this.settings.downloadDir);
            const dest = await writeDownloadedAttachment(dir, safeName, buf, signal);
            return { account: name, uid, filename: safeName, contentType: att.contentType, size: buf.length, path: dest };
        }, true, signal);
    }
    async send(accountName, to, subject, text, cc, attachmentPaths, signal, html) {
        throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
    }
    /** Send the attachment bytes the human reviewed, without re-reading mutable paths. */
    /** Consume the exact coordinator permit at the transport boundary; compose only immutable bytes. */
    async dispatchOutgoing(name, dispatch, permit, signal, transportOriginal, freshReceipt) {
        let recheck;
        const mail = await takeOutgoingSendPermit(permit, dispatch, signal, guard => { recheck = guard; }), cfg = this.account(name);
        if (mail.account !== name)
            throw Object.assign(new Error('Outgoing route changed'), { code: 'AUTHORIZATION_REQUIRED' });
        if (cfg.transport === 'ews' && mail.envelope.some(row => row.field === 'bcc')) {
            throw Object.assign(new Error('Exchange EWS does not support Bcc'), { code: 'BCC_UNSUPPORTED' });
        }
        const headers = {}, reply = mail.reply;
        if (cfg.transport === 'graph') {
            if (!cfg.graphWrite || cfg.mailMode === 'receive-only')
                return { state: 'blocked', precommit: true, reason: 'ACCOUNT_CANNOT_SEND' };
            if (reply)
                return { state: 'blocked', precommit: true, reason: 'GRAPH_THREAD_UNSUPPORTED' };
            if (mail.attachments.reduce((total, file) => total + file.content.length, 0) > draftAttachmentLimit(this.settings.maxAttachmentBytes, cfg.transport))
                return { state: 'blocked', precommit: true, reason: 'GRAPH_MESSAGE_TOO_LARGE' };
        }
        if (reply) {
            let ids;
            if (cfg.transport === 'pop3' || cfg.transport === 'ews') {
                if (!transportOriginal)
                    throw new MailError('Original message transport is unavailable');
                ids = await transportOriginal(reply);
            }
            else
                ids = await this.withImap(name, reply.folder || cfg.inboxFolder, async (client) => {
                    if (reply.uidValidity !== undefined && reply.uidValidity !== this.uidValidityOf(client))
                        throw new MailError('Reply UIDVALIDITY changed');
                    const original = await client.fetchOne(Number(reply.uid), { uid: true, headers: ['message-id', 'references'] }, { uid: true });
                    if (!original || !original.headers)
                        throw new MailError('Original thread no longer exists');
                    return extractMessageIds(original.headers);
                }, true, signal);
            if (!ids.messageId)
                throw new MailError('Original Message-ID is missing');
            if (reply.mode !== 'forward')
                headers.inReplyTo = '<' + ids.messageId + '>';
            headers.references = [...(ids.references || '').split(' ').filter(Boolean), ids.messageId].map(id => '<' + id + '>');
        }
        const attachments = mail.attachments.map(file => ({ filename: file.filename, content: file.content }));
        const inlinable = attachments.map(file => rasterMime(file.content) !== undefined ? file.filename : ''), body = prepareMailBody(mail.text, mail.html, { cids: inlinable });
        for (const [index, file] of attachments.entries())
            if (inlinable[index] && body.html?.includes('src="cid:img' + (index + 1) + '"')) {
                file.cid = 'img' + (index + 1);
                file.contentDisposition = 'inline';
            }
        const to = mail.envelope.filter(row => row.field === 'to').map(row => formatRecipient(row)).join(', '), cc = mail.envelope.filter(row => row.field === 'cc').map(row => formatRecipient(row)).join(', ');
        if (cfg.transport === 'graph' || cfg.sendTransport === 'graph') {
            // Exchange Online and Outlook send-only grants have independent identities and scopes.
            const deps = cfg.transport === 'graph' ? { ...graphHttp, token: () => graphLogin.token(name, graphAuth(cfg)) } : undefined;
            const completion = await sendGraphMessage(name, cfg, { ...mail, text: body.text, ...(body.html ? { html: body.html } : {}) }, headers, signal, deps, recheck);
            if (completion.state === 'submitted')
                freshReceipt?.({ account: name, requestId: mail.requestId, messageId: '', response: 'Microsoft Graph: 202 Accepted (submission only)', accepted: [...completion.accepted], rejected: [], submission: completion.receipt.submission });
            return completion;
        }
        try {
            const info = await this.sendMail(name, cfg, { from: senderOf(cfg), to, cc, subject: mail.subject, ...body, ...headers,
                envelope: { from: cfg.user, to: mail.envelope.map(row => row.address) }, attachments, disableFileAccess: true, disableUrlAccess: true }, signal, recheck);
            freshReceipt?.({ account: name, requestId: mail.requestId, messageId: String(info.messageId ?? ''), response: String(info.response ?? ''),
                accepted: Array.isArray(info.accepted) ? info.accepted.map(String) : [], rejected: Array.isArray(info.rejected) ? info.rejected.map(String) : [], ...(info.sentCopy ? { sentCopy: { ...info.sentCopy } } : {}) });
            return { state: 'submitted', accepted: Array.isArray(info.accepted) ? info.accepted.map(String) : [], rejected: Array.isArray(info.rejected) ? info.rejected.map(String) : [],
                receipt: { messageId: String(info.messageId ?? ''), ...(info.sentCopy ? { sentCopy: { status: info.sentCopy.status } } : {}) } };
        }
        catch (error) {
            const value = error;
            if (value.responseCode && value.responseCode >= 400 && /^(AUTH|MAIL|RCPT|CONN)/i.test(value.command || ''))
                return { state: 'failed', precommit: true, reason: value.responseCode === 535 ? 'SMTP_AUTH_REJECTED' : 'SMTP_PRECOMMIT_FAILED' };
            throw error;
        }
    }
    async sendPrepared(accountName, to, subject, text, cc, attachments, signal, reply, pop3Thread, html) {
        throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
    }
    async reply(accountName, folder, uid, mode, text, forwardTo, cc, signal, options = {}) {
        throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' });
    }
}
/** Keep a reviewed display name on the wire without letting it change the SMTP envelope address. */
function formatRecipient(row) {
    return row.name ? '"' + row.name.replace(/["\\]/g, '\\$&') + '" <' + row.address + '>' : row.address;
}
/** Stat every attachment path up front; total size must stay under the cap. */
export async function validateAttachmentPaths(paths, maxBytes, signal) {
    const out = [];
    let total = 0;
    for (const rawPath of paths) {
        signal?.throwIfAborted();
        if (typeof rawPath !== 'string' || rawPath.trim() === '') {
            throw new MailError('附件路径无效：' + String(rawPath));
        }
        const path = rawPath.trim();
        let info;
        try {
            info = await stat(path);
        }
        catch {
            throw new MailError('附件路径不存在或不可读：' + path);
        }
        signal?.throwIfAborted();
        if (!info.isFile())
            throw new MailError('附件路径不是文件：' + path);
        total += info.size;
        if (total > maxBytes) {
            throw new MailError('附件总大小超过上限 maxAttachmentBytes=' + maxBytes + ' 字节');
        }
        out.push({ path });
    }
    return out;
}
/** Hand SMTP stable bytes so MIME processing never needs file or URL access. */
async function readSmtpAttachments(paths, maxBytes, signal) {
    const files = await validateAttachmentPaths(paths, maxBytes, signal);
    const attachments = [];
    let remaining = maxBytes;
    for (const { path } of files) {
        signal?.throwIfAborted();
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
            throw new MailError('附件路径不存在或不可读：' + path);
        });
        try {
            const info = await file.stat();
            if (!info.isFile())
                throw new MailError('附件路径不是文件：' + path);
            if (info.size > remaining)
                throw new MailError('附件总大小超过上限 maxAttachmentBytes=' + maxBytes + ' 字节');
            signal?.throwIfAborted();
            const content = await collectStream(file.createReadStream({ autoClose: false }), remaining, signal);
            remaining -= content.length;
            attachments.push({ filename: basename(path), content });
        }
        finally {
            await file.close();
        }
    }
    return attachments;
}
/** Drain a download stream into a Buffer with a hard byte cap. */
async function collectStream(stream, maxBytes, signal) {
    const chunks = [];
    let total = 0;
    const onAbort = () => {
        stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('邮件附件下载已取消'));
    };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        for await (const chunk of stream) {
            signal?.throwIfAborted();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes)
                throw new MailError('附件超过上限 maxAttachmentBytes=' + maxBytes + ' 字节，下载中止');
            chunks.push(buf);
        }
        signal?.throwIfAborted();
        return Buffer.concat(chunks);
    }
    finally {
        signal?.removeEventListener('abort', onAbort);
    }
}
const downloadIO = { open, stat, realpath, mkdir, unlink };
function sameDownloadObject(a, b) {
    return a.dev && b.dev && a.ino && b.ino ? a.dev === b.dev && a.ino === b.ino
        : a.isDirectory() === b.isDirectory() && a.birthtimeMs === b.birthtimeMs;
}
function equalDownloadPath(a, b) { return process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b); }
/** Node detects directory/file replacement around the exclusive write; it is not kernel isolation. */
export async function writeDownloadedAttachment(directory, filename, bytes, signal, io = downloadIO) {
    signal?.throwIfAborted();
    const rootPath = resolve(directory);
    await io.mkdir(rootPath, { recursive: true });
    const root = await io.realpath(rootPath), rootIdentity = await io.stat(root), parent = dirname(root), parentIdentity = await io.stat(parent);
    if (!equalDownloadPath(root, rootPath) || !rootIdentity.isDirectory() || !parentIdentity.isDirectory())
        throw Object.assign(new Error('Download directory changed'), { code: 'DOWNLOAD_PARENT_CHANGED' });
    const path = join(root, randomUUID() + '-' + sanitizeFilename(filename));
    const within = (candidate) => { const rel = relative(root, candidate); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };
    const parentCurrent = async () => equalDownloadPath(await io.realpath(rootPath), root) && equalDownloadPath(await io.realpath(root), root)
        && sameDownloadObject(rootIdentity, await io.stat(root)) && sameDownloadObject(parentIdentity, await io.stat(parent));
    let file, owned;
    try {
        if (!within(path) || !await parentCurrent())
            throw Object.assign(new Error('Download directory changed'), { code: 'DOWNLOAD_PARENT_CHANGED' });
        signal?.throwIfAborted();
        file = await io.open(path, 'wx', 0o600);
        owned = await file.stat();
        if (!owned.isFile() || !await parentCurrent())
            throw Object.assign(new Error('Download directory changed'), { code: 'DOWNLOAD_PARENT_CHANGED' });
        if (!equalDownloadPath(await io.realpath(path), path) || !sameDownloadObject(owned, await io.stat(path)))
            throw Object.assign(new Error('Download file changed'), { code: 'DOWNLOAD_FILE_CHANGED' });
        signal?.throwIfAborted();
        await file.writeFile(bytes, { signal });
        signal?.throwIfAborted();
        const written = await file.stat();
        if (!await parentCurrent())
            throw Object.assign(new Error('Download directory changed'), { code: 'DOWNLOAD_PARENT_CHANGED' });
        if (!equalDownloadPath(await io.realpath(path), path) || !sameDownloadObject(written, await io.stat(path)) || written.size !== bytes.length)
            throw Object.assign(new Error('Download file changed'), { code: 'DOWNLOAD_FILE_CHANGED' });
        await file.close();
        file = undefined;
        return path;
    }
    catch (error) {
        await file?.close().catch(() => { });
        file = undefined;
        // Never unlink through a replaced parent or remove another process's replacement.
        if (owned)
            try {
                if (await parentCurrent() && within(path) && equalDownloadPath(await io.realpath(path), path) && sameDownloadObject(owned, await io.stat(path)))
                    await io.unlink(path);
            }
            catch { }
        throw error;
    }
    finally {
        await file?.close().catch(() => { });
    }
}
