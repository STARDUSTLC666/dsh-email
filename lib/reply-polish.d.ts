export type PolishReply = (text: string, signal?: AbortSignal) => Promise<string>;
export declare function polishText(input: unknown): string;
/** Optional host injection keeps headless and older hosts usable. No external fallback. */
export declare function installReplyPolish(ctx: any): PolishReply;
