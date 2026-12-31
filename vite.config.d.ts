export interface HostedBuildEnvOptions {
    /** Require an explicit recognized `VITE_WALLET_ENV` (true for CI production builds). */
    requireHostedEnv?: boolean;
}
export interface HostedBuildEnvResult {
    walletEnv?: 'prod' | 'dev';
    walletUrl?: string;
    connectServerUrl: string;
    dwnEndpoints?: string[];
}
/**
 * Validates hosted CI builds (`VITE_WALLET_ENV=prod|production|dev`) against
 * exact expected origins, `/connect` relay URLs, and DWN endpoint sets so
 * missing, misspelled, `.pages.dev`, or cross-environment values fail the
 * build immediately instead of silently falling back to production defaults.
 *
 * Unconfigured local `vite dev` / `vite build` runs (where `requireHostedEnv`
 * is false and `VITE_WALLET_ENV` is unset) retain the default local fallback.
 */
export declare function validateHostedBuildEnv(env: Record<string, string | undefined>, options?: HostedBuildEnvOptions): HostedBuildEnvResult;
export declare function isHostedBuildEnvironment(env: Record<string, string | undefined>): boolean;
declare const _default: import("vite").UserConfigFnObject;
export default _default;
