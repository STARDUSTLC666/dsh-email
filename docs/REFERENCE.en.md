> Full usage reference. The landing page focuses on outcomes, installation and workflows; detailed parameters, limits, update rules and historical validation links remain here.

# dsh-email

[中文](./REFERENCE.zh.md)

![dsh-email whale girl plugin cover](https://raw.githubusercontent.com/STARDUSTLC666/dsh-email/main/assets/cover-whale-girl.png)

Manage IMAP/POP3/SMTP, AgentMail and on-premises Exchange (EWS) accounts in the DSH email workbench. Browse inbox and sent mail, search messages, download attachments and review local drafts before explicitly confirming delivery.

[![npm](https://img.shields.io/npm/v/dsh-email)](https://www.npmjs.com/package/dsh-email) [![downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-email-downloads.svg)](https://www.npmjs.com/package/dsh-email) [![total downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-email-total-downloads.svg)](https://www.npmjs.com/package/dsh-email)

[Download statistics](https://github.com/STARDUSTLC666/dsh-suite/blob/npm-downloads/README.md)

Feedback and contributions are welcome: report [issues](https://github.com/STARDUSTLC666/dsh-email/issues) or submit [pull requests](https://github.com/STARDUSTLC666/dsh-email/pulls).

Open the workbench from the native DSH sidebar. See the [workbench guide](WORKBENCH.md) for configuration and operating boundaries.

## What it does

- Read, send, reply and forward using IMAP and SMTP.
- Built-in providers, `serverPresets` custom provider presets, and **Custom server (enter details)**: enter IMAP incoming and SMTP outgoing endpoints directly on an account card for intranet or self-hosted mail servers.
- Add AgentMail US/EU inboxes with an email address and API key, without IMAP/SMTP setup.
- Connect an on-premises Exchange Server (2013 SP1 or later) through EWS with the Windows domain password, without IMAP/SMTP; see [Exchange](EXCHANGE.en.md).
- Browse Inbox/Sent, page/search messages, read plain text, download attachments and set read/star flags in Mailbox.
- Manage attachments, search results and mailbox organization.
- Scan headers in batches when server search is unreliable, report coverage and continue into older mail.
- Configure multiple accounts, Outlook OAuth2, encrypted Windows login tokens and send approval.
- Turn new-mail popups off in settings; the preference survives restarts.
- Prepare and edit local drafts, review To/Cc, content and attachment bytes, then confirm sending.
- Manage trusted and blocked recipients per account and preview address, group and Cc matches.

## Install

In DSH Desktop, install `dsh-email` from the Plugins panel. If the bundled dsh command is available:

```bash
dsh plugin --profile desktop add dsh-email
```

For the web version, replace `desktop` with `web`. Restart DSH after installation.

## Start using it

For a POP3 account, choose the incoming protocol in Account settings and test the connection. Read mail, search within reported windows, download attachments and prepare SMTP reply drafts. See the [POP3 workflow and protocol limits](POP3.md#english).

1. Open Email account settings and configure your own IMAP/SMTP, OAuth or AgentMail account.
2. Test the connection, select an account and browse Inbox and Sent in the mail workbench.
3. Search and open a message, inspect its body and attachments, then ask for a reply draft without sending.
4. Edit, save and preview the draft; verify To/Cc, attachments and sending account before confirming.
5. Verify the result in Sent or the original thread. Recipient deny rules continue to take precedence.

## Requirements and configuration

IMAP accounts require mail credentials, an app password or provider OAuth authorization. AgentMail requires its regional inbox address and API key; see [AgentMail setup](AGENTMAIL.en.md). On-premises Exchange requires the server address and the domain password; see [Exchange](EXCHANGE.en.md). Mail authentication is separate from the DSH model API key.

Connection endpoints have three sources: a built-in provider, a custom preset in `serverPresets`, or **Custom server (enter details)** on the account card. With the last option, enter the IMAP incoming server and SMTP outgoing server directly; a blank outgoing host reuses the incoming host, and blank ports default to 993 (IMAP) / 465 (SMTP). Such accounts omit `provider` in `accountsYaml` and carry the endpoints in the account's `imap` / `smtp` sections (POP3 accounts use `pop3` / `smtp`). **Server presets (custom providers, advanced)** remain available for several accounts that share one set of servers.

Detailed configuration, tool arguments and troubleshooting are in the [usage guide](USAGE.en.md). For standalone development, follow the Node requirement in [package.json](../package.json).

## Documentation

- [Usage and troubleshooting](USAGE.en.md)
- [Changelog](../CHANGELOG.md)
- [Validation scope and history](VALIDATION.md)
- [Report a problem or suggest a feature](https://github.com/STARDUSTLC666/dsh-email/issues)

## Plugin updates

Requires DSH 0.2.2-rc.1 or newer. Update controls sit at the bottom of the existing workbench, or native plugin details for plugins without a workbench. Checks, release notes and preferences expand in place, with no separate update page or settings menu. Automatic checks are on by default; **automatic installation is off by default**. Only explicit opt-in permits compatible stable updates (minor and patch by default, or patch-only if selected) while idle with no unsaved changes. Preferences are independent, with per-plugin disable, deferral and ignore controls. No forced DSH restart or upgrade, and local-source installations stay unchanged. Suite components explain and operate on the whole Suite in the same footer.

Older releases need one manual update in native plugin management to acquire these controls. Publishing to npm does not replace an existing user installation.

## Preview a message from another plugin

When the user chooses to open a message, dispatch a cancelable `dsh-email:jump` event on `window`. The user must confirm the account, folder and identifier before the workbench opens. Previewing the body leaves the message's read status unchanged and skips learning recipients from its details. Normal mailbox lists still learn sender names.

```js
window.dispatchEvent(new CustomEvent('dsh-email:jump', {
  cancelable: true,
  detail: { account: 'work', folder: 'INBOX', uid: 2002, uidValidity: 42, subject: 'Project update' },
}))
```

- Supply `uid` as a positive integer or decimal string for IMAP. For POP3 and AgentMail, use the string ID returned by the list.
- Omitting `account` selects the default account. Omitting `folder` selects its configured inbox. The request stops if the account or folder is unavailable.
- For IMAP, include the original positive integer `uidValidity` whenever possible. An optional `subject` hint is checked using up to 200 characters. A detected UID validity or subject mismatch prevents the body from being shown. A UID alone can refer to another message after a mailbox reset.
- A `source` field cannot authenticate the sender. Other scripts on the same window can see event details. Omit credentials, tokens, bodies and sensitive subjects. The event returns no mail data.
- A `false` return from `dispatchEvent` means the request was handled, including cancellation. If it returns `true`, suggest opening the mail manually. Hosts without a confirmation dialog cannot open the preview automatically.

## License

[MIT](../LICENSE)
