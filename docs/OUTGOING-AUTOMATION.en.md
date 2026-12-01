# Rich outgoing mail and optional automation

[README](../README.en.md) · [中文](OUTGOING-AUTOMATION.md)

## Compose, reply and forward

Open mail in the workbench, choose Reply / Reply all / Forward, then edit the draft. Select HTML or plain text. HTML may include a plain-text alternative; one is derived when omitted. Save and review the actual sender, all To/Cc, content and attachments before confirming. Saving or previewing does not send.

Safe paragraphs, links, lists, tables and common inline text/border/spacing styles are preserved. Scripts, events, forms, unsafe links, remote images and CSS URLs are removed. The preview renders inert structured nodes. Delivery uses MIME text/HTML alternatives. Reply drafts retain thread references; forwarded messages are not forced to use In-Reply-To.

**Inline images (cid):** `<img src="cid:file-name">` survives only when that file is also listed in `attachments` for the same call; the SMTP path then assembles a real `multipart/related` inline part (`Content-ID`) instead of dropping the picture. A missing attachment, an out-of-range `imgN`, or a `data:`, `file:` or remote URL still degrades to the alt text, so one extra tag in untrusted HTML never unlocks external resources. Only raster formats (PNG / JPEG / GIF / WebP, sniffed from the file header, up to 2 MiB each) may be inlined: an `.svg` or `.html` attachment referenced through `cid:` keeps its alt text only. A referenced attachment is also marked `Content-Disposition: inline`, so clients do not list it twice. When an `<img>` has no `alt`, the attachment file name is used; when the message is image-only and no `text` is passed, the plain-text alternative becomes `[file name]` instead of an empty body. This covers `email_send` only — `email_draft` (local drafts reviewed before sending) does not wire cid yet. Width and height are kept only between 2 and 2000. Inline images rely on the IMAP/SMTP MIME builder; AgentMail sends through its API and does not support them yet.

Quote language can follow the UI or explicitly use Chinese, English or French. Set an optional IANA timezone. Tools accept locale/timeZone overrides. Account preferences take priority; unknown server-side locale defaults to English. Dates and missing-date placeholders are localized.

`email_send`, `email_reply` and `email_draft` accept optional html, including HTML-only input. A draft's reply object accepts uid/folder/mode for associated replies and forwards. Trusted reply skipping is off by default; opt in separately. Every actual To/Cc must match a saved skipApproval policy. Block rules and DSH permissions still apply. Reviewed reply envelopes are pinned rather than re-resolved after confirmation.

## Schedule after review

Save a draft with a local date/time, review the complete time/timezone and content, then confirm scheduling. Scheduled drafts are read-only; cancel the schedule before editing. `email_schedule` supports schedule/list/cancel and always asks for approval. A draft's sendAt is only a proposal. Tool timestamps require ISO timezone information, from 30 seconds to one year ahead.

Jobs and reviewed attachment copies are persistent. Account, rules and attachment hashes are checked before submission. Keep DSH running: missed times after restart or a delay over five minutes require confirmation again. Uncertain SMTP outcomes are never retried automatically. Receipts mean server acceptance, not final delivery. Cancellation cannot retract a message already entering SMTP.

## Google sign-in

Existing Gmail app-password accounts are unchanged. For OAuth, select OAuth2 on the Gmail account card. Create your own Google Cloud **Desktop app** client and consent configuration, including your test user and Gmail scope. Enter its client ID and client secret if issued. Choose Sign in with Google, open the authorization link, and authorize the same mailbox as configured. Return to DSH, wait for the state update and test the connection. If the browser runs on another machine, the page fails to reach 127.0.0.1 after authorizing — that is expected: paste the full address from its address bar into the sign-in panel and click "Submit callback address" (as in the Outlook section "When the browser is not on the DSH machine").

The plugin uses authorization code + PKCE, random state and a random loopback port. It verifies the signed-in mailbox through Google's userinfo endpoint. Scopes are full Gmail mail access plus openid/email for identity checking. Tokens are separate from account YAML; Windows storage uses current-user DPAPI. The normal sign-in bundles no borrowed Google client registration. Only when the normal sign-in is blocked by your school or company, you can turn on "Thunderbird compatibility mode" under the card's Advanced settings, which borrows Mozilla Thunderbird's Google application identity and needs no client of your own; it may violate the provider's terms and can stop working at any time — see the "Thunderbird compatibility mode" section of the [usage guide](USAGE.en.md). Cancellation and account changes prevent stale flows from restoring deleted credentials. Google controls testing-token lifetimes, consent verification and organization restrictions. App passwords remain available to eligible accounts.

References: [native OAuth](https://developers.google.com/identity/protocols/oauth2/native-app), [Gmail mail OAuth](https://developers.google.com/workspace/gmail/imap/imap-smtp), [app passwords](https://support.google.com/mail/answer/185833). Protocol and loopback callback testing used simulated responses; no live Google application/mailbox authorization was completed.

## Tencent enterprise mail

Select exmail for IMAP imap.exmail.qq.com:993, SMTP smtp.exmail.qq.com:465 or POP3 pop.exmail.qq.com:995, with TLS. Use your full enterprise address and provider-required credentials. Admin protocol settings still apply. Custom presets and explicit endpoints remain available. Configuration/protocol paths are covered; no real enterprise account was used.

## Mail-triggered DSH tasks

This feature is off by default. Choose the receiving account/folder, whitelist exact sender addresses (empty means only the mailbox itself), and save aliases pointing to existing absolute workspace directories. Generate and privately store the task key, displayed once; only its verifier is stored. Rotation disables tasks and invalidates the previous key. Enable explicitly and save. The first scan establishes a baseline without executing old mail.

The subject prefix defaults to dsh and is configurable in the same panel. Automatic result delivery asks the model for a safe HTML fragment and sanitizes it, with a plain-text alternative.

Send new mail with subject dsh:alias and begin its body with `DSH-Key: your-task-key`, followed by the task. Both sender and key must match. Tasks run in ordinary DSH sessions using the default preset/model and normal permission questions. This may incur model usage. Open the session from the task list to handle approvals. Continue an idle session with subject dsh:alias:sessionId; its workspace must match the alias.

The key authorizes whitelisted senders to initiate work in approved directories. Keep it private. Key material and quoted history are removed before model admission; the task ledger does not store prompts, while normal DSH sessions do. Automatic final-result email is a separate opt-in: only the authorized sender receives a safe HTML/plain-text response, with no Cc, no original secret-bearing quote and recipient blocks enforced. It preserves threading and includes a copyable continuation subject containing the session ID. SMTP also sets that subject. AgentMail's reply API retains its original subject, so copy the continuation subject from the body for later tasks. Uncertain replies are not retried.

Advanced all/any rules can match subject/body/from/to/cc with contains/equals/regex. Named captures become ${name} placeholders in workspace/session/prompt templates; ${body} is stripped body text. Workspace results must still match an approved alias. Regex evaluation runs in a bounded worker.

Keep DSH running. The ledger holds at most 200 records; finished records can be cleared. Polls inspect the latest 100 messages and pause on a coverage gap. Duplicate mail is not re-executed. Restarted in-progress tasks require attention and are not replayed. Manual takeover, configuration changes, a 30-minute tracking deadline, failure or missing final text stop automatic replies; native sessions can continue in DSH. This is not an always-on unattended service. AgentMail testing remains simulated until a user supplies a real account.

## Local arrival subscriptions (`emailTasks`)

Other DSH plugins can subscribe to mailbox arrivals in-process, without turning mail into a task and without touching the model. With no subscribers the plugin adds no extra scanning.

```js
export const inject = ['emailTasks']

export function apply(ctx, config) {
  const off = ctx.emailTasks.subscribe('my-consumer', async event => {
    // Metadata only: account / folder / uid / uidValidity / sender / subject / date / hasAttachments
    // event.signal aborts on timeout or teardown; exit cooperatively.
  })
  ctx.effect(() => off)
}
```

The consumer id must be configured and enabled first:

```yaml
consumers:
  - id: my-consumer
    account: work
    folder: INBOX
    senders: [alice@example.com]
    subject: invoice
    enabled: true
consumerPollSeconds: 60
```

- Envelopes only (sender, subject, date, UID, whether attachments are present). Bodies and attachments are never downloaded, no session is created and nothing is sent automatically.
- `hasAttachments` comes from the listing's MIME structure (on IMAP, an `attachment` disposition) and is only a hint; use `email_read` / `email_attachment` for the authoritative list.
- The first scan establishes a baseline; mail already in the mailbox does not fire. Each mailbox is inspected for at most the newest 100 messages per round.
- Scan positions are saved in the active DSH profile under `data/dsh-email/<plugin instance hash>/mail-consumers-v1.json`. The file contains hashes and watermarks. The first scan after restarting can report arrivals within the scan window and waits up to one polling interval for consumers to register. An unreadable file is reported in `lastError` and the baseline is rebuilt.
- Disabling every consumer discards the saved positions, so re-enabling starts from a fresh baseline instead of replaying the disabled period. Changing a password or other credential keeps the position; changing the mailbox identity (user, server) rebuilds the baseline.
- Numeric UIDs use a UID watermark; string UIDs use a strict date watermark and dispatch nothing when dates are unreliable, recording the reason instead.
- A UIDVALIDITY, account or consumer-configuration change rebuilds the baseline so old mail is never reported as new.
- One failing mailbox does not affect the others; `status()` reports `lastError`, `inFlight`, `droppedEvents`, `handlerFailures` and `handlerTimeouts`.
- Each consumer runs at most four handlers at once; events beyond that are dropped and counted.
- A handler that exceeds the timeout (10 seconds by default) is aborted through `signal` and releases its slot; teardown aborts and waits for cooperative completion.
- This is best-effort: events whose handler fails, times out, is not registered or exceeds the concurrency cap are not replayed; more than 100 arrivals while DSH is closed also rebuild the baseline.
