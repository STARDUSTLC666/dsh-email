/** Keep DSH in charge of transport. In particular a lost write response must
 * never be retried by the SDK, even if the server supplied Retry-After. */
export declare function graphRequest(path: string, query: Record<string, string>, method: 'GET' | 'PATCH' | 'POST', headers: Record<string, string>, body: string | undefined, signal: AbortSignal, transport: (url: URL, init: RequestInit) => Promise<Response>): Promise<Response>;
