import type { ResolvedEmailConfig } from './config.js';
import { type NetworkInput, type OAuthHttpDependencies } from './network.js';
type Config = {
    user: string;
    clientId?: string;
    proxy?: string;
    network?: NetworkInput;
    write?: boolean;
};
export declare class ExchangeOnlineLogin {
    private readonly directory;
    private readonly proxyFetch?;
    private readonly refreshed;
    private readonly readFlow;
    private readonly writeFlow;
    constructor(directory: () => string, proxyFetch?: OAuthHttpDependencies['proxyFetch']);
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
export declare const graphLogin: ExchangeOnlineLogin;
export declare const graphAuth: (cfg: ResolvedEmailConfig) => {
    user: string;
    clientId: string | undefined;
    proxy: string | undefined;
    network: NetworkInput;
    write: boolean | undefined;
};
export {};
