import fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { graphLogin } from './exchange-online-login.js';
import { registerUpdates } from '@stardustlc/dsh-updates';
import { installSendApproval } from './approval.js';
import { createEmailRuntime } from './runtime.js';
import { buildEmailTools } from './tools.js';
import { EmailSettingsBackend, installEmailSettingsWeb } from './web.js';
import { liveConfig, Config as ConfigSchema } from './host-config.js';
import { installLegacySettingsImport } from './legacy-settings.js';
import { EmailSettingsSchema, SETTINGS_NAMESPACE } from './settings.js';
import { EmailDraftBackend, installEmailDrafts } from './draft-web.js';
import { EmailMailboxBackend, installEmailMailbox } from './mailbox-web.js';
import { ContactsStore } from './contacts.js';
import { EmailService } from './mail-service.js';
import { installReplyPolish } from './reply-polish.js';
import { installScheduleApproval } from './schedule-tool.js';
import { disposeOAuthFlows } from './oauth2.js';
import { MailTaskBackend, installMailTasks } from './mail-tasks.js';
import { MailConsumerBackend, installMailConsumers, normalizeMailConsumers } from './mail-consumers.js';
export const Config = ConfigSchema;
export const name = 'tool-email';
export const inject = ['settings', 'tools'];
/** Compose settings/pool lifecycle, tools, browser routes and the outgoing-mail gate. */
export function apply(ctx, config = {}) {
    registerUpdates(ctx, { name: "dsh-email" });
    installEmailApplication(ctx, config);
}
/** Shared application assembly; transports can be supplied by embedders and protocol fixtures. */
export function installEmailApplication(ctx, config = {}, dependencies = {}) {
    config = liveConfig(config);
    normalizeMailConsumers(config.consumers);
    installEmailSkills(ctx);
    installLegacySettingsImport(ctx, config, SETTINGS_NAMESPACE, 'tool-email', Object.keys(EmailSettingsSchema.dict));
    if (typeof ctx.settings.configure === 'function' && typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (settingsCtx) => {
            settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber));
        });
    }
    const runtime = createEmailRuntime(ctx, config, settings => new EmailService(settings, { ...dependencies, replyLocale: dependencies.replyLocale ?? (() => {
            try {
                const locale = ctx.settings.describe?.().find((row) => row.ns === 'locale');
                return locale?.user?.preference || locale?.base?.preference;
            }
            catch {
                return undefined;
            }
        }) }));
    const backend = new EmailSettingsBackend(ctx, runtime.settingsScope, config, dependencies.fetch);
    backend.runtime = runtime;
    backend.watchImpl = runtime.watch;
    installEmailSettingsWeb(ctx, backend);
    const drafts = new EmailDraftBackend(runtime, backend, { store: runtime.store, polish: installReplyPolish(ctx) });
    ctx.inject?.(['appReady'], (host) => {
        if (typeof host.appReady?.onReady !== 'function')
            return;
        if (typeof host.effect === 'function')
            host.effect(() => {
                const off = host.appReady.onReady(() => drafts.startScheduler());
                return typeof off === 'function' ? off : () => { };
            });
        else
            host.appReady.onReady(() => drafts.startScheduler());
    });
    const toolDisposers = [];
    let cleaned = false;
    const cleanupSession = () => {
        if (cleaned)
            return;
        cleaned = true;
        drafts.stopScheduler();
        disposeOAuthFlows();
        graphLogin.dispose();
        for (const dispose of toolDisposers)
            dispose();
    };
    ctx.effect?.(() => cleanupSession);
    ctx.on?.('dispose', cleanupSession);
    installEmailDrafts(ctx, drafts);
    // One owned address book shared by the reader and the composer. Its actions sit
    // on the mailbox route because that is the browser channel already authenticated
    // for mail operations; the store itself is plain local data.
    installEmailMailbox(ctx, new EmailMailboxBackend(runtime, drafts, undefined, new ContactsStore()));
    installMailTasks(ctx, new MailTaskBackend(runtime));
    installMailConsumers(ctx, new MailConsumerBackend(runtime, config));
    for (const definition of buildEmailTools(runtime, drafts)) {
        const off = ctx.tools.register(definition);
        if (typeof off === 'function')
            toolDisposers.push(off);
    }
    // Keep accepted folder approvals; outgoing tools use the authenticated broker.
    installSendApproval({ ...ctx, get: ctx.get?.bind(ctx), on: (event, listener, options) => ctx.on(event, (exec, next) => exec?.name === 'email_send' || exec?.name === 'email_reply' ? next() : listener(exec, next), options) }, runtime);
    ctx.on?.('tools/pre-execute', (exec, next) => exec?.name === 'email_send' || exec?.name === 'email_reply'
        ? runtime.broker.run(exec, next) : next(), { prepend: true });
    installScheduleApproval(ctx, drafts);
}
const emailSkillFiles = ['send-email', 'check-email'].map(name => {
    const path = fileURLToPath(new URL('../skills/' + name + '/SKILL.md', import.meta.url));
    return { name, path, locator: dirname(path) };
});
/** Optional skill scopes own their cache and registration, independently of email tools. */
function installEmailSkills(ctx) {
    let disposed = false;
    let available = false;
    let warned = false;
    let currentScope;
    let currentCleanup;
    const unavailable = () => {
        if (warned || disposed)
            return;
        warned = true;
        ctx.logger?.warn?.('[dsh-email] skills unavailable; email tools remain available.');
    };
    const dispose = () => {
        if (disposed)
            return;
        disposed = true;
        currentCleanup?.();
        currentCleanup = undefined;
        currentScope = undefined;
        available = false;
    };
    ctx.effect?.(() => dispose);
    ctx.on?.('dispose', dispose);
    try {
        ctx.inject?.(['skills'], (scope) => {
            if (disposed)
                return;
            if (currentScope === scope && currentCleanup)
                return currentCleanup;
            currentCleanup?.();
            if (typeof scope?.skills?.registerProvider !== 'function') {
                unavailable();
                return;
            }
            let active = true;
            let unregister;
            const cache = new Map();
            const stopped = (options) => !active || options?.signal?.aborted === true;
            const cleanup = () => {
                if (!active)
                    return;
                active = false;
                cache.clear();
                const off = unregister;
                unregister = undefined;
                if (currentCleanup === cleanup) {
                    currentCleanup = undefined;
                    currentScope = undefined;
                    available = false;
                    unavailable();
                }
                try {
                    off?.();
                }
                catch {
                    unavailable();
                }
            };
            currentScope = scope;
            currentCleanup = cleanup;
            available = true;
            scope.effect?.(() => cleanup);
            scope.on?.('dispose', cleanup);
            const load = async (file, options) => {
                if (stopped(options))
                    return;
                const retained = cache.get(file.name);
                if (retained)
                    return retained;
                try {
                    const content = await fs.readFile(file.path, { encoding: 'utf8', signal: options?.signal });
                    if (stopped(options))
                        return;
                    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
                    if (!frontmatter)
                        return;
                    const metadata = parseYaml(frontmatter[1]);
                    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
                        return;
                    const fields = metadata;
                    if (fields.name !== file.name || typeof fields.description !== 'string' || !fields.description.trim())
                        return;
                    const definition = {
                        ...file, description: fields.description.trim(),
                        ...(typeof fields.whenToUse === 'string' && fields.whenToUse.trim() ? { whenToUse: fields.whenToUse.trim() } : {}),
                        invocation: { modelInvocable: true, userInvocable: true },
                        source: 'custom', provider: 'dsh-email', rank: 550, metadata: fields, content,
                        resourceBase: { kind: 'directory', path: file.locator },
                    };
                    cache.set(file.name, definition);
                    return definition;
                }
                catch {
                    return;
                }
            };
            const copy = (definition) => ({
                ...definition, invocation: { ...definition.invocation }, metadata: { ...definition.metadata },
                resourceBase: { ...definition.resourceBase },
            });
            try {
                const registration = scope.skills.registerProvider(() => ({
                    name: 'dsh-email',
                    async list(options) {
                        const candidates = [];
                        for (const file of emailSkillFiles) {
                            const definition = await load(file, options);
                            if (stopped(options))
                                return [];
                            if (definition) {
                                const { content, resourceBase, ...candidate } = copy(definition);
                                candidates.push(candidate);
                            }
                        }
                        return candidates;
                    },
                    async get(candidate, options) {
                        if (stopped(options) || !candidate || candidate.provider !== 'dsh-email' || candidate.source !== 'custom')
                            return;
                        const file = emailSkillFiles.find(file => file.name === candidate.name && file.path === candidate.path && file.locator === candidate.locator);
                        if (!file)
                            return;
                        const definition = await load(file, options);
                        if (definition && !stopped(options))
                            return copy(definition);
                    },
                }));
                const retain = (off) => {
                    if (typeof off !== 'function')
                        return;
                    if (active)
                        unregister = off;
                    else {
                        try {
                            off();
                        }
                        catch {
                            unavailable();
                        }
                    }
                };
                if (registration && typeof registration.then === 'function') {
                    Promise.resolve(registration).then(retain, () => { cleanup(); unavailable(); });
                }
                else
                    retain(registration);
            }
            catch {
                cleanup();
                unavailable();
            }
            return cleanup;
        });
    }
    catch {
        currentCleanup?.();
        unavailable();
    }
    if (!available)
        unavailable();
}
export { clampInt, defaultDownloadDir, EMAIL_PASSWORD_ENV, isOAuth2Account, OUTLOOK_OAUTH2_CLIENT_ID, OUTLOOK_PROVIDER, parseAccountsYaml, parseServerPresets, presetNamesIn, providerNames, PROVIDER_NAMES, resolveEmailConfig, resolveEmailSettings, serializeAccountsYaml } from './config.js';
export { ACCESS_TOKEN_MARGIN_MS, classifyOAuthFailure, clearTokenFor, clientIdOf, DEVICE_CODE_URL, getFreshAccessToken, mapAadstsMessage, NO_CLIENT_ID_MESSAGE, NOT_LOGGED_IN_MESSAGE, oauth2StateOf, oauth2TokenFile, OAUTH2_SCOPES, OAuth2Error, pollDeviceFlow, readTokenStore, startDeviceFlow, TOKEN_URL, writeTokenStore, } from './oauth2.js';
export { buildReplyMessage, EmailPool, extractMessageIds, imapAuthOf, looksLikeAuthFailure, MailError, messageMatchesQuery, messageOf, OAUTH2_RELOGIN_MESSAGE, redactCredentials, selectAttachmentPart, smtpAuthOf, validateAttachmentPaths } from './mail-client.js';
export { flattenAddresses, parseRawMessage, sanitizeFilename, stripHtml, truncateText } from './parse.js';
export { EmailSettingsSchema, SETTINGS_NAMESPACE, toEmailConfig, toSettingsBase, validateSettingsValue } from './settings.js';
export { parseEmailDay } from './tool-contract.js';
export { EmailSettingsBackend, installEmailSettingsWeb, SETTINGS_ROUTE } from './web.js';
export { EmailDraftBackend, installEmailDrafts, EMAIL_DRAFT_ROUTE } from './draft-web.js';
export { DraftStore, DraftError } from './draft-store.js';
export { ContactsStore, ContactsError, MAX_AUTO_CONTACTS, MAX_CONTACTS, contactMatchKeys, normalizeAddress, normalizeContactName } from './contacts.js';
export { AgentMailClient } from './agentmail.js';
export { Pop3Client } from './pop3.js';
export { EmailService } from './mail-service.js';
export { EmailMailboxBackend, installEmailMailbox, MAILBOX_ROUTE } from './mailbox-web.js';
export { prepareMailBody, sanitizeOutgoingHtml } from './outgoing-body.js';
export { replyLanguage, replyDate } from './reply-locale.js';
export { MailConsumerBackend, normalizeMailConsumers } from './mail-consumers.js';
export { autodiscoverEmailServer, extractDiscoveryDomain, matchBuiltInDomain, matchMxRecords, matchOfflineProvider, parseAutoconfigXml, parsePublicDnsMxAnswer, parsePublicDnsSrvAnswer } from './autodiscover.js';
