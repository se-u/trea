import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { TreasolDatabase, getSharedDatabase } from "./sqlite-db.js";

export interface FaucetResponse {
  success: boolean;
  walletAddress: string;
  solAirdropped: number;
  usdcCredited: number;
  solBalance: number;
  usdcBalance: number;
  txSignature: string;
  isLiveRpc: boolean;
  message: string;
}

export interface WalletBalance {
  walletAddress: string;
  solBalance: number;
  usdcBalance: number;
  isLiveRpc: boolean;
}

export class FaucetService {
  private connection: Connection;
  private db: TreasolDatabase;
  private usdcLedger: Map<string, number> = new Map();
  private simulatedSolLedger: Map<string, number> = new Map();

  constructor(
    rpcUrl: string = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    db?: TreasolDatabase
  ) {
    this.connection = new Connection(rpcUrl, {
      commitment: "confirmed",
      disableRetryOnRateLimit: true,
    });
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    this.db = db || (isTestEnv ? new TreasolDatabase(":memory:") : getSharedDatabase());
    for (const row of this.db.listBalances()) {
      this.usdcLedger.set(row.walletAddress, row.usdcBalance);
      this.simulatedSolLedger.set(row.walletAddress, row.simulatedSolBalance);
    }
  }

  private persistBalance(walletAddress: string): void {
    this.db.upsertBalance(
      walletAddress,
      this.usdcLedger.get(walletAddress) ?? 0,
      this.simulatedSolLedger.get(walletAddress) ?? 0
    );
  }

  async getBalance(walletAddress: string): Promise<WalletBalance> {
    const pubkey = new PublicKey(walletAddress);
    const usdc = this.usdcLedger.get(walletAddress) ?? 0;

    try {
      const lamports = await this.connection.getBalance(pubkey);
      const sol = lamports / LAMPORTS_PER_SOL;
      return {
        walletAddress,
        solBalance: Number(sol.toFixed(4)),
        usdcBalance: Number(usdc.toFixed(2)),
        isLiveRpc: true,
      };
    } catch {
      const sol = this.simulatedSolLedger.get(walletAddress) ?? 0;
      return {
        walletAddress,
        solBalance: Number(sol.toFixed(4)),
        usdcBalance: Number(usdc.toFixed(2)),
        isLiveRpc: false,
      };
    }
  }

  async requestFaucet(
    walletAddress: string,
    solAmount: number = 2.0,
    usdcAmount: number = 500.0
  ): Promise<FaucetResponse> {
    const pubkey = new PublicKey(walletAddress);
    let txSignature = "";
    let isLiveRpc = false;

    // 1. Attempt on-chain airdrop if local validator or devnet is running
    try {
      const lamports = Math.floor(solAmount * LAMPORTS_PER_SOL);
      const sig = await this.connection.requestAirdrop(pubkey, lamports);
      const latestBlockhash = await this.connection.getLatestBlockhash();
      await this.connection.confirmTransaction({
        signature: sig,
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
      });
      txSignature = sig;
      isLiveRpc = true;
    } catch {
      // Offline fallback: simulate a deterministic signature and credit simulated SOL
      txSignature = `sim_airdrop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const currentSimSol = this.simulatedSolLedger.get(walletAddress) ?? 0;
      this.simulatedSolLedger.set(walletAddress, currentSimSol + solAmount);
    }

    // 2. Credit USDC in ledger
    const currentUsdc = this.usdcLedger.get(walletAddress) ?? 0;
    const newUsdc = currentUsdc + usdcAmount;
    this.usdcLedger.set(walletAddress, newUsdc);
    this.persistBalance(walletAddress);

    // 3. Fetch latest balances
    const bal = await this.getBalance(walletAddress);

    return {
      success: true,
      walletAddress,
      solAirdropped: solAmount,
      usdcCredited: usdcAmount,
      solBalance: bal.solBalance,
      usdcBalance: bal.usdcBalance,
      txSignature,
      isLiveRpc,
      message: isLiveRpc
        ? `Successfully airdropped ${solAmount} SOL and credited ${usdcAmount} USDC on-chain`
        : `Successfully credited ${solAmount} SOL and ${usdcAmount} USDC (simulated faucet mode)`,
    };
  }

  adjustUsdcBalance(walletAddress: string, deltaUsd: number): number {
    const pubkey = new PublicKey(walletAddress);
    const addr = pubkey.toBase58();
    const current = this.usdcLedger.get(addr) ?? 0;
    const next = Math.max(0, Number((current + deltaUsd).toFixed(2)));
    this.usdcLedger.set(addr, next);
    this.persistBalance(addr);
    return next;
  }

  async seedWallets(walletAddresses: string[]): Promise<FaucetResponse[]> {
    const results: FaucetResponse[] = [];
    for (const addr of walletAddresses) {
      const res = await this.requestFaucet(addr, 5.0, 1000.0);
      results.push(res);
    }
    return results;
  }
}
