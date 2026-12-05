# On-premises Exchange (EWS)

[中文](EXCHANGE.md) · [Usage](USAGE.en.md)

Self-hosted Exchange Server often has IMAP and POP3 turned off while Outlook on the web (OWA) works. An "Exchange (on-premises, EWS)" account sends and receives through Exchange Web Services (EWS) on the OWA server and signs in with your Windows domain password. Your administrator does not need to enable IMAP or SMTP.

## Scope

- Exchange Server 2013 SP1 or later, including 2016, 2019 and Subscription Edition.
- Do not use this EWS account type for Microsoft 365 (Exchange Online). On this test branch, choose [Microsoft 365 (Graph preview)](EXCHANGE-ONLINE-GRAPH.md) to test Graph, or use the unchanged **Outlook** option. Microsoft is turning off EWS in Exchange Online for third-party apps; Outlook accounts use IMAP/SMTP with OAuth. Addresses such as `office365.com` and `outlook.com` are refused.
- The server must accept NTLM (Windows Integrated Authentication) or Basic authentication enabled by the administrator. Servers that accept only Kerberos, smart cards or ADFS forms sign-in cannot be used.

## Add the account

1. Open Settings → Email → Mail accounts, add an account and choose "Exchange (on-premises, EWS)" as the provider.
2. Email address: your work address, for example `zhang@corp.example`.
3. Exchange server address: the OWA address or the server name, for example `mail.corp.example` or `https://mail.corp.example/owa/`. It becomes `https://mail.corp.example/EWS/Exchange.asmx`; an address that ends in `.asmx` is used as entered.
4. Windows sign-in name (optional): leave it blank to sign in with the email address. If that fails, enter `DOMAIN\user` (such as `CORP\zhang`) or your UPN, the account you use on your work computer.
5. Domain password: your Windows password.
6. Click Test connection. On success it shows the number of messages and unread messages in the inbox.

The Exchange sign-in method under Advanced settings defaults to automatic: NTLM when the server offers it, otherwise Basic over https. Change it to Basic only when your administrator enabled Basic and NTLM does not work.

## Configuration file

Exchange accounts go in `accounts` (or the `accountsYaml` the settings page writes):

```yaml
- id: tool-email
  config:
    accounts:
      corp:
        provider: exchange
        user: zhang@corp.example
        authUser: CORP\zhang      # optional; defaults to user
        password: domain-password # prefer entering it in the settings page
        ewsUrl: mail.corp.example
        ewsAuth: auto             # auto | ntlm | basic
    defaultAccount: corp
```

| Field | Default | Meaning |
|---|---|---|
| `ewsUrl` | required | Server name, OWA address or full EWS URL. https only (except this computer); must not contain a user name or password |
| `ewsAuth` | `auto` | `auto` uses NTLM when the server offers it, otherwise Basic; `ntlm` or `basic` fixes one |
| `authUser` | = `user` | Windows sign-in name: `DOMAIN\user` or a UPN |
| `password` / `authPassword` | required | Domain password; `authPassword` wins when both are set |
| `proxy` | none | Same as other accounts; see [Proxy](USAGE.en.md#proxy) |

`saveSent`, `sentFolder`, `imap`, `smtp` and `pop3` do not apply to Exchange accounts: Exchange files sent mail in Sent Items. If `serverPresets` already has a preset named `exchange`, accounts without `ewsUrl` keep using that preset over IMAP/SMTP; give new presets another name.

## What works

- Inbox, Sent and other mail folders; calendars, contacts and other non-mail folders are left out. A `/` in a folder name is shown as a full-width `／`.
- Lists are newest first by received time, paged, with exact counts; filter by unread and date range.
- Exchange searches subject, sender name and sender address (colleagues included); when those find nothing, the bodies of the newest `bodySearchLimit` messages (30 by default).
- Reading (marks the message read by default, without sending a read receipt), attachment downloads and inline images.
- Read/unread, star (the Exchange flag) and moving to another folder. `Trash`, `Sent` and `Junk` name Deleted Items, Sent Items and Junk Email. Exchange gives a moved message a new uid; `email_mark` returns it.
- Sending, replies, forwards, drafts and scheduled sending. The MIME is the same as for SMTP accounts, submitted through EWS; Exchange saves it in Sent Items. Recipient deny rules and send approval apply as usual.
- New-mail alerts (`email_watch` and the web pop-up).
- The workbench delete button: after a review step it moves mail to Deleted Items, with an undo for 5 minutes.

Folder management (create, rename, delete, empty) supports IMAP accounts only for now. Calendars, contacts and meeting requests are not handled.

## Security

- Only the configured address is contacted. A redirect is not followed; the error names its target so you can enter the final EWS address.
- The server certificate is checked against the system certificate store; install a company root certificate there first.
- NTLMv2 includes the message integrity code (MIC) and TLS channel binding, so it works with Extended Protection (on by default since Exchange 2019 CU14).
- Basic authentication is used only with https addresses.
- After Exchange refuses the password, sign-in pauses for 5 minutes so that background mail checks cannot lock the domain account. Changing the password or clicking Test connection retries at once.
- If the connection drops after a send request left, the message is not resent automatically; you are asked to check Sent Items first.
- Before sending, the company's message size limit from Exchange's MailTips configuration is checked, and an oversized message is not uploaded. When Exchange throttles, requests pause for the time it asks.

## Troubleshooting

| Message | What to do |
|---|---|
| Sign-in rejected (HTTP 401) | Check the password. When signing in with the email address fails, the message names the server's domain; enter the Windows sign-in name as `DOMAIN\user` or a UPN. If the password is right, check whether antivirus or a proxy decrypts HTTPS |
| Connecting through the proxy failed | A system proxy (such as `HTTPS_PROXY`) usually cannot reach a company network: choose the direct connection under the account's Advanced settings, or add the server to `NO_PROXY` |
| Could not reach the Exchange server | Check the server address; an intranet server needs the company network or VPN |
| EWS access denied (HTTP 403) | EWS may be disabled for your mailbox (`Set-CASMailbox -EwsEnabled`) |
| EWS not found (HTTP 404) | Check the server address; it is usually `https://mail-server/EWS/Exchange.asmx` |
| Redirected | Enter the redirect target from the message, or ask your administrator for the EWS address |
| Certificate not trusted | The address must match the name on the certificate; install company root certificates in the system store |
| Kerberos required | Ask your administrator to enable NTLM for EWS |
| Exchange asked clients to pause | Exchange is throttling; retry after the number of seconds shown |
| The message exceeds the size Exchange allows | Company limits are often 10 MB, and attachments grow by about a third when encoded; reduce them. Nothing was sent |

## Validation

Everything above was tested against a local mock EWS server, and the NTLMv2 computation matches the MS-NLMP test vectors; an independent review also compared it byte for byte with Windows' own NTLM. It has **not yet been checked against a real Exchange server**; see the [validation notes](validation/1.2.0-exchange-ews.md). Please report problems in [issues](https://github.com/STARDUSTLC666/dsh-email/issues) with your Exchange version and the message shown, without passwords.
