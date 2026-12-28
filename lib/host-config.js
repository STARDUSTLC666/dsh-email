/** Harness 0.1.7 keeps editable fields in the profile and supplies live references. */
import z from '@deepseek-ai/schemastery';
import { MAX_DRAFTS } from './config.js';
/** Optional collections must not materialize schema's built-in empty default. */
const optional = (schema) => { delete schema.meta.default; return schema; };
const endpoint = () => z.object({
    host: z.string(), port: z.number().min(1).max(65535), secure: z.boolean(),
    connectionTimeoutMs: z.number(), socketTimeoutMs: z.number(),
});
export const Config = z.object({
    provider: z.string().volatile(), user: z.string().volatile(),
    password: z.string().role('secret').volatile(),
    proxy: z.string().role('secret').volatile(),
    network: optional(z.object({ mode: z.union(['direct', 'proxy', 'auto']), proxyUrl: z.string().role('secret') })).volatile(),
    agentSendPolicy: optional(z.object({ mode: z.union(['approval', 'exact-address', 'self-only']).required(), addresses: optional(z.array(z.string())) })).volatile(),
    mailMode: z.union(['send-receive', 'receive-only']).volatile(),
    allowedDirectories: optional(z.array(z.string())).volatile(),
    apiKey: z.string().role('secret').volatile(),
    senderName: z.string().volatile(), authUser: z.string().volatile(),
    authPassword: z.string().role('secret').volatile(),
    clientId: z.string().volatile(), authKind: z.union(['password', 'oauth2']).volatile(),
    clientSecret: z.string().role('secret').volatile(), oauthProvider: z.union(['google', 'microsoft']).volatile(),
    oauthFlow: z.union(['device', 'browser', 'thunderbird']).volatile(),
    sendTransport: z.union(['smtp', 'graph']).volatile(),
    graphLoginUser: z.string().volatile(),
    graphWrite: z.boolean().volatile(),
    receiveProtocol: z.union(['imap', 'pop3']).volatile(), pop3: endpoint().volatile(),
    imap: endpoint().volatile(), smtp: endpoint().volatile(),
    inboxFolder: z.string().volatile(), sendApproval: z.boolean().volatile(),
    saveSent: z.boolean().volatile(), sentFolder: z.string().volatile(),
    allowTrustedReply: z.boolean().volatile(),
    replyLocale: z.string().volatile(), uiLocale: z.union(['auto', 'zh', 'en']).volatile(), replyTimeZone: z.string().volatile(),
    newMailPopup: z.boolean().volatile(),
    markReadOnOpen: z.boolean().volatile(),
    maxBodyChars: z.number().volatile(), downloadDir: z.string().volatile(),
    accounts: z.dict(z.any()).role('secret').volatile(), defaultAccount: z.string().volatile(),
    accountsYaml: z.string().role('secret').volatile(), serverPresets: z.string().volatile(),
    trustedRecipientsYaml: z.string().volatile(),
    maxDrafts: z.number().min(1).max(MAX_DRAFTS).step(1).volatile(),
    maxAttachmentBytes: z.number().volatile(), bodySearchFallback: z.boolean().volatile(),
    bodySearchLimit: z.number().volatile(), idleTimeoutMs: z.number().volatile(),
    consumers: z.array(z.object({ id: z.string(), account: z.string(), folder: z.string().default('INBOX'), senders: z.array(z.string()).default([]), subject: z.string().default(''), enabled: z.boolean().default(true) })).volatile(),
    consumerPollSeconds: z.number().volatile(),
    legacySettingsImported: z.boolean().volatile(),
});
/** A live view also accepts ordinary values from older hosts and direct callers. */
export function liveConfig(config) {
    return new Proxy(config, {
        get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
        },
    });
}
