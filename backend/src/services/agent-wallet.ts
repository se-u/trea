import fs from "fs";
import path from "path";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { TreasolDatabase, getSharedDatabase } from "./sqlite-db.js";

interface StoredAgentWalletRecord {
  ownerAddress: string;
  agentPublicKey: string;
  secretKeyBase58: string;
  createdAt: string;
  label?: string;
  shortTag?: string;
  isActive?: boolean;
}

export interface AgentWalletSummary {
  ownerAddress: string;
  agentAddress: string;
  label: string;
  shortTag: string;
  isActive: boolean;
  isNew: boolean;
  createdAt: string;
}

/**
 * Manages one or more dedicated embedded Solana Keypairs (W1, W2, ...) per
 * connected user wallet. Keeps the user's main wallet private key untouched
 * while enabling autonomous MCP and AI trading execution.
 */
export class AgentWalletService {
  private storagePath?: string;
  private db?: TreasolDatabase;
  private walletsByOwner: Map<string, StoredAgentWalletRecord[]> = new Map();

  constructor(storagePathOrDb?: string | TreasolDatabase) {
    if (typeof storagePathOrDb === "string") {
      this.storagePath = storagePathOrDb;
    } else if (storagePathOrDb) {
      this.db = storagePathOrDb;
    } else {
      const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
      this.db = isTestEnv ? new TreasolDatabase(":memory:") : getSharedDatabase();
    }
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    if (this.db) {
      for (const entry of this.db.listAgentWallets()) {
        const list = this.walletsByOwner.get(entry.ownerAddress) || [];
        list.push(entry);
        this.walletsByOwner.set(entry.ownerAddress, list);
      }
      return;
    }
    if (!this.storagePath || !fs.existsSync(this.storagePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.storagePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry?.ownerAddress && entry?.agentPublicKey && entry?.secretKeyBase58) {
            const list = this.walletsByOwner.get(entry.ownerAddress) || [];
            const idx = list.length + 1;
            list.push({
              ...entry,
              label: entry.label || `Wallet ${idx}`,
              shortTag: entry.shortTag || `W${idx}`,
              isActive: entry.isActive ?? idx === 1,
            });
            this.walletsByOwner.set(entry.ownerAddress, list);
          }
        }
      }
    } catch {
      // Start clean if storage file is corrupted
    }
  }

  private saveToStorage(): void {
    if (this.db) {
      for (const list of this.walletsByOwner.values()) {
        for (const row of list) {
          this.db.upsertAgentWallet({
            ownerAddress: row.ownerAddress,
            agentPublicKey: row.agentPublicKey,
            secretKeyBase58: row.secretKeyBase58,
            label: row.label || "Wallet 1",
            shortTag: row.shortTag || "W1",
            isActive: Boolean(row.isActive),
            createdAt: row.createdAt,
          });
        }
      }
      return;
    }
    if (!this.storagePath) return;
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload: StoredAgentWalletRecord[] = [];
    for (const list of this.walletsByOwner.values()) {
      payload.push(...list);
    }
    const tmpPath = `${this.storagePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.storagePath);
  }

  private validateOwnerAddress(ownerAddress: string): string {
    const pubkey = new PublicKey(ownerAddress);
    return pubkey.toBase58();
  }

  private toSummary(record: StoredAgentWalletRecord, isNew: boolean): AgentWalletSummary {
    return {
      ownerAddress: record.ownerAddress,
      agentAddress: record.agentPublicKey,
      label: record.label || "Wallet 1",
      shortTag: record.shortTag || "W1",
      isActive: Boolean(record.isActive),
      isNew,
      createdAt: record.createdAt,
    };
  }

  private getActiveRecord(normalizedOwner: string): StoredAgentWalletRecord | undefined {
    const list = this.walletsByOwner.get(normalizedOwner);
    if (!list || list.length === 0) return undefined;
    return list.find((w) => w.isActive) || list[0];
  }

  /**
   * Returns the active embedded wallet for the owner, or creates Wallet 1 (W1) if none exists.
   * Never returns secret key material.
   */
  getOrCreateAgentWallet(ownerAddress: string): AgentWalletSummary {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const existing = this.getActiveRecord(normalizedOwner);

    if (existing) {
      return this.toSummary(existing, false);
    }

    return this.createAdditionalWallet(normalizedOwner);
  }

  /**
   * Generates a new additional embedded wallet (W1, W2, W3...) for the user and marks it active.
   */
  createAdditionalWallet(ownerAddress: string): AgentWalletSummary {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const list = this.walletsByOwner.get(normalizedOwner) || [];
    const nextIdx = list.length + 1;

    for (const item of list) {
      item.isActive = false;
    }

    const keypair = Keypair.generate();
    const record: StoredAgentWalletRecord = {
      ownerAddress: normalizedOwner,
      agentPublicKey: keypair.publicKey.toBase58(),
      secretKeyBase58: bs58.encode(keypair.secretKey),
      createdAt: new Date().toISOString(),
      label: `Wallet ${nextIdx}`,
      shortTag: `W${nextIdx}`,
      isActive: true,
    };

    list.push(record);
    this.walletsByOwner.set(normalizedOwner, list);
    this.saveToStorage();

    return this.toSummary(record, true);
  }

  listWalletsForOwner(ownerAddress: string): AgentWalletSummary[] {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const list = this.walletsByOwner.get(normalizedOwner);
    if (!list || list.length === 0) {
      return [this.getOrCreateAgentWallet(normalizedOwner)];
    }
    return list.map((r) => this.toSummary(r, false));
  }

  selectActiveWallet(ownerAddress: string, agentAddress: string): AgentWalletSummary {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const list = this.walletsByOwner.get(normalizedOwner) || [];
    const target = list.find((w) => w.agentPublicKey === agentAddress);
    if (!target) {
      throw new Error(`Wallet ${agentAddress} not found for owner`);
    }
    for (const item of list) {
      item.isActive = item.agentPublicKey === agentAddress;
    }
    this.saveToStorage();
    return this.toSummary(target, false);
  }

  renameWallet(ownerAddress: string, agentAddress: string, newLabel: string): AgentWalletSummary {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const trimmed = String(newLabel || "").trim().slice(0, 32);
    if (!trimmed) {
      throw new Error("Wallet name cannot be empty");
    }
    const list = this.walletsByOwner.get(normalizedOwner) || [];
    const target = list.find((w) => w.agentPublicKey === agentAddress);
    if (!target) {
      throw new Error(`Wallet ${agentAddress} not found for owner`);
    }
    target.label = trimmed;
    this.saveToStorage();
    return this.toSummary(target, false);
  }

  deleteWallet(
    ownerAddress: string,
    agentAddress: string
  ): { deletedAddress: string; activeWallet: AgentWalletSummary } {
    const normalizedOwner = this.validateOwnerAddress(ownerAddress);
    const list = this.walletsByOwner.get(normalizedOwner) || [];
    const idx = list.findIndex((w) => w.agentPublicKey === agentAddress);
    if (idx === -1) {
      throw new Error(`Wallet ${agentAddress} not found for owner`);
    }
    if (list.length <= 1) {
      throw new Error("Cannot delete your last remaining agent wallet");
    }
    const [removed] = list.splice(idx, 1);
    if (removed.isActive || !list.some((w) => w.isActive)) {
      list[0].isActive = true;
    }
    this.walletsByOwner.set(normalizedOwner, list);
    this.db?.deleteAgentWallet(agentAddress);
    this.saveToStorage();
    return {
      deletedAddress: agentAddress,
      activeWallet: this.toSummary(this.getActiveRecord(normalizedOwner) || list[0], false),
    };
  }

  /**
   * Internal backend-only accessor for signing transactions on behalf of the user's active wallet.
   */
  getAgentKeypair(ownerAddress: string): Keypair | null {
    try {
      const normalizedOwner = this.validateOwnerAddress(ownerAddress);
      const record = this.getActiveRecord(normalizedOwner);
      if (!record) return null;
      return Keypair.fromSecretKey(bs58.decode(record.secretKeyBase58));
    } catch {
      return null;
    }
  }

  getAgentAddress(ownerAddress: string): string | null {
    try {
      const normalizedOwner = this.validateOwnerAddress(ownerAddress);
      return this.getActiveRecord(normalizedOwner)?.agentPublicKey ?? null;
    } catch {
      return null;
    }
  }

  hasAgentWallet(ownerAddress: string): boolean {
    try {
      const normalizedOwner = this.validateOwnerAddress(ownerAddress);
      return (this.walletsByOwner.get(normalizedOwner)?.length || 0) > 0;
    } catch {
      return false;
    }
  }

  listPublicWallets(): Array<Omit<AgentWalletSummary, "isNew">> {
    const out: Array<Omit<AgentWalletSummary, "isNew">> = [];
    for (const list of this.walletsByOwner.values()) {
      for (const r of list) {
        const { isNew: _, ...rest } = this.toSummary(r, false);
        out.push(rest);
      }
    }
    return out;
  }
}
