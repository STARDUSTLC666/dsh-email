# Microsoft 365 Exchange Online (Graph preview)

In Settings / Email, choose Microsoft 365 (Graph preview) for a work or school mailbox in the Microsoft public cloud. Legacy Outlook IMAP/SMTP is unchanged, and self-hosted EWS is a separate proposal.

Use an organization-approved Microsoft Entra public desktop application with the Mobile and desktop applications redirect URI http://localhost. Enter its Application (client) ID and your Exchange Online mailbox address. Do not enter a password or app secret.

Read-only sign-in requests User.Read, Mail.Read and offline_access. Enable sending and modifying mail explicitly and sign in again for Mail.ReadWrite and Mail.Send. The mailbox address and Inbox are verified before credentials are stored.

The preview covers listing, reading, small attachments, recent-header search (up to 100 messages), marking, moving and new outgoing mail. HTTP 202 means submitted, not delivered. Check Sent Items before retrying an unconfirmed submit. Threaded replies, watch, folder mutations, shared mailboxes, sovereign clouds, large attachments and inline images are not supported.

No real Exchange Online mailbox has been tested. Before sharing widely, validate sign-in, listing, read/download, draft approval and send/receipt, and move with authorized test mailboxes. Test EWS separately.
