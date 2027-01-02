import { writeDownloadedAttachment } from './mail-client.js';
import { join } from 'node:path';
import { createOAuthFetcher, oauthNetworkContext } from './network.js';
import { graphHttp } from './microsoft-graph.js';
import { ExchangeOnlineGraph } from './exchange-online-graph.js';
import { graphAuth, graphLogin } from './exchange-online-login.js';
import { sanitizeFilename, truncateText } from './parse.js';
const folderNames = { INBOX: 'inbox', Sent: 'sentitems', Trash: 'deleteditems', Drafts: 'drafts', Junk: 'junkemail' };
const optional = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const str = (v) => typeof v === 'string' ? v : '';
const listOf = (v) => Array.isArray(v) ? v.map(optional) : [];
const address = (v) => {
    const data = optional(optional(v).emailAddress);
    return str(data.address) ? [{ address: str(data.address), ...(str(data.name) ? { name: str(data.name) } : {}) }] : [];
};
const row = (doc) => ({
    uid: str(doc.id), date: str(doc.receivedDateTime), from: address(doc.from), subject: str(doc.subject),
    seen: doc.isRead === true, flagged: optional(doc.flag).flagStatus === 'flagged', size: 0, hasAttachments: doc.hasAttachments === true,
});
const id = (v) => {
    if (typeof v !== 'string' || !v)
        throw new Error('Use the message ID returned by Microsoft Graph.');
    return v;
};
export class GraphMailService {
    settings;
    constructor(settings) {
        this.settings = settings;
    }
    config(account) {
        const cfg = this.settings.accounts.get(account);
        if (cfg?.transport !== 'graph')
            throw new Error('Not a Microsoft Graph account.');
        return cfg;
    }
    client(account) {
        const cfg = this.config(account);
        const fetcher = createOAuthFetcher(graphHttp);
        const context = oauthNetworkContext(account, cfg);
        return new ExchangeOnlineGraph(() => graphLogin.token(account, graphAuth(cfg)), cfg.graphWrite === true, cfg.proxy, (url, init, proxy) => fetcher(context, url, init, proxy));
    }
    async list(account, folder, limit, offset, unread, since, until, signal) {
        const doc = await this.client(account).list(Object.hasOwn(folderNames, folder) ? folderNames[folder] : folder, limit, offset, unread, signal, since, until);
        const messages = listOf(doc.value).filter(d => str(d.id)).map(row);
        return { account, folder, count: offset + messages.length, countExact: false, hasMore: typeof doc['@odata.nextLink'] === 'string', uidValidity: 0, messages };
    }
    async folders(account, signal) {
        const doc = await this.client(account).folders(signal);
        return { account, folders: [{ name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', subscribed: true, delimiter: '/', parentPath: '' },
                ...listOf(doc.value).filter(d => str(d.id)).map(d => ({ name: str(d.displayName), path: str(d.id), specialUse: '', subscribed: true, delimiter: '/', parentPath: '', ...(typeof d.unreadItemCount === 'number' ? { unseen: d.unreadItemCount } : {}) }))] };
    }
    async read(account, folder, uid, signal) {
        const client = this.client(account), key = id(uid);
        const doc = await client.read(key, signal);
        const info = row(doc), body = optional(doc.body);
        const text = typeof body.contentType === 'string' && body.contentType.toLowerCase() === 'text' ? str(body.content) : str(doc.bodyPreview);
        const cap = this.settings.maxBodyChars;
        const attachments = info.hasAttachments ? listOf((await client.attachments(key, signal)).value).filter(a => str(a.id)).map(a => ({
            filename: str(a.name) || 'attachment', contentType: str(a.contentType) || 'application/octet-stream', size: Number(a.size) || 0, part: str(a.id),
        })) : [];
        return { account, folder, uid: key, date: info.date, from: info.from, subject: info.subject, to: listOf(doc.toRecipients).flatMap(address), cc: listOf(doc.ccRecipients).flatMap(address),
            ...truncateText(text, cap), attachments, seen: info.seen, markedRead: false };
    }
    async search(account, folder, query, limit, offset, since, until, signal) {
        const recent = await this.list(account, folder, 100, 0, false, since, until, signal);
        const needle = query.trim().toLowerCase();
        const matches = recent.messages.filter(m => [m.subject, ...m.from.flatMap(a => [a.address, a.name])].some(s => s?.toLowerCase().includes(needle)));
        return { account, folder, query, offset, count: matches.length, countExact: false, countKind: 'scanned', scannedLimit: recent.messages.length,
            hasMore: offset + limit < matches.length, searchSource: 'local-headers', messages: matches.slice(offset, offset + limit) };
    }
    async mark(account, folder, uid, action, target, signal) {
        if (!this.config(account).graphWrite)
            throw new Error('Microsoft Graph is in read-only mode.');
        const c = this.client(account), key = id(uid);
        if (action === 'move') {
            if (!target)
                throw new Error('Select the destination folder.');
            const next = row(await c.move(key, Object.hasOwn(folderNames, target) ? folderNames[target] : target, signal));
            return { account, folder, uid: next.uid || key, action, seen: next.seen, flagged: next.flagged, movedTo: target };
        }
        await c.mark(key, action, signal);
        const next = row(await c.read(key, signal));
        return { account, folder, uid: key, action, seen: next.seen, flagged: next.flagged };
    }
    async download(account, uid, index, workspace, signal, limit) {
        const c = this.client(account), key = id(uid);
        const metadata = listOf((await c.attachments(key, signal)).value).filter(a => str(a.id))[index - 1];
        if (!metadata)
            throw new Error('Microsoft Graph attachment index is unavailable.');
        const filename = sanitizeFilename(str(metadata.name) || 'attachment');
        const bytes = await c.download(key, str(metadata.id), Math.min(limit ?? Infinity, this.settings.maxAttachmentBytes), signal);
        const dir = this.settings.downloadDirExplicit || !workspace ? this.settings.downloadDir : join(workspace, '.dsh-email-downloads');
        const path = await writeDownloadedAttachment(dir, filename, bytes, signal);
        return { account, uid: key, filename, contentType: str(metadata.contentType) || 'application/octet-stream', size: bytes.length, path };
    }
}
