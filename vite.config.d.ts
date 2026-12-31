export interface HostedBuildEnvResult {
    walletEnv?: 'prod' | 'dev';
    walletUrl?: string;
    connectServerUrl: string;
    dwnEndpoints?: string[];
}
/**
 * Validates hosted CI builds (`VITE_WALLET_ENV=prod|dev`) so missing,
 * malformed, `.pages.dev`, or cross-environment values fail the build
 * immediately instead of silently falling back to production defaults.
 */
export declare function validateHostedBuildEnv(env: Record<string, string | undefined>): HostedBuildEnvResult;
declare const _default: import("vite").UserConfigFnObject;
export default _default;
