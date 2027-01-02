import type { Middleware } from '@microsoft/microsoft-graph-client'

/** Keep DSH in charge of transport. In particular a lost write response must
 * never be retried by the SDK, even if the server supplied Retry-After. */
export async function graphRequest(
  path: string, query: Record<string, string>,
  method: 'GET' | 'PATCH' | 'POST', headers: Record<string, string>,
  body: string | undefined, signal: AbortSignal,
  transport: (url: URL, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  signal.throwIfAborted()
  const { Client, ResponseType } = await import('@microsoft/microsoft-graph-client')
  let sent = false
  const middleware: Middleware = {
    async execute(ctx) {
      const url = new URL(String(ctx.request))
      if (sent || url.origin !== 'https://graph.microsoft.com' || url.username || url.password ||
          !/^\/v1\.0\/me(?:\/|$)/.test(url.pathname) || ctx.options?.method !== method) {
        throw new Error('Invalid Microsoft Graph request')
      }
      signal.throwIfAborted()
      sent = true
      ctx.response = await transport(url, {
        method, headers: ctx.options.headers, signal, redirect: 'error',
        ...(body === undefined ? {} : { body: ctx.options.body }),
      })
    },
  }
  const request = Client.initWithMiddleware({ middleware }).api(path).version('v1.0')
    .headers(headers).query(query).responseType(ResponseType.RAW)
  if (method === 'POST') return request.post(body)
  if (method === 'PATCH') return request.patch(body)
  return request.get()
}
