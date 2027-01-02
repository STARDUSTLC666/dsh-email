import type { INetworkModule, NetworkRequestOptions, NetworkResponse } from '@azure/msal-node'
import type { MicrosoftBrowserAccount } from './microsoft-browser-oauth.js'
import { createOAuthFetcher, oauthNetworkContext, type OAuthHttpDependencies } from './network.js'
import { readBoundedText } from './loopback-oauth.js'
import { graphScopes } from './exchange-online-graph.js'

const authority = 'https://login.microsoftonline.com/organizations'
const tokenPath = authority + '/oauth2/v2.0/token'
type Authorization = { state: string; challenge: string; redirect: string }
type Grant = { code: string; redirect: string; verifier: string } | { refresh: string }

/** One public client per grant. Never share MSAL's in-memory cache between
 * mailboxes or permission levels. Egress goes through the host's proxy policy. */
export async function graphMsal(
  name: string, cfg: MicrosoftBrowserAccount, write: boolean, proxyFetch?: OAuthHttpDependencies['proxyFetch'],
) {
  const { PublicClientApplication } = await import('@azure/msal-node')
  const fetcher = createOAuthFetcher({ proxyFetch })
  const scopes = graphScopes(write).split(' ')
  let wire: Record<string, unknown> | undefined
  let issued = false
  const networkClient: INetworkModule = {
    // MSAL includes metadata for the public Microsoft cloud. This provider
    // accepts only that authority, never an account-supplied discovery URL.
    async sendGetRequestAsync() { throw new Error('Unexpected authority discovery') },
    async sendPostRequestAsync<T>(url: string, options?: NetworkRequestOptions): Promise<NetworkResponse<T>> {
      const target = new URL(url)
      if (issued || target.origin + target.pathname !== tokenPath || target.username || target.password || !options?.body) {
        throw new Error('Unexpected Microsoft token request')
      }
      issued = true
      const res = await fetcher(oauthNetworkContext(name, cfg), target.href, {
        method: 'POST', headers: options.headers, body: options.body, redirect: 'error', signal: AbortSignal.timeout(15000),
      }, cfg.proxy)
      const body: unknown = JSON.parse(await readBoundedText(res, 65536))
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid Microsoft response')
      if (res.status === 200) wire = body as Record<string, unknown>
      return { status: res.status, headers: Object.fromEntries(res.headers), body: body as T }
    },
  }
  const app = new PublicClientApplication({
    auth: { clientId: cfg.clientId!.trim().toLowerCase(), authority, knownAuthorities: ['login.microsoftonline.com'] },
    system: { networkClient },
  })
  return {
    authorize: async ({ state, challenge, redirect }: Authorization) => {
      const url = await app.getAuthCodeUrl({
        scopes, state, redirectUri: redirect, codeChallenge: challenge, codeChallengeMethod: 'S256', loginHint: cfg.user.trim(),
      })
      const dest = new URL(url)
      if (dest.origin + dest.pathname !== authority + '/oauth2/v2.0/authorize') throw new Error('Unexpected authorization endpoint')
      return url
    },
    async acquire(grant: Grant) {
      const result = 'refresh' in grant
        ? await app.acquireTokenByRefreshToken({ scopes, refreshToken: grant.refresh })
        : await app.acquireTokenByCode({ scopes, code: grant.code, redirectUri: grant.redirect, codeVerifier: grant.verifier })
      // Preserve the existing protected v1 document for cross-version upgrades.
      // Only consume the rotation value from the same successful MSAL exchange.
      if (!result?.accessToken || result.accessToken !== wire?.access_token) throw new Error('Microsoft did not authorize this mailbox')
      return { access_token: result.accessToken, refresh_token: wire.refresh_token, scope: wire.scope, expires_in: wire.expires_in }
    },
  }
}
