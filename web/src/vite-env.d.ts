/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_POLLAR_PUBLISHABLE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
