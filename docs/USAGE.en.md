New workflows: [HTML, Gmail, scheduling and optional mail tasks](OUTGOING-AUTOMATION.en.md).

# dsh-email usage guide

For 0.22.0, see [formatted mail, threaded replies and Trash](MAILBOX.en.md) for the workflow, privacy controls, protocol support and recovery limits.

[Overview](../README.en.md) · [Changelog](../CHANGELOG.md) · [Validation](VALIDATION.md)

## Current improvements

**Mailbox** opens in the tactile **Letter Desk (`Desk`)** by default (compact account/folder-tree ribbon with unread counts, search, Unread/Attachments filters, remaining count, and 1-click **Desk / 3-Pane** toggle; 3-deep stacked airmail Letter Cards supporting drag-left skip, drag-right unfold, 3D **Envelope header** flip, and **Unfold full letter** reading), with 1-click toggle back to classic 3-Pane, plus 13 bright styles, 8 dual-layer fonts (default: style-matched font), interactive Whale-Girl **Courier**, and `? Tour` in the topbar. Both IMAP/SMTP, POP3 and AgentMail US/EU accounts are supported. See [AgentMail setup and limits](AGENTMAIL.en.md) for opaque message IDs, API relevance search, attachment caps and simulated acceptance. The header fallback and numeric UID descriptions below apply to IMAP.

Relative attachment paths in `email_send` and `email_draft` resolve against the current session workspace, avoiding a same-name file in the DSH startup directory after switching workspaces. Absolute paths remain exact; calls without session context retain startup-directory fallback.

Set blocked addresses and domains per account in the Recipient Rules tab; the text configuration fields are `denyAddresses` / `denyDomains`. Rules cover To and Cc and remain active with send approval off. Domains match exactly, excluding subdomains unless listed. Remove blocked recipients and preview again before sending. Trust skips `email_send` plugin confirmation only when every To/Cc address matches and skipping has been explicitly enabled; host permissions still apply.

## Tools

See the [draft workbench](DRAFTS.en.md) for editable drafts and per-account trusted recipients. The new workbench was validated with official Harness 0.2.0-rc.2.

| Tool | Purpose |
|---|---|
| `email_list` | List the newest mail in a folder (unread filter, pagination, summaries only, no body) |
| `email_read` | Read one message's full text by uid (HTML auto-converted to plain text, oversized bodies truncated); the open marks it read per `markReadOnOpen` |
| `email_search` | Search subject/sender/recipient/CC by keyword, verify server candidates and fall back to a batched header scan (default 5000 messages). Returns coverage and an older-window cursor; optional body search remains limited to recent messages. |
| `email_send` | Send mail on your behalf (attachments supported). **Prompts for confirmation before sending by default**, showing recipients, subject and attachment count; only sends after you approve |
| `email_draft` | Prepare a local draft without sending; edit, save, inspect the preview and manually confirm in Settings → Email → Drafts |
| `email_schedule` | Manage confirmed scheduled emails on this DSH host (`schedule` / `list` / `cancel`): schedule an existing draft at a timezone-qualified ISO 8601 `sendAt` with mandatory approval; DSH must stay running |
| `email_folders` | List the mailbox folders (INBOX/Sent/Junk/custom…); feed the `path` to other tools |
| `email_attachment` | Download an attachment by index (saved to the session workspace by default so the model can read it directly; size capped by `maxAttachmentBytes`) |
| `email_health` | Check account configuration and IMAP/SMTP host details offline; makes no network connection. Use Test connection in Web settings to verify IMAP connectivity |
| `email_watch` | Incremental new-mail check: the first call seeds a baseline, every later call reports only unread mail newer than the last check — ideal for scheduled new-mail notifications |
| `email_mark` | Mark messages as read/unread, add/remove stars, or move messages to another folder |
| `email_reply` | Reply, reply-all or forward with thread headers and quoted content; uses the same send-approval gate |
| `email_folder_create` | Create a folder on the mail server (IMAP only; path separators follow the server, e.g. `Other/New Folder`) |
| `email_folder_rename` | Rename a folder (IMAP only; system folders like INBOX / Sent Messages cannot be renamed) |
| `email_folder_purge` | Purge a folder: mark every message inside deleted and remove from the server, **not recoverable** |
| `email_folder_delete` | Delete a folder and all its messages, **not recoverable** (system folders like INBOX / Sent Messages cannot be deleted) |

### Search coverage and older messages

When server SEARCH returns no verified matches or fails, `email_search` checks local subject, From, To and Cc headers in batches of 500. The default window is the newest 5000 messages; `headerScanLimit` accepts 1–20000. Header matches do not download message bodies or attachments. This handles empty SEARCH responses without relying on the small body-search window, including mail pushed back by imported messages.

Inspect `searchSource`, `serverMatchCount`, `serverSearchFailed`, `headerScan` and `bodyScan`. `headerScan` reports the mailbox size, headers actually scanned, matches in that window and whether the scan covered the folder. Continue with its `nextScanOffset` as `headerScanOffset`, keeping the same query, folder, date filters and window size. `offset` separately pages matching rows within a window; reset it to 0 when moving to another window. These are live mailbox windows, not a frozen snapshot: restart from offset 0 after arrivals or deletions if consistency matters.

If headers do not match, the optional body fallback still scans only the recent `bodySearchLimit` window (default 30). Disabling `bodySearchFallback` disables body scans only; header fallback stays available. An explicit older header window skips body fallback. A zero-result page does not establish that the whole mailbox, especially all message bodies, has no match.

Results follow descending mailbox UID (arrival order), not the sender's Date header or sorted INTERNALDATE. Imported old messages can appear first. `since`/`until` filter the server's received date (INTERNALDATE), falling back to the envelope Date only if unavailable.

### New-mail notifications (web UI)

Once an account is configured, a "whale-girl courier" popup lives in the bottom-right corner of the main UI: it checks for new mail every 30 seconds and shows a card (sender + subject) when something arrives, auto-dismissing after 12 seconds. The popup shares the cursor logic with `email_watch` but keeps its own counter, so they never consume each other's mail.

In Settings → Email → Accounts, turn off **Show new-mail popups** to hide the current popup and stop automatic mail checks. This setting saves automatically and survives a restart; it defaults to on. Re-enabling first seeds a fresh baseline, without replaying mail from the disabled period. Checks pause while the page is hidden. A change saved in another page takes effect on the next local-settings refresh. Conversation tools, including `email_watch`, remain available.

The popup artwork prefers the locally installed [dsh-deep-whale](https://github.com/Small-tailqwq/dsh-deep-whale) whale-girl skin assets (**never bundled** — read at runtime from your own installation): the artwork is a derivative of the original whale-girl character by [上善](https://www.pixiv.net/users/62155430) (skin by Small-tailqwq), published under CC BY-NC-SA 4.0 (Attribution-NonCommercial-ShareAlike); the popup shows the full attribution chain. Without an external skin, the popup uses the built-in original whale-maid courier artwork (with deliver, happy headpat, and mail-check expressions), which can be summoned anytime via **Courier** in the workbench header with headpat, live mail-check, and jump-to-inbox actions.

Example:

> Check the 10 newest unread messages in my QQ mailbox and list the ones that need a reply.

## Installation

```sh
dsh plugin --profile web add dsh-email
```

(Or install a specific GitHub commit: `dsh plugin --profile web add github:STARDUSTLC666/dsh-email#<commit>`. The repository includes prebuilt `lib/` artifacts; no `prepare` build is required.)

After installing, restart `dsh web`. The plugin ships with an empty config and **won't crash startup**; calling any email tool before configuration returns a clear configuration hint.

**Two configuration methods (pick one):**

1. **Web settings (recommended)**: after restart, open **Settings → Mail (dsh-email)**, fill in the email address and authorization code in an account card — edits auto-save, no button to click; each card also has its own "Test connection" button. Zero YAML, zero restart.
2. **YAML**: hand-write the `accounts` map in the cordis.patch.yml template below. The settings page's `accountsYaml` is written by the card editor (it overrides `accounts` when non-empty); the panel itself no longer provides a raw-YAML textarea. Fields not modeled by cards (e.g. `socketTimeoutMs`, `connectionTimeoutMs`) can still be hand-written in YAML and are preserved in place when cards are saved. Authentication method (`authKind`) has a selector on the card — no need to hand-write it.

The whole settings page follows DSH's light and dark themes: every panel style references the official `--dsw-alias-*` design tokens instead of hard-coded colors, so switching themes takes effect immediately (0.10.8 referenced a border token that does not exist, which produced a glaring light-gray border in dark mode; that is fixed).

Multiple accounts can be edited visually in the settings page: account cards add, edit and delete accounts, rename them, pick the default, and run "Test connection" per account name; a half-filled account never blocks saving — it just gets an "incomplete" badge. Card edits are debounced and auto-saved; there is no longer a "write to YAML text, then click save" step. Version conflicts (settings changed elsewhere) are automatically rebased and re-saved once, rather than repeatedly failing with a stale revision. When a card is saved, an already-stored authorization code is kept by default (leave the password field empty to keep it, type into it to overwrite); comments in the YAML are preserved in place where possible — with an explicit notice when they cannot be. Rename re-keys in place, preserving auth codes and advanced keys, and refuses to overwrite an existing account name. Account-level hand-written imap/smtp endpoints are only cleaned when the **provider actually changes** — runtime resolution prefers the account's own host, so a routine save never silently re-points the connection target.

On Harness 0.1.7, the page saves directly to the current profile’s `tool-email` entry and applies changes live. Installations using the default entry automatically import the retired `dsh-email` section from `settings.yaml` or `settings.yaml.imported` once. Existing profile values win, and the original file is preserved. Older hosts retain their original settings storage. Authorization-code fields are marked secret, but saving a filled field still writes its value to the local settings file. For a single account, set `DSH_EMAIL_PASSWORD` and leave the authorization-code field empty to avoid saving it; the environment value is not copied into settings.

## Uninstall

```bash
dsh plugin --profile web remove dsh-email
```

Then restart the web service. To clean up fully, also remove the plugin entry from your profile `cordis.patch.yml` if you overrode it.

## Configuration

In your profile's `cordis.patch.yml` (under `$DSH_HOME/profiles/<name>/`), override the `tool-email` line, then restart:

```yaml
- id: tool-email
  config:
    provider: qq          # qq | exmail | 163 | 126 | sina | aliyun | gmail | outlook | icloud
    user: you@qq.com
    password: 你的授权码   # 强烈建议改用环境变量 DSH_EMAIL_PASSWORD，见下
```

No preset needed? Hand-write any IMAP/SMTP server:

```yaml
- id: tool-email
  config:
    user: you@corp.example
    password: 你的授权码
    imap: { host: imap.corp.example, port: 993, secure: true }
    smtp: { host: smtp.corp.example, port: 465, secure: true }
    inboxFolder: INBOX
```

Multiple accounts: one `tool-email` line can hold several mailboxes; select one with the `account` argument when calling a tool:

```yaml
- id: tool-email
  config:
    accounts:
      work: { provider: qq, user: work@qq.com, password: 授权码1 }
      home: { provider: '163', user: home@163.com, password: 授权码2 }
    defaultAccount: work        # 省略 account 参数时用这个
    downloadDir: E:/attachments # 可选，默认 $DSH_HOME/email-downloads
```

Top-level `provider`/`user`/`password`/`imap`/`smtp`/`inboxFolder` remain available as shared defaults for all accounts (the v0.1 single-account style stays fully compatible).

To reuse one set of connection endpoints across accounts, define your own provider presets with `serverPresets` (a YAML map: key = preset name, value has an optional `label` plus `imap`/`smtp`):

```yaml
- id: tool-email
  config:
    serverPresets: |
      corp:
        label: 公司邮箱
        imap: { host: imap.corp.example, port: 993, secure: true }
        smtp: { host: smtp.corp.example, port: 465, secure: true }
```

The settings page's "Server presets" fold-out edits these presets visually, and the account cards' provider dropdown automatically gains the preset names — picking one pre-fills its endpoints into the account. A preset holds connection endpoints only — **never an email address or authorization code**. `port`/`secure` may be omitted (defaults are 993/465 with SSL).

### Custom server (enter details)

When an intranet or self-hosted mail server is not among the built-in providers or server presets, set the account card's **Provider** dropdown to **Custom server (enter details)** in Settings → Email → Email accounts.

- Then enter the IMAP incoming server (host, port, SSL/TLS) and the SMTP outgoing server (host, port, SSL/TLS) directly on the card.
- Leave the outgoing host blank to reuse the incoming host; leave a port blank to use 993 (IMAP) / 465 (SMTP).
- Enter the plain server host (e.g. `mail.corp.example`). A pasted provider URL such as `https://mail.corp.example/imap` or `host:993` is reduced to its hostname automatically. Certificates issued by a corporate private CA are validated against the operating system's trust store, so importing the root into Node is usually unnecessary.
- The account still only needs the email address and authorization code / app password; fill them in and click that card's **Test connection** to verify.
- In `accountsYaml`, such accounts omit `provider` and carry the endpoints in the account's `imap` / `smtp` sections; when the incoming protocol is POP3, the endpoints live in the `pop3` / `smtp` sections instead (the outgoing server may stay blank for receiving only):

```yaml
work:
  user: someone@corp.example
  imap: { host: imap.corp.example, port: 993, secure: true }
  smtp: { host: smtp.corp.example, port: 465, secure: true }
```

The existing **Server presets (custom providers, advanced)** feature is unchanged: keep using a preset when several accounts share one set of servers, and use **Custom server (enter details)** when a single account needs its own endpoints. The two do not conflict, and an account's own `imap`/`smtp` still takes precedence over its selected preset.

### Automatic server detection

After entering an email address in **Settings → Email → Email accounts**, click **Auto-detect** next to the address field to discover server settings in order:

1. **Built-in provider domains** (instant, offline): QQ / Foxmail / 163 / 126 / Sina / Alibaba / Gmail / Outlook / iCloud / AgentMail.
2. **Offline extended provider database** (instant, offline): mainstream domestic and global providers (139, 189, Wo, Sohu, Yeah, 188, Feishu/Lark, Yahoo, Fastmail, Zoho, Yandex, GMX, WEB.DE, Mail.ru, Naver, Daum, mailbox.org, Posteo, etc.).
3. **DNS MX reverse-lookup**: detects hosted custom-domain corporate/campus mailboxes (Tencent Exmail, Alibaba Enterprise Mail, NetEase Enterprise Mail, Feishu/Lark Mail, 263, Google Workspace, Microsoft 365, Zoho, Fastmail, iCloud+, etc.).
4. **DNS SRV (RFC 6186 / RFC 8314)**: queries `_imaps._tcp`, `_submissions._tcp`, and `_pop3s._tcp` records.
5. **HTTPS Autoconfig XML & Thunderbird ISPDB**: for public domains only, fetches the domain's HTTPS `config-v1.1.xml` and Mozilla's free Thunderbird ISPDB through the SSRF-hardened public downloader.

Security & privacy guarantees:
- **Zero credentials or usernames sent**: everything before `@` is stripped before querying; the endpoint never reads passwords or OAuth tokens.
- **No intranet leaks**: private/internal/reserved domains (`.local`, `.internal`, `.lan`, private IPs) never trigger public HTTPS Autoconfig or Thunderbird ISPDB lookups.
- **Encrypted endpoints only**: plaintext (`socketType: plain`), POP3 `STARTTLS`, and public discoveries targeting private/loopback hosts are rejected.
- **Preview before applying**: discovered settings are shown for review first and never auto-saved or auto-tested; switching to a different server clears any previously stored password so old credentials cannot be sent to a newly discovered host.

## Presets

| provider | IMAP | SMTP |
|---|---|---|
| `qq` | imap.qq.com:993 (SSL) | smtp.qq.com:465 (SSL) |
| `exmail` | imap.exmail.qq.com:993 (SSL) | smtp.exmail.qq.com:465 (SSL) |
| `163` | imap.163.com:993 | smtp.163.com:465 |
| `126` | imap.126.com:993 | smtp.126.com:465 |
| `sina` | imap.sina.com:993 | smtp.sina.com:465 |
| `aliyun` | imap.aliyun.com:993 | smtp.aliyun.com:465 |
| `gmail` | imap.gmail.com:993 | smtp.gmail.com:465 |
| `outlook` | outlook.office365.com:993 | smtp.office365.com:587 (STARTTLS) |
| `icloud` | imap.mail.me.com:993 | smtp.mail.me.com:587 (STARTTLS) |

### Full configuration options

| Field | Default | Description |
|---|---|---|
| `provider` | — | Provider preset name (built-in or `serverPresets`); auto-fills imap/smtp addresses. Omit it when entering endpoints by hand; explicitly written host/port/secure always take precedence |
| `user` | required | Login email address |
| `password` | required* | Authorization code / app-specific password; *can also use the env var `DSH_EMAIL_PASSWORD` |
| `senderName` | — | Display name for the From header; the address itself stays `user` |
| `authUser` | = `user` | Login account. Alias / SMTP-relay setups: `user` is the address mail is sent from, this is the account IMAP/SMTP authenticates with |
| `authPassword` | = `password` | Password for `authUser`; only needed when the login account differs from `user` and has its own password |
| `imap.host/port/secure` | per preset | Incoming server; with no preset (custom server) enter it directly (also `connectionTimeoutMs` / `socketTimeoutMs` for timeouts) |
| `smtp.host/port/secure` | per preset | Outgoing server; with no preset enter it directly; in the settings page a blank host reuses the incoming host |
| `inboxFolder` | `INBOX` | Default folder for read/send tools |
| `sendApproval` | `true` | Confirm before sending (strongly recommended) |
| `markReadOnOpen` | `true` | Write the read state when a message is opened (web reader or `email_read`); POP3 accounts have no such state and are unaffected |
| `maxBodyChars` | `20000` | Body truncation limit for `email_read` (1000–200000) |
| `accounts` | — | Named account map; account-level fields override top-level shorthand |
| `accountsYaml` | — | YAML text of the account map, written by the settings-page card editor; overrides `accounts` when non-empty |
| `clientId` | built-in community app (below) | Application (client) ID for OAuth2 accounts: empty uses the plugin's built-in public client, a value overrides it (account-level also overrides the top-level shorthand) |
| `oauthFlow` | `device` | Sign-in method for OAuth2 accounts: `device` (normal sign-in: Outlook device code; Gmail with your own Desktop app client), `thunderbird` (Thunderbird compatibility mode that borrows Mozilla's application identity, for Outlook and Gmail; use it only when the normal sign-in is blocked by your school or company, see below) |
| `authKind` | derived from provider | Authentication method override: `oauth2` / `password`. When omitted, derived from provider and IMAP host; hybrid or on-premises tenants that still accept app passwords for Exchange Online can pin `password`. The card's "Authentication method" selector writes this key |
| `serverPresets` | — | YAML text of custom provider presets (key = preset name, value has optional `label` + `imap`/`smtp`); endpoints only, no credentials. The settings-page dropdown lists preset names and pre-fills endpoints into account cards; editing a preset does not reconnect established connections |
| `defaultAccount` | auto (single account) | Account used when the `account` argument is omitted (required for multi-account) |
| `downloadDir` | `.dsh-email-downloads` under session workspace (fallback `$DSH_HOME/email-downloads`) | Download directory for `email_attachment`; pinned once explicitly set |
| `maxAttachmentBytes` | 20 MiB | Total original attachments per send and size per download (1 KiB–512 MiB). Editable under Accounts → Attachment size limit. [Draft and provider limits](DRAFTS.en.md#storage-and-limits) also apply |
| `idleTimeoutMs` | `60000` | IMAP idle connection recycle time (connection reuse; consecutive ops are faster) |
| `bodySearchFallback` | `true` | Fall back to client-side body scan of recent messages when server search returns nothing |
| `bodySearchLimit` | `30` | Number of messages for the body fallback scan (5–200) |
| `proxy` | none | Connection proxy such as `http://127.0.0.1:7897`; when omitted, `HTTPS_PROXY`/`ALL_PROXY` and `NO_PROXY` decide — see "Proxy" below |

The settings API returns opaque session references for account YAML and credential fields. The page passes these references back for serialization, saves and connection tests; stored plaintext credentials are kept on the backend. Reload email settings after a host or plugin-module restart. Hand-written local configuration still uses ordinary YAML; references are never persisted.

### Proxy

When the network only reaches a mail server through a proxy (Gmail's SMTP/IMAP do not connect directly on some networks), give the account a `proxy`:

```yaml
- id: tool-email
  config:
    provider: gmail
    user: you@gmail.com
    password: app-password
    proxy: http://127.0.0.1:7897   # no scheme means an HTTP CONNECT proxy
```

- Supported schemes: `http` (CONNECT), `https`, `socks4`, `socks4a`, `socks5`, `socks5h`. An account-level `proxy` overrides the top-level shorthand, so named accounts may differ.
- Without `proxy`, the conventional `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY` variables are read in that order (either case), and `NO_PROXY` is honoured. Neither set means a direct connection.
- IMAP uses imapflow's own proxy implementation; SMTP opens the CONNECT/SOCKS tunnel first and lets nodemailer start TLS on it. Certificate validation always checks the real mail host, not the proxy.
- It affects this plugin only — the system proxy is untouched — and POP3 receiving does not take a proxy yet.

## Getting an authorization code

Every provider requires an authorization code / app-specific password instead of your login password:

- **QQ Mail**: Settings → Account → enable IMAP/SMTP → generate authorization code
- **163/126**: Settings → POP3/SMTP/IMAP → enable → add authorization code
- **Gmail**: enable 2-Step Verification → Security → App passwords
- **Outlook**: Microsoft account security → App password (some accounts need 2-step verification first)

## Security

- **The authorization code is the key to your mailbox.** It lives on this machine (`cordis.patch.yml` or `settings.yaml` in the profile); never commit it to any Git repo; prefer the `DSH_EMAIL_PASSWORD` env var.
- `email_send` uses the DSH approval channel by default and refuses sends when no approval UI is available. Explicitly enabled, saved [trusted rules](DRAFTS.en.md) skip plugin approval only when every To/Cc address matches; host permissions still apply.
- **Full Access** uses the host's never approval policy. Legacy sends requiring individual approval remain blocked; change the access mode or use the new draft page to review and confirm manually. `sendApproval: false` globally disables plugin send approval.
- This plugin performs no outbound telemetry; credentials are used in memory only to connect to your mail servers.

## Outlook OAuth2 (device-code login)

Microsoft has disabled username+password basic auth for Exchange Online: personal outlook.com accounts and most tenants now require OAuth2. This plugin supports the device-code flow — IMAP and SMTP share a single token with automatic refresh.

**Where the bundled application ID comes from**: the device-code flow needs an app registration, and making every user register one is a wall nobody should have to climb — so the plugin ships one: `15dcd5aa-00dd-487f-82d7-1d2b2c299e14`, registered by contributor [gurio-wine](https://github.com/gurio-wine) in [PR #13](https://github.com/STARDUSTLC666/dsh-email/pull/13) and used here with their permission — thank you. The cost is stated plainly: the Microsoft consent screen names **their** application (enterprise security teams may refuse it), and the sign-in logs and telemetry land in **their** tenant, including your UPN. If they ever delete the app, every account that did not bring its own id stops signing in at once, with no better error than "clientId may be wrong". **Registering your own (free, ~10 minutes) keeps you independent — paste it into the card to override the built-in value; leaving the field empty keeps using the bundled one.**

**Using your own application instead (optional, free, ~10 minutes)**:

1. Open the [Entra admin center](https://entra.microsoft.com/) → **App registrations** → **New registration**.
2. Under **Supported account types**, select "Accounts in any organizational directory and personal Microsoft accounts" — this determines whether personal outlook.com accounts can sign in. Choosing incorrectly yields `AADSTS700016` or `AADSTS50020`.
3. Leave the **Redirect URI** blank (the device-code flow does not need one). Click Register.
4. On the Overview page, copy the **Application (client) ID** — this is the `clientId` you will supply.
5. In the left sidebar, go to **Authentication** → scroll to the bottom → set **Allow public client flows** to **Yes** and save. Without this, login fails with an `AADSTS700028`-style "device-code flow not enabled" error.
6. In the left sidebar, go to **API permissions** → Add a permission → Microsoft Graph → **Delegated permissions** → check `IMAP.AccessAsUser.All`, `SMTP.Send`, and `offline_access` (the last one is essential for obtaining a refresh token — without it, every expiry forces a fresh login). Personal tenants generally need no admin consent; enterprise tenants may require an admin to click "Grant admin consent" once.

**Filling it into the plugin (overrides the built-in value)**: Settings → Mail (dsh-email) → the account card's "Application (client) ID" field (the card shows which application is in effect; empty keeps the bundled community app); or in YAML (account-level `clientId`, which can also be set at the top level as a default for all accounts).

**Login flow**: click "Sign in to Microsoft account" on the card → the panel shows a `microsoft.com/devicelogin` link and a code → open the link in a browser, enter the code, and complete authorization → the panel polls until it shows "Signed in: your@email". Both receiving and sending then use this token.

**Caveats**:

- Enterprise tenants may additionally require an admin to enable **IMAP** and **SMTP AUTH** for the mailbox in the Exchange admin center. The typical symptom of SMTP AUTH being off: receiving works fine, sending is rejected.
- The token is bound to the application ID that issued it: changing `clientId` is treated as "switched apps" and requires re-login (this is intentional — it prevents using the old app's credentials against the new one). The bundled app is shared by every account that names none: a future release that replaces it with the project's own registration will ask those accounts to sign in once more.
- If your tenant is hybrid or on-premises and SMTP AUTH is still enabled, app passwords work: select "Password / authorization code" in the card's "Authentication method" selector — no OAuth2 needed.

### Thunderbird compatibility mode (only when the normal sign-in is blocked)

**When to turn it on**: only when the normal sign-in is blocked by your school or company — for example, it asks for administrator approval or says the app is not authorized. Some organisations only let users consent to applications from verified publishers or applications an administrator approved in advance; Thunderbird is often already approved there, so the plugin's bundled community app (or your own unapproved registration) is refused while the Thunderbird compatibility mode may get through. Leave it off when the normal sign-in works: it borrows Mozilla Thunderbird's application identity, may violate the provider's terms, and can stop working at any time (see "Risks and compliance" below).

**How to enable it**:

- In the UI: Settings → Mail (dsh-email) → an OAuth account card (Outlook or Gmail) → expand "Advanced settings" → check "Thunderbird compatibility mode". The switch appears only on OAuth cards; while it is on, the sign-in panel shows one line, "Using Thunderbird compatibility mode (can be turned off in Advanced settings)", and Advanced settings open by default. Sign in again after switching.
- In YAML: set `oauthFlow: thunderbird` on the account; it can also be set at the top level as the default for all accounts. Turning it off removes the key (or set `device`).

```yaml
- id: tool-email
  config:
    provider: outlook
    user: you@yourcompany.com
    oauthFlow: thunderbird
    # or, with several accounts, on one of them: accounts: { work: { provider: outlook, user: …, oauthFlow: thunderbird } }
```

**Outlook accounts — what it does**:

1. The plugin uses Mozilla's public client ID registered for Thunderbird, `9e5f94bc-e8a4-4e73-b8be-63364c29d753`.
2. When you sign in, the panel shows a Microsoft authorization link (the plugin does not open a browser for you); open it in a browser and sign in. The consent page names the application **Thunderbird**.
3. After you authorize, the browser redirects to `http://localhost:<random port>` (as Thunderbird does; the plugin listens on both `127.0.0.1` and `::1` with the same port, or on `127.0.0.1` alone when the machine has no IPv6). When the browser runs on the same machine as DSH, the plugin receives the callback locally, exchanges it for an access token and a refresh token, and the panel updates by itself. If the browser runs on another machine, see "When the browser is not on the DSH machine" below.
4. The tokens are stored in the existing `oauth2-tokens.json`. IMAP and SMTP share them, and they renew automatically through the refresh token when they expire.

**Gmail accounts**:

- With it on, you do not need your own Google client ID: the plugin uses the Google desktop-app client Mozilla registered for Thunderbird (ID `406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com`, together with the client secret published in Mozilla's source), with authorization code + PKCE. The consent page names the application **Thunderbird**.
- The redirect is `http://127.0.0.1:<random port>` (as Thunderbird does, using the IPv4 loopback address Google recommends); pasting the callback address also works when the browser runs elsewhere.
- If the card already holds your own Google client ID, it takes precedence over Thunderbird's built-in ID (as for Outlook); clear it to use the built-in ID.
- Tokens from your own client and tokens obtained in Thunderbird compatibility mode are not interchangeable: sign in again after switching.

**Differences from device-code mode**:

- **Sign-in happens in a browser, which must reach the provider directly**: the browser has to be able to open `login.microsoftonline.com` (for Gmail, `accounts.google.com`). An account `proxy` applies only to the plugin's own connections, **not to the browser**; if you can only reach the internet through a proxy, the browser itself must be able to load the Microsoft sign-in page.
- **The tenant audit log shows Thunderbird**: on the consent page and in the tenant's audit logs, this sign-in is attributed to Thunderbird rather than to the plugin or a community app.
- **Switching it or changing `clientId` requires signing in again**: the token is bound to the application ID. Switching `oauthFlow`, or changing `clientId`, requires one new sign-in.

#### When the browser is not on the DSH machine

The redirect `http://localhost:<port>` (for the Google sign-in, `http://127.0.0.1:<port>/oauth/google/callback`; for Gmail's Thunderbird compatibility mode, `http://127.0.0.1:<port>`) points at **the machine running the browser**. When DSH runs on a server or another computer, the browser shows a "can't connect" / "connection refused" page after you authorize — that is expected; the authorization code is already in the address bar:

1. Copy the **full address** from the browser's address bar (like `http://localhost:53682/?code=…&state=…`; Microsoft sometimes shows `https://localhost/?code=…`).
2. Back in DSH settings, paste it into the sign-in panel and click "Submit callback address".
3. The plugin checks the `state` in the address to confirm it belongs to this sign-in (host, port and http/https are not compared, so a rewrite to `https://localhost` still works), then exchanges the code on this machine. A wrong address, a mismatched `state` or a missing code is reported in the panel while the sign-in keeps waiting, so you can paste again.
4. A sign-in stays valid for 10 minutes; after that, start it again.

The address contains a one-time authorization code. It is bound by PKCE (only the DSH that started this sign-in can redeem it), but do not share it or paste it anywhere else.

**Known limitation**: the plugin does not check whether the account signed in within the browser is the address entered on the card (device-code mode does not check this either). If the browser signs in to a different account, the mismatch fails at the IMAP login stage. Gmail sign-ins (including the Thunderbird-compatible one) do check the verified address and store nothing on a mismatch.

**Risks and compliance**:

- This **borrows the application identities Mozilla registered for Thunderbird** (one for Microsoft, one for Google); they are not the plugin's own registrations, and using them may violate the provider's terms. Thunderbird's source (`mailnews/base/src/OAuth2Providers.sys.mjs`) says plainly in the registry comment: `Don't copy these values for your own application - register one for yourself!` This feature runs against the intent of that comment, so decide for yourself whether it is acceptable for your compliance requirements.
- If Mozilla deregisters or changes that registration, this mode stops working immediately; switch to another sign-in method at that point. The same comment notes that this hard-coded registration (and possibly the registration itself) will disappear once dynamic client registration replaces it, so it is not a stable identity to depend on long term.
- If your organisation's security team requires auditable sign-ins through its own application, use your own application instead: for Outlook your own Entra application ID (see "Using your own application" above), for Gmail your own Google Desktop app client.
- Use this only with mailboxes you are authorised to access.

**If it still fails**:

1. First confirm that your organisation has not specifically blocked Thunderbird. An administrator can review enterprise applications and consent policies in Entra.
2. Some tenants require an administrator to grant consent (admin consent) for the application; only an administrator can do that.
3. Confirm that the account signed in within the browser is the address entered on the card.
4. If it still doesn't work, fall back to your own approved Entra application ID: set `oauthFlow` back to `device` (or omit it) and supply the administrator-approved `clientId`. That application must have "Allow public client flows" enabled under Authentication — the device-code flow depends on exactly that, otherwise it fails with `AADSTS7000218`. To use your own application with the browser sign-in instead (`oauthFlow: thunderbird` plus your `clientId`), also register the redirect URI `http://localhost` for the "Mobile and desktop applications" platform, otherwise it fails with `AADSTS50011`.

## Known limitations

- **OAuth2 supports Outlook / Exchange Online and Gmail**: Outlook can use the bundled community application or your own public client; Gmail needs your own Google Desktop app client, see the new-features guide (only when the normal sign-in is blocked, the Thunderbird compatibility mode can be turned on in Advanced settings). Existing app-password accounts remain compatible; whether they work depends on the account's policy.
- **Search match counts**. With `searchSource: "server"`, `count` is the server's candidate count. Every displayed message is verified against its envelope. `hasMore: true` confirms a match beyond the page. `hasMore: false` means all candidates were checked. The field is omitted if verification reached its limit before finding another match. The body fallback checks up to `bodySearchLimit` recent messages and reports its coverage in `bodyScan`.
- **Body search**: the server side only searches subject / from / to / cc. Most servers (e.g. QQ) have unreliable IMAP `TEXT` / `HEADER` search, so with no results it falls back to a body scan of the most recent `bodySearchLimit` messages (slower; disable with `bodySearchFallback`).
- **Attachments**: inline images aren't downloadable separately yet; a failed attachment match errors instead of downloading the wrong file (safe default).
- **Password storage**: the authorization code saved in the settings page is written in plaintext to the local `settings.yaml` (the secret mark only keeps it out of logs / exports / diagnostics; no disk encryption). Don't hand `settings.yaml` to untrusted people.
- **OAuth2 token storage**: `$DSH_HOME/data/dsh-email/oauth2-tokens.json` stays outside settings exports. Starting in 0.16.2, **Windows encrypts it with current-user DPAPI**, without an extra password. The first read of valid legacy credentials migrates them in place without a plaintext backup. Unavailable system PowerShell / DPAPI never falls back to plaintext; damaged, unsupported or locked stores are preserved with recovery guidance. macOS / Linux still use plaintext JSON, atomically replaced through a private `0600` file; this is not disk encryption. DPAPI does not isolate other programs running as the same Windows user. A different device / OS account requires login again, and older plugin versions cannot read the encrypted format. For recovery, safely retain and move aside the old file before logging in again. Do not share token files. Tokens remain bound to their application ID; changing `clientId` requires login again, and account deletion removes only that account's tokens.
- **Local edits are undone by `pnpm install`**: if you deploy by editing files inside `node_modules/dsh-email/`, any `pnpm install` restores the registry version (0.10.7, for example). To keep changes long-term, install from a local path or a Git commit instead.

## Development

```sh
pnpm install
pnpm run build   # tsc → lib/
pnpm test        # build + offline tests; no real mailbox required
```

`src/index.ts` composes the plugin. `runtime.ts` owns live settings, account pools, and separate tool/web watch cursors. `tools.ts` wires the ten tool implementations. `tool-contract.ts` defines parameters, output schemas, and text rendering. `approval.ts` owns the outgoing-mail gate. IMAP/SMTP transport remains in `mail-client.ts`, and browser routes remain in `web.ts` — which also hosts the parsing, serialization (comment-preserving, keeping stored authorization codes) and custom-preset snapshot the account-card editor depends on.

Tests cover pool replacement after live settings changes, unload cleanup, cancellation and workspace propagation, independent tool/web cursors, account-card serialization and preset parsing, and rejected approval preventing send execution. In-memory clients replace mailbox connections.

## License

MIT. This is a community plugin, not affiliated with DeepSeek; `@deepseek-ai/*` is an officially reserved namespace.

### Choose routing in the account editor

Connection routing offers inherited settings, direct connections and a custom proxy. Direct mode ignores environment proxies. Custom URLs may contain credentials and are not echoed back; blank keeps a saved URL. In YAML, `proxy: direct` forces direct routing, while removing the account override restores inheritance. POP3 receiving is not proxied here; AgentMail uses its own HTTP API.

Trusted replies are a separate opt-in, off by default. Enable allowTrustedReply only when every actual To/Cc must match a saved skipApproval policy. Block rules and host permissions remain effective; Drafts also provide explicit manual review and sending.

## LAN and remote settings

When DSH listens on a LAN address, sign in to DSH in your browser and open Settings → Email to add, edit and test accounts. The page uses the official authenticated connection service; there is no need to disable the legacy route guard or enable an unsafe remote switch. Use HTTPS on public or untrusted networks.

The current UI uses `/api/dsh-email/settings`, with host-owned session authentication, same-origin checks and an explicit request marker. The legacy `/_dsh/dsh-email/settings` and `/_dsh/dsh-email/assets/whale` routes have been removed; whale images use the authenticated `/api/dsh-email/whale` route. Manual settings API calls need a valid DSH session and the `x-dsh-email-settings: 1` header; that header is not an authentication credential.

## Account preservation and folder management

Current native hosts project the accounts map into complete, editable cards; saving preserves the projected accounts, and intentional last-card deletion still clears legacy fallback. If an older host can only show an empty form, settings lists configuration-managed account names and preserves their storage and inherited credentials while saving general preferences. Adding a card cannot silently replace hidden existing accounts. Edit such accounts in the original configuration after backing up and checking inherited server, credential and OAuth settings.

For an IMAP account, open Manage folders in the mailbox. Create or rename custom folders; preview the account, path and message count before confirming purge. Purge affects reviewed UIDs only, excludes newly arriving mail, requires UIDPLUS and is limited to 2000 messages. Delete supports empty custom leaf folders only; system folders and their parents are protected. The four email_folder_* tools require separate confirmation even when sendApproval is false. Unavailable confirmation refuses mutations; uncertain outcomes require checking the mailbox before retrying. Real remote-server concurrency still requires live-account validation.
