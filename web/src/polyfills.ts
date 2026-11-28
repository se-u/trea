import { Buffer } from "buffer/";

declare global {
  interface Window {
    Buffer: typeof Buffer;
    global: typeof globalThis;
    process: { env: Record<string, string> };
  }
}

if (typeof window !== "undefined") {
  (window as any).Buffer = (window as any).Buffer || Buffer;
  (window as any).global = (window as any).global || window;
  (window as any).process = (window as any).process || { env: {} };
}

export { Buffer };
