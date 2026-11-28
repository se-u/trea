import crypto from "crypto";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import type { TreasolDatabase } from "./sqlite-db.js";

export const SPL_MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

export type ProvenanceSource =
  | "strategy_parse"
  | "mcp_tool"
  | "cron_execution"
  | (string & {});

export type ProvenanceOnChainStatus = "confirmed" | "hash_only";

export interface ProvenancePayload {
  ownerAddress: string;
  source: ProvenanceSource;
  model: string;
  promptOrTrigger: string;
  parsedParams: unknown;
  executionSummary: string;
  timestamp: string;
}

export interface ProvenanceRecord extends ProvenancePayload {
  id: string;
  digest: string;
  memoText: string;
  onChainStatus: ProvenanceOnChainStatus;
  txSignature?: string;
  explorerUrl?: string;
  fallbackReason?: string;
  createdAt: string;
}

export type SendMemoFn = (
  connection: Connection,
  transaction: Transaction,
  signers: Keypair[]
) => Promise<string>;

export interface RecordDecisionProofParams {
  ownerAddress: string;
  source: ProvenanceSource;
  model: string;
  promptOrTrigger: string;
  parsedParams: unknown;
  executionSummary: string;
  timestamp?: string;
  agentKeypair?: Keypair;
  recordOnChain?: boolean;
  sendMemoFn?: SendMemoFn;
}

export interface VerifyProofResult {
  found: boolean;
  verified: boolean;
  digestMatches: boolean;
  expectedDigest?: string;
  computedDigest: string;
  record?: ProvenanceRecord;
}

export interface AiProvenanceServiceOptions {
  db?: TreasolDatabase;
  connection?: Connection;
  rpcUrl?: string;
  sendMemoFn?: SendMemoFn;
}

interface SqliteProofRow {
  id: string;
  owner_address: string;
  source: string;
  model: string;
  prompt_or_trigger: string;
  parsed_params_json: string;
  execution_summary: string;
  timestamp: string;
  digest: string;
  memo_text: string;
  on_chain_status: string;
  tx_signature: string | null;
  explorer_url: string | null;
  fallback_reason: string | null;
  created_at: string;
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? value.toString() : value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeJson(item)));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

export class AiProvenanceService {
  private readonly db?: TreasolDatabase;
  private readonly connection: Connection;
  private readonly sendMemoFn?: SendMemoFn;
  private readonly memoryProofs = new Map<string, ProvenanceRecord>();

  constructor(opts?: AiProvenanceServiceOptions) {
    this.db = opts?.db;
    this.connection =
      opts?.connection ||
      new Connection(
        opts?.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
        { commitment: "confirmed", disableRetryOnRateLimit: true }
      );
    this.sendMemoFn = opts?.sendMemoFn;

    if (this.db) {
      this.db.db.exec(`
        CREATE TABLE IF NOT EXISTS ai_provenance_proofs (
          id TEXT PRIMARY KEY,
          owner_address TEXT NOT NULL,
          source TEXT NOT NULL,
          model TEXT NOT NULL,
          prompt_or_trigger TEXT NOT NULL,
          parsed_params_json TEXT NOT NULL,
          execution_summary TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          digest TEXT NOT NULL,
          memo_text TEXT NOT NULL,
          on_chain_status TEXT NOT NULL,
          tx_signature TEXT,
          explorer_url TEXT,
          fallback_reason TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_provenance_owner_created
          ON ai_provenance_proofs(owner_address, created_at DESC);
      `);
    }
  }

  computeDigest(payload: ProvenancePayload): string {
    const canonicalPayload = canonicalizeJson({
      ownerAddress: payload.ownerAddress,
      source: payload.source,
      model: payload.model,
      promptOrTrigger: payload.promptOrTrigger,
      parsedParams: payload.parsedParams ?? null,
      executionSummary: payload.executionSummary,
      timestamp: payload.timestamp,
    });
    return crypto
      .createHash("sha256")
      .update(JSON.stringify(canonicalPayload))
      .digest("hex");
  }

  async recordDecisionProof(
    params: RecordDecisionProofParams
  ): Promise<ProvenanceRecord> {
    const timestamp = params.timestamp || new Date().toISOString();
    const normalizedParams = params.parsedParams ?? null;
    const payload: ProvenancePayload = {
      ownerAddress: params.ownerAddress,
      source: params.source,
      model: params.model,
      promptOrTrigger: params.promptOrTrigger,
      parsedParams: normalizedParams,
      executionSummary: params.executionSummary,
      timestamp,
    };

    const digest = this.computeDigest(payload);
    // Prefix + 32 hex chars keeps the SPL Memo compact while binding to the SHA-256 digest
    const memoText = `TREASOL_AI_V1:${digest.slice(0, 32)}`;

    let onChainStatus: ProvenanceOnChainStatus = "hash_only";
    let txSignature: string | undefined;
    let explorerUrl: string | undefined;
    let fallbackReason: string | undefined;

    const shouldRecordOnChain =
      Boolean(params.agentKeypair) && params.recordOnChain !== false;

    if (shouldRecordOnChain && params.agentKeypair) {
      const memoInstruction = new TransactionInstruction({
        keys: [
          {
            pubkey: params.agentKeypair.publicKey,
            isSigner: true,
            isWritable: false,
          },
        ],
        programId: SPL_MEMO_PROGRAM_ID,
        data: Buffer.from(memoText, "utf8"),
      });

      const transaction = new Transaction().add(memoInstruction);
      transaction.feePayer = params.agentKeypair.publicKey;

      const sender = params.sendMemoFn || this.sendMemoFn;
      try {
        const sig = sender
          ? await sender(this.connection, transaction, [params.agentKeypair])
          : await sendAndConfirmTransaction(
              this.connection,
              transaction,
              [params.agentKeypair],
              { commitment: "confirmed" }
            );
        if (!sig) {
          throw new Error("Empty transaction signature returned from memo sender");
        }
        txSignature = sig;
        explorerUrl = this.buildExplorerUrl(sig);
        onChainStatus = "confirmed";
      } catch (err) {
        onChainStatus = "hash_only";
        txSignature = undefined;
        explorerUrl = undefined;
        fallbackReason = err instanceof Error ? err.message : String(err);
      }
    } else if (params.recordOnChain === false) {
      fallbackReason = "On-chain memo disabled";
    } else {
      fallbackReason = "No agentKeypair provided";
    }

    const record: ProvenanceRecord = {
      id: `proof_${crypto.randomUUID()}`,
      ...payload,
      digest,
      memoText,
      onChainStatus,
      txSignature,
      explorerUrl,
      fallbackReason,
      createdAt: new Date().toISOString(),
    };

    this.saveRecord(record);
    return record;
  }

  getProof(id: string): ProvenanceRecord | null {
    if (this.db) {
      const row = this.db.db
        .prepare(
          `SELECT id, owner_address, source, model, prompt_or_trigger, parsed_params_json,
                  execution_summary, timestamp, digest, memo_text, on_chain_status,
                  tx_signature, explorer_url, fallback_reason, created_at
           FROM ai_provenance_proofs
           WHERE id = ?`
        )
        .get(id) as SqliteProofRow | undefined;
      return row ? this.mapRow(row) : null;
    }
    return this.memoryProofs.get(id) ?? null;
  }

  listProofs(ownerAddress: string, limit: number = 20): ProvenanceRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (this.db) {
      const rows = this.db.db
        .prepare(
          `SELECT id, owner_address, source, model, prompt_or_trigger, parsed_params_json,
                  execution_summary, timestamp, digest, memo_text, on_chain_status,
                  tx_signature, explorer_url, fallback_reason, created_at
           FROM ai_provenance_proofs
           WHERE owner_address = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(ownerAddress, safeLimit) as unknown as SqliteProofRow[];
      return rows.map((row) => this.mapRow(row));
    }

    return Array.from(this.memoryProofs.values())
      .filter((entry) => entry.ownerAddress === ownerAddress)
      .reverse()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, safeLimit);
  }

  verifyProof(id: string, payload: ProvenancePayload): VerifyProofResult {
    const computedDigest = this.computeDigest(payload);
    const record = this.getProof(id);
    if (!record) {
      return {
        found: false,
        verified: false,
        digestMatches: false,
        computedDigest,
      };
    }

    const digestMatches = record.digest === computedDigest;
    return {
      found: true,
      verified: digestMatches,
      digestMatches,
      expectedDigest: record.digest,
      computedDigest,
      record,
    };
  }

  private saveRecord(record: ProvenanceRecord): void {
    if (this.db) {
      this.db.db
        .prepare(
          `INSERT INTO ai_provenance_proofs (
             id, owner_address, source, model, prompt_or_trigger, parsed_params_json,
             execution_summary, timestamp, digest, memo_text, on_chain_status,
             tx_signature, explorer_url, fallback_reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.ownerAddress,
          record.source,
          record.model,
          record.promptOrTrigger,
          JSON.stringify(record.parsedParams ?? null),
          record.executionSummary,
          record.timestamp,
          record.digest,
          record.memoText,
          record.onChainStatus,
          record.txSignature ?? null,
          record.explorerUrl ?? null,
          record.fallbackReason ?? null,
          record.createdAt
        );
      return;
    }

    this.memoryProofs.set(record.id, record);
  }

  private mapRow(row: SqliteProofRow): ProvenanceRecord {
    let parsedParams: unknown = null;
    try {
      parsedParams = JSON.parse(row.parsed_params_json);
    } catch {
      parsedParams = null;
    }

    return {
      id: row.id,
      ownerAddress: row.owner_address,
      source: row.source,
      model: row.model,
      promptOrTrigger: row.prompt_or_trigger,
      parsedParams,
      executionSummary: row.execution_summary,
      timestamp: row.timestamp,
      digest: row.digest,
      memoText: row.memo_text,
      onChainStatus: row.on_chain_status === "confirmed" ? "confirmed" : "hash_only",
      txSignature: row.tx_signature ?? undefined,
      explorerUrl: row.explorer_url ?? undefined,
      fallbackReason: row.fallback_reason ?? undefined,
      createdAt: row.created_at,
    };
  }

  private buildExplorerUrl(txSignature: string): string {
    const endpoint = this.connection.rpcEndpoint || "";
    if (endpoint.includes("mainnet")) {
      return `https://explorer.solana.com/tx/${txSignature}`;
    }
    if (endpoint.includes("testnet")) {
      return `https://explorer.solana.com/tx/${txSignature}?cluster=testnet`;
    }
    return `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`;
  }
}
