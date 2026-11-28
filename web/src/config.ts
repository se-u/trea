export const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://localhost:3001").replace(/\/+$/, "");
export const PROGRAM_ID = "AbnSM5AnHMmLEymv2KbEYWK8VVSZUouDnSVVpKhnLUWe";
export const NETWORK = "devnet";
export const SOLANA_RPC_URL = "https://api.devnet.solana.com";
export const SOLANA_EXPLORER_URL = `https://explorer.solana.com/address/${PROGRAM_ID}?cluster=devnet`;
export const DEVNET_SPL_MINTS = {
  USDC: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  dUSDC: "USDCoctVLVnvTXBEuP9s8hntucdJokbo17RwHuNXemT",
  dRAY: "DRay3aNHKdjZ4P4DoRnyxdKh6jBrf4HpjfDkQF7MFPpR",
  USDP: "USDPqRbLidFGufty2s3oizmDEKdqx7ePTqzDMbf5ZKM",
} as const;
