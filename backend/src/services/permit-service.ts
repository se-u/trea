import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import * as anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import { TreasolDatabase, StoredSecurityRow, getSharedDatabase } from "./sqlite-db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IDL_PATH = path.resolve(__dirname, "../../../target/idl/strategy_permit.json");

export interface OnChainPermitInfo {
  exists: boolean;
  programId: string;
  pdaAddress: string;
  owner?: string;
  agent?: string;
  isActive?: boolean;
  revoked?: boolean;
  executionMode?: "ask" | "auto";
  maxSpendPerTradeUsd?: number;
  maxDailyBudgetUsd?: number;
  spentTodayUsd?: number;
  maxSlippageBps?: number;
  expiry?: string;
  explorerUrl: string;
}

type StoredSecurityRecord = StoredSecurityRow;

function todayUtcKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function clampSlippageBps(bps: number): number {
  if (!Number.isFinite(bps)) return 50;
  return Math.min(500, Math.max(5, Math.round(bps)));
}

function clampDailyLimitUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 200;
  return Math.min(100_000, Math.max(1, Number(usd.toFixed(2))));
}

export class PermitService {
  private connection: Connection;
  public programId: PublicKey;
  private idl: any;
  private masterWallet?: Keypair;
  private db: TreasolDatabase;
  private records = new Map<string, StoredSecurityRecord>();

  constructor(
    rpcUrl: string = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    db?: TreasolDatabase
  ) {
    this.connection = new Connection(rpcUrl, "confirmed");
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    this.db = db || (isTestEnv ? new TreasolDatabase(":memory:") : getSharedDatabase());

    if (fs.existsSync(IDL_PATH)) {
      this.idl = JSON.parse(fs.readFileSync(IDL_PATH, "utf-8"));
      this.programId = new PublicKey(this.idl.address);
    } else {
      this.programId = new PublicKey("AbnSM5AnHMmLEymv2KbEYWK8VVSZUouDnSVVpKhnLUWe");
    }

    const masterPath = path.join(os.homedir(), ".config", "solana", "id.json");
    if (fs.existsSync(masterPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(masterPath, "utf-8"));
        this.masterWallet = Keypair.fromSecretKey(Uint8Array.from(raw));
      } catch {}
    }

    this.loadFromDisk();
  }

  private loadFromDisk() {
    for (const item of this.db.listSecuritySettings()) {
      this.records.set(item.ownerAddress, item);
    }
  }

  private saveToDisk(record?: StoredSecurityRecord) {
    if (record) {
      this.db.upsertSecuritySetting(record);
      return;
    }
    for (const item of this.records.values()) {
      this.db.upsertSecuritySetting(item);
    }
  }

  private normalizeDailyReset(rec: StoredSecurityRecord): StoredSecurityRecord {
    const today = todayUtcKey();
    if (rec.spentDateKey !== today) {
      rec.spentDateKey = today;
      rec.spentTodayUsd = 0;
      this.saveToDisk(rec);
    }
    return rec;
  }

  getPda(ownerPubkey: PublicKey): [PublicKey, number] {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("permit"), ownerPubkey.toBuffer()],
      this.programId
    );
  }

  private getFallbackPda(walletAddress: string): PublicKey {
    try {
      const [pda] = this.getPda(new PublicKey(walletAddress));
      return pda;
    } catch {
      if (this.masterWallet) {
        return this.getPda(this.masterWallet.publicKey)[0];
      }
      return this.programId;
    }
  }

  checkTradeAllowance(
    ownerAddress: string,
    amountUsd: number,
    requestedSlippageBps?: number
  ): { allowed: boolean; effectiveSlippageBps: number; reason?: string } {
    const rec = this.records.get(ownerAddress);
    if (!rec || !rec.isActive) {
      return {
        allowed: true,
        effectiveSlippageBps: clampSlippageBps(requestedSlippageBps ?? 50),
      };
    }

    this.normalizeDailyReset(rec);
    const maxSlip = clampSlippageBps(rec.maxSlippageBps);
    if (requestedSlippageBps !== undefined && Number.isFinite(requestedSlippageBps) && requestedSlippageBps > maxSlip) {
      return {
        allowed: false,
        effectiveSlippageBps: maxSlip,
        reason: `Blocked by Security settings: requested slippage ${(requestedSlippageBps / 100).toFixed(2)}% exceeds your limit of ${(maxSlip / 100).toFixed(2)}%`,
      };
    }

    if (rec.spentTodayUsd + amountUsd > rec.maxDailyBudgetUsd) {
      return {
        allowed: false,
        effectiveSlippageBps: maxSlip,
        reason: `Blocked by Security settings: $${amountUsd.toFixed(2)} trade exceeds daily limit ($${rec.spentTodayUsd.toFixed(2)} / $${rec.maxDailyBudgetUsd.toFixed(2)} used today)`,
      };
    }

    return {
      allowed: true,
      effectiveSlippageBps: clampSlippageBps(requestedSlippageBps ?? maxSlip),
    };
  }

  recordSpendUsd(ownerAddress: string, amountUsd: number) {
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return;
    const rec = this.records.get(ownerAddress);
    if (!rec) return;
    this.normalizeDailyReset(rec);
    rec.spentTodayUsd = Number((rec.spentTodayUsd + amountUsd).toFixed(2));
    rec.updatedAt = new Date().toISOString();
    this.saveToDisk();
  }

  async getPermitStatus(walletAddress: string): Promise<OnChainPermitInfo> {
    const pdaAddress = this.getFallbackPda(walletAddress);
    const defaultExplorerUrl = `https://explorer.solana.com/address/${pdaAddress.toBase58()}?cluster=devnet`;

    const stored = this.records.get(walletAddress);
    if (stored) {
      this.normalizeDailyReset(stored);
      const hasPermitLifecycle = Boolean(
        stored.isActive || stored.isRevoked || stored.agentAddress || stored.txSignature
      );
      return {
        exists: hasPermitLifecycle,
        programId: this.programId.toBase58(),
        pdaAddress: stored.pdaAddress || pdaAddress.toBase58(),
        owner: stored.ownerAddress,
        agent: stored.agentAddress,
        isActive: stored.isActive,
        revoked: Boolean(stored.isRevoked),
        executionMode: stored.executionMode || "ask",
        maxSpendPerTradeUsd: stored.maxSpendPerTradeUsd,
        maxDailyBudgetUsd: stored.maxDailyBudgetUsd,
        spentTodayUsd: stored.spentTodayUsd,
        maxSlippageBps: stored.maxSlippageBps,
        explorerUrl: stored.explorerUrl || defaultExplorerUrl,
      };
    }

    try {
      const dummyWallet = new anchor.Wallet(Keypair.generate());
      const provider = new anchor.AnchorProvider(this.connection, dummyWallet, { commitment: "confirmed" });
      const program: any = new anchor.Program(this.idl, provider);

      const account: any = await program.account.permitState.fetch(pdaAddress);
      return {
        exists: true,
        programId: this.programId.toBase58(),
        pdaAddress: pdaAddress.toBase58(),
        owner: account.owner.toBase58(),
        agent: account.agent.toBase58(),
        isActive: account.isActive,
        executionMode: "ask",
        maxSpendPerTradeUsd: account.maxSpendPerTrade.toNumber() / 1_000_000,
        maxDailyBudgetUsd: account.maxDailyBudget.toNumber() / 1_000_000,
        spentTodayUsd: account.spentToday.toNumber() / 1_000_000,
        maxSlippageBps: account.maxSlippageBps,
        expiry: new Date(account.expiry.toNumber() * 1000).toISOString(),
        explorerUrl: defaultExplorerUrl,
      };
    } catch {
      return {
        exists: false,
        programId: this.programId.toBase58(),
        pdaAddress: pdaAddress.toBase58(),
        executionMode: "ask",
        explorerUrl: defaultExplorerUrl,
      };
    }
  }

  getExecutionMode(ownerAddress: string): "ask" | "auto" {
    if (!ownerAddress) return "ask";
    return this.records.get(ownerAddress)?.executionMode === "auto" ? "auto" : "ask";
  }

  setExecutionMode(ownerAddress: string, mode: "ask" | "auto"): { executionMode: "ask" | "auto" } {
    const cleanMode: "ask" | "auto" = mode === "auto" ? "auto" : "ask";
    if (!ownerAddress) {
      return { executionMode: cleanMode };
    }
    const existing = this.records.get(ownerAddress);
    const next: StoredSecurityRecord = existing
      ? {
          ...this.normalizeDailyReset(existing),
          executionMode: cleanMode,
          updatedAt: new Date().toISOString(),
        }
      : {
          ownerAddress,
          pdaAddress: this.getFallbackPda(ownerAddress).toBase58(),
          isActive: false,
          isRevoked: false,
          executionMode: cleanMode,
          maxSpendPerTradeUsd: 200,
          maxDailyBudgetUsd: 200,
          spentTodayUsd: 0,
          spentDateKey: todayUtcKey(),
          maxSlippageBps: 50,
          explorerUrl: `https://explorer.solana.com/address/${this.getFallbackPda(ownerAddress).toBase58()}?cluster=devnet`,
          updatedAt: new Date().toISOString(),
        };
    this.records.set(ownerAddress, next);
    this.saveToDisk(next);
    return { executionMode: cleanMode };
  }

  async grantPermit(
    ownerAddress: string,
    maxSpendUsd?: number,
    dailyBudgetUsd: number = 200,
    slippageBps: number = 50,
    agentPublicKey?: string
  ) {
    const cleanDaily = clampDailyLimitUsd(dailyBudgetUsd);
    const cleanSlippage = clampSlippageBps(slippageBps);
    const cleanMaxSpend = Math.min(cleanDaily, Math.max(1, Number(maxSpendUsd || cleanDaily)));
    const existing = ownerAddress ? this.records.get(ownerAddress) : undefined;
    const prevSpent = existing ? this.normalizeDailyReset(existing).spentTodayUsd : 0;

    let pdaBase58 = this.masterWallet
      ? this.getPda(this.masterWallet.publicKey)[0].toBase58()
      : this.getFallbackPda(ownerAddress || this.programId.toBase58()).toBase58();
    let txSignature: string | undefined = existing?.txSignature;
    let explorerUrl = existing?.explorerUrl || `https://explorer.solana.com/address/${pdaBase58}?cluster=devnet`;
    const agentAddr = agentPublicKey || existing?.agentAddress || Keypair.generate().publicKey.toBase58();

    if (this.masterWallet && this.idl) {
      try {
        const signer = this.masterWallet;
        const [pdaAddress] = this.getPda(signer.publicKey);
        pdaBase58 = pdaAddress.toBase58();
        const provider = new anchor.AnchorProvider(this.connection, new anchor.Wallet(signer), { commitment: "confirmed" });
        const program: any = new anchor.Program(this.idl, provider);

        const existingOnChain = await this.connection.getAccountInfo(pdaAddress).catch(() => null);
        if (!existingOnChain) {
          const delegatedAgentPubkey = new PublicKey(agentAddr);
          const tx = await program.methods
            .createPermit(
              delegatedAgentPubkey,
              new anchor.BN(Math.round(cleanMaxSpend * 1_000_000)),
              new anchor.BN(Math.round(cleanDaily * 1_000_000)),
              cleanSlippage,
              new anchor.BN(86400 * 7)
            )
            .accounts({
              permit: pdaAddress,
              owner: signer.publicKey,
              systemProgram: SystemProgram.programId,
            })
            .signers([signer])
            .rpc();
          txSignature = tx;
          explorerUrl = `https://explorer.solana.com/tx/${tx}?cluster=devnet`;
        } else {
          explorerUrl = `https://explorer.solana.com/address/${pdaBase58}?cluster=devnet`;
        }
      } catch {
        // Continue persisting user security limits even when Devnet RPC/master PDA already initialized
      }
    }

    if (ownerAddress) {
      this.records.set(ownerAddress, {
        ownerAddress,
        agentAddress: agentAddr,
        pdaAddress: pdaBase58,
        isActive: true,
        isRevoked: false,
        executionMode: existing?.executionMode || "ask",
        maxSpendPerTradeUsd: cleanMaxSpend,
        maxDailyBudgetUsd: cleanDaily,
        spentTodayUsd: prevSpent,
        spentDateKey: todayUtcKey(),
        maxSlippageBps: cleanSlippage,
        txSignature,
        explorerUrl,
        updatedAt: new Date().toISOString(),
      });
      this.saveToDisk();
    }

    return {
      success: true,
      txSignature,
      pdaAddress: pdaBase58,
      owner: ownerAddress || pdaBase58,
      agent: agentAddr,
      isActive: true,
      executionMode: existing?.executionMode || "ask",
      maxSpendPerTradeUsd: cleanMaxSpend,
      maxDailyBudgetUsd: cleanDaily,
      spentTodayUsd: prevSpent,
      maxSlippageBps: cleanSlippage,
      explorerUrl,
    };
  }

  async revokePermit(ownerAddress: string) {
    const existing = ownerAddress ? this.records.get(ownerAddress) : undefined;
    let pdaBase58 = existing?.pdaAddress || this.getFallbackPda(ownerAddress || this.programId.toBase58()).toBase58();
    let txSignature: string | undefined;
    let explorerUrl = existing?.explorerUrl || `https://explorer.solana.com/address/${pdaBase58}?cluster=devnet`;

    if (this.masterWallet && this.idl) {
      try {
        const signer = this.masterWallet;
        const [pdaAddress] = this.getPda(signer.publicKey);
        pdaBase58 = pdaAddress.toBase58();
        const provider = new anchor.AnchorProvider(this.connection, new anchor.Wallet(signer), { commitment: "confirmed" });
        const program: any = new anchor.Program(this.idl, provider);

        const account: any = await program.account.permitState.fetch(pdaAddress).catch(() => null);
        if (account?.isActive) {
          const tx = await program.methods
            .revokePermit()
            .accounts({
              permit: pdaAddress,
              owner: signer.publicKey,
            })
            .signers([signer])
            .rpc();
          txSignature = tx;
          explorerUrl = `https://explorer.solana.com/tx/${tx}?cluster=devnet`;
        }
      } catch {
        // Ignore on-chain revoke error if PDA already inactive or uninitialized
      }
    }

    if (ownerAddress) {
      const next: StoredSecurityRecord = existing
        ? {
            ...this.normalizeDailyReset(existing),
            isActive: false,
            isRevoked: true,
            explorerUrl,
            updatedAt: new Date().toISOString(),
          }
        : {
            ownerAddress,
            pdaAddress: pdaBase58,
            isActive: false,
            isRevoked: true,
            executionMode: "ask",
            maxSpendPerTradeUsd: 200,
            maxDailyBudgetUsd: 200,
            spentTodayUsd: 0,
            spentDateKey: todayUtcKey(),
            maxSlippageBps: 50,
            explorerUrl,
            updatedAt: new Date().toISOString(),
          };
      this.records.set(ownerAddress, next);
      this.saveToDisk();
    }

    return {
      success: true,
      txSignature,
      pdaAddress: pdaBase58,
      isActive: false,
      explorerUrl,
    };
  }
}
