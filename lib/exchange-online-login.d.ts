import { fetchWithProxy } from './proxy.js';
type Config = {
    user: string;
    clientId?: string;
    proxy?: string;
    write?: boolean;
};
export declare class ExchangeOnlineLogin {
    private readonly directory;
    private readonly fetcher;
    private readonly refreshed;
    private readonly readFlow;
    private readonly writeFlow;
    constructor(directory: () => string, fetcher?: typeof fetchWithProxy);
    private createFlow;
    private file;
    private flow;
    cancel(name: string): void;
    dispose(): void;
    start(name: string, config: Config, current: () => Config | undefined): Promise<{
        url: string;
        expiresIn: number;
    }>;
    poll(name: string, config: Config): {
        status: "pending" | "ok";
        user?: string;
    };
    submit(name: string, config: Config, text: unknown): Promise<import("./loopback-oauth.js").PastedCallbackResult>;
    state(name: string, config: Config): 'none' | 'pending' | 'logged-in';
    private read;
    logout(name: string, config: Config): void;
    token(name: string, config: Config): Promise<string>;
    private refresh;
}
export {};
