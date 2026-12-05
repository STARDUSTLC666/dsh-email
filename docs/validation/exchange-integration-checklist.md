# Exchange dual-transport integration checklist

This temporary branch starts at EWS draft PR #74 (f1a83aa). It is not a release, and Graph is not present until its patch has been applied and verified.

## Before sharing a combined candidate

- Restore or rebuild the Microsoft 365 Graph change separately. Do not include the unregistered EWS prototype.
- Verify provider dispatch, saving and reloading account settings, account switching, Graph token isolation, and the existing Gmail/Outlook paths.
- Build and run the full suite on the combined commit. Install its exact tarball into an isolated DSH profile and record its SHA-256. Confirm both setup cards appear and persist after restart.

## Real-server verification

- Self-hosted: use only an authorized Exchange test mailbox and its HTTPS EWS URL.
- Microsoft-hosted: use an authorized work/school Exchange Online mailbox, an approved Entra app, and a second test mailbox.
- For each eligible transport, test the connection, list the Inbox, read a known message, retrieve a small attachment, send a unique message once, verify delivery and Sent Items, then move a disposable message to Deleted Items. Verify undo where supported.
- On Graph, verify read-only authorization first. Confirm sending and mailbox changes remain unavailable until the user explicitly enables write access and reauthorizes.
- Keep passwords, tokens, callback URLs and personal mail data out of screenshots and reports. Record the transport, exact commit/hash, DSH version, and pass/fail. Passing one transport is not evidence for the other.
