New workflows: [HTML, Gmail, scheduling and optional mail tasks](OUTGOING-AUTOMATION.en.md).

# Drafts and recipient rules

[Overview](../README.en.md) · [中文](DRAFTS.md)

## Edit before sending

Ask the assistant to use `email_draft`, or create a draft in Settings → Email → Drafts. The tool only saves a local draft; it does not submit mail. Parameters are `to`, `subject`, `text`, with optional `account`, `cc`, and an `attachments` array of local paths.

1. Choose the sender account, edit To/Cc, subject and plain text, then save. The To/Cc fields suggest address-book contacts for the address under the caret (filter by name or address prefix); choose with `↑`/`↓` plus `Enter`/`Tab` or a click, and the field is filled with `Name <address>`. Typing a known address in full and pressing `Enter`/`Tab` also completes the name, and only that address is replaced. Typing by hand always works and autocomplete never bypasses recipient-rule checks. The address book stays on this machine; see the [mailbox workflow](MAILBOX.en.md).
2. Add attachments. Browser uploads become plugin-owned copies; tool-supplied paths remain references to the original files. Relative tool paths resolve against the current session workspace, while absolute paths remain exact. Calls without session context use the DSH startup directory.
3. Review the actual sender and display name, every expanded To/Cc address, content, attachment names and sizes. Download preview attachments to inspect them.
4. Acknowledge the review and confirm sending. Drafts require manual confirmation even when all recipients match trusted rules.

Downloads and sending use the same attachment bytes. A preview lasts 10 minutes; review again after changing the draft, account or saved rules. Closing Settings preserves unsaved edits within the current page session; save before refreshing or closing the application.

## Receipts and uncertainty

Receipts list addresses the SMTP server accepted and rejected. Acceptance confirms submission, not inbox delivery. A partially rejected message is never automatically resent.

A timeout, disconnect or interrupted application without a complete receipt produces an uncertain result. Check the mailbox first. Submitted drafts cannot be directly sent again; explicitly copy to a new draft when needed, then review and confirm. Copies have independent attachment copies.

Version checks prevent one window from overwriting another's changes. Your input remains after a conflict; continue editing or explicitly discard it to reopen the saved version.

## Trusted recipients per account

Save complete addresses or domains, one per line. Matching preserves address local-part case. Domains use lowercase/IDN normalization; `example.com` excludes `sub.example.com`. Display names cannot impersonate mailboxes; every group member and every Cc address is checked.

Approval is the default. Only saved rules with explicit opt-in and a match for every To/Cc address skip this plugin's `email_send` approval. Host permissions still apply. `email_reply` retains its approval flow. If global `sendApproval` is off, these rules do not add another gate.

Check matches tests current edits without sending mail or changing saved rules. When switching accounts, choose whether to save, discard or retain unsaved edits.

The profile field is `trustedRecipientsYaml`, keyed by account name:

```yaml
trustedRecipientsYaml: |
  work:
    skipApproval: true
    addresses:
      - colleague@example.com
    domains:
      - team.example.com
```

Renaming an account does not transfer old rules. Rule changes do not reconnect the mailbox.

## Global send confirmation

At the top of Settings → Email → Accounts, use “Confirm model-initiated sends.” It is on by default. Turning it off saves automatically and displays the scope of the change.

This is the global `sendApproval` setting and affects every account. With it off, model calls to `email_send` and `email_reply` (including reply-all and forward) skip the plugin's individual confirmation, including recipients outside the trusted list. Account trust rules only skip confirmation for `email_send` when every To/Cc recipient matches; they do not mean unrestricted sending.

Blocked addresses and domains still stop delivery before an SMTP connection. Host permissions still apply, and the Drafts tab still requires human review and explicit send confirmation. Keep global confirmation on and configure account trust rules to allow only selected recipients.

## Storage and limits

Drafts live at `DSH_HOME/data/dsh-email/drafts-v1.json`, with uploads under `draft-uploads`. Without DSH_HOME the default is `~/.dsh`. Profiles sharing DSH_HOME share drafts; accounts resolve against the current profile and the actual identity appears in review.

Open Email → Accounts → Draft limit to set the number of local drafts shared by all accounts (maxDrafts, a whole number from 1 to 300, default 50). Press Enter or leave the field to autosave. Every listed entry counts, including scheduled and sent drafts. Lowering the limit keeps existing drafts available to edit, send or delete. At or above the limit, raise it or remove unused entries before creating or copying drafts. The draft data file still has a separate 16 MiB limit.

Each draft allows up to 100 KiB of text and 10 attachments. Open Email → Accounts → Attachment size limit to choose 20, 25, 30, 35 or 40 MiB, or enter a custom value. The default is 20 MiB in total. SMTP drafts accept up to 40 MiB and AgentMail drafts up to 4 MiB, subject to your configured limit.

The draft limit counts the original attachments. Mail servers can also limit the entire encoded message, including headers, body and Base64-encoded attachments. A typical 40 MiB binary attachment occupies about 55 MiB after encoding.

File locks and atomic replacement protect concurrent processes. The plugin preserves corrupt storage and reports an error.

Deletion removes the local draft and plugin-uploaded copies, retaining original files and mailbox messages; the draft list also supports multi-select, select-all, and Shift-click range selection for batch deletion (drafts currently submitting or edited elsewhere are preserved and reported). The workbench supports both new drafts and threaded reply/reply-all/forward drafts (preserving `In-Reply-To`/`References` headers from Mailbox or `email_draft`), while `email_reply` remains available for direct tool-driven replies.

See [0.15.0 validation](validation/0.15.0.md) for tested and unverified environments.
