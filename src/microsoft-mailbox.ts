import { ImapFlow } from 'imapflow'
import { OUTLOOK_IMAP_HOST } from './config.js'
import { mailTlsOptions } from './mail-tls.js'
import { imapNetwork, oauthNetworkContext, type NetworkContext } from './network.js'

const exchangePermissions = ['IMAP.AccessAsUser.All', 'SMTP.Send']
export const OAUTH2_SCOPES = ['offline_access', ...exchangePermissions.map(permission => 'https://outlook.office.com/' + permission)]
export const OAUTH2_SCOPE_TEXT = OAUTH2_SCOPES.join(' ')

/** Verify delegated access to this mailbox, including aliases and shared mailboxes, without opening a folder. */
export async function verifyMicrosoftMailbox(user: string, accessToken: string, proxy?: string, scope?: unknown, context: NetworkContext = oauthNetworkContext(user, { proxy })): Promise<void> {
  if (!user.trim() || !accessToken) throw new Error('缺少邮箱或授权令牌 / Missing mailbox or access token')
  // OAuth permits omitting an unchanged scope. An explicit grant must include both requested Exchange permissions.
  if (scope !== undefined) {
    const grants = typeof scope === 'string' ? scope.toLowerCase().split(/\s+/) : []
    const granted = (permission: string) => grants.some(value =>
      value === permission || value === 'https://outlook.office.com/' + permission || value === 'https://outlook.office365.com/' + permission)
    if (!exchangePermissions.every(permission => granted(permission.toLowerCase()))) {
      throw new Error('未获得 Outlook 收信和发信权限，请核对应用授权 / Outlook IMAP and SMTP permissions were not granted')
    }
  }
  const selected = await imapNetwork.selectRoute(context, { protocol: 'imap', host: OUTLOOK_IMAP_HOST, port: 993, secure: true })
  const proxyUrl = selected.route === 'proxy' ? selected.proxyUrl?.replace(/^socks5h:/i, 'socks5:') : undefined
  const client = new ImapFlow({
    host: OUTLOOK_IMAP_HOST, port: 993, secure: true, verifyOnly: true,
    auth: { user: user.trim(), accessToken }, logger: false, logRaw: false,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 15000,
    tls: { ...mailTlsOptions(), rejectUnauthorized: true, servername: OUTLOOK_IMAP_HOST },
    ...(proxyUrl ? { proxy: proxyUrl } : {}),
  })
  client.on('error', () => { /* connect() reports the session error to the caller. */ })
  try {
    await client.connect()
    if (!client.authenticated) throw new Error('Mailbox authentication did not complete')
  } catch {
    throw new Error('无法确认此授权可访问目标 Outlook 邮箱。请核对邮箱、IMAP 权限和网络后重新登录 / Could not verify access to this Outlook mailbox. Check the mailbox, IMAP access and connection, then sign in again.')
  } finally {
    client.close()
  }
}
