/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_PRODUCT_THEME?: string;
  readonly VITE_WALLET_URL?: string;
  readonly VITE_WALLET_ENV?: string;
  readonly VITE_DWN_ENDPOINTS?: string;
  readonly VITE_CONNECT_SERVER_URL?: string;
  readonly VITE_MINT_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
