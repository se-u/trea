import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Connection,
  Keypair,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { TreasolDatabase } from "../services/sqlite-db.js";
import {
  AiProvenanceService,
  SPL_MEMO_PROGRAM_ID,
  type ProvenancePayload,
} from "../services/provenance-service.js";

vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  return {
    ...actual,
    sendAndConfirmTransaction: vi.fn(),
  };
});

describe("AiProvenanceService (Verifiable AI Decision Provenance)", () => {
  const tempFiles: string[] = [];

  function makeDb(): TreasolDatabase {
    const dbPath = path.join(
      os.tmpdir(),
      `treasol-provenance-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
    );
    tempFiles.push(dbPath);
    return new TreasolDatabase(dbPath);
  }

  function makeBasePayload(overrides?: Partial<ProvenancePayload>): ProvenancePayload {
    return {
      ownerAddress: Keypair.generate().publicKey.toBase58(),
      source: "mcp_tool",
      model: "gpt-oss-120b",
      promptOrTrigger: "buy 50 USDC of SOL when funding <= -0.05%",
      parsedParams: {
        action: "spot_swap",
        inputToken: "USDC",
        outputToken: "SOL",
        amountUsd: 50,
        nested: { slippageBps: 50, venue: "raydium" },
        tags: ["sol", "funding"],
      },
      executionSummary: "Swapped 50 USDC -> 0.285 SOL via Raydium Devnet",
      timestamp: "2026-11-27T11:30:00.000Z",
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const p of tempFiles) {
      for (const sfx of ["", "-wal", "-shm"]) {
        if (fs.existsSync(`${p}${sfx}`)) {
          fs.unlinkSync(`${p}${sfx}`);
        }
      }
    }
    tempFiles.length = 0;
  });

  it("computes deterministic canonical SHA-256 digests invariant to key ordering", () => {
    const svc = new AiProvenanceService();
    const owner = Keypair.generate().publicKey.toBase58();

    const payloadA: ProvenancePayload = {
      ownerAddress: owner,
      source: "strategy_parse",
      model: "qwen-3.8-27b",
      promptOrTrigger: "perp short SOL 2x when funding > 0.08%",
      parsedParams: {
        leverage: 2,
        side: "short",
        market: "SOL-PERP",
        risk: { maxSlippageBps: 40, stopLossPct: 5 },
      },
      executionSummary: "Created strategy perp short SOL 2x",
      timestamp: "2026-11-27T11:00:00.000Z",
    };

    const payloadB: ProvenancePayload = {
      timestamp: "2026-11-27T11:00:00.000Z",
      executionSummary: "Created strategy perp short SOL 2x",
      parsedParams: {
        risk: { stopLossPct: 5, maxSlippageBps: 40 },
        market: "SOL-PERP",
        side: "short",
        leverage: 2,
      },
      promptOrTrigger: "perp short SOL 2x when funding > 0.08%",
      model: "qwen-3.8-27b",
      source: "strategy_parse",
      ownerAddress: owner,
    };

    const digestA = svc.computeDigest(payloadA);
    const digestB = svc.computeDigest(payloadB);

    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
    expect(digestA).toBe(digestB);

    const tampered = svc.computeDigest({
      ...payloadA,
      parsedParams: { ...(payloadA.parsedParams as Record<string, unknown>), leverage: 3 },
    });
    expect(tampered).not.toBe(digestA);
  });

  it("records SPL Memo on-chain using injectable sendMemoFn and constructs valid Memo instruction", async () => {
    expect(SPL_MEMO_PROGRAM_ID.toBase58()).toBe(
      "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
    );

    const agentKeypair = Keypair.generate();
    const owner = Keypair.generate().publicKey.toBase58();
    const mockSig = "5MockMemoTxSig111111111111111111111111111111111";

    let capturedTx: Transaction | null = null;
    let capturedSigners: Keypair[] = [];

    const sendMemoFn = vi.fn(
      async (_conn: Connection, tx: Transaction, signers: Keypair[]) => {
        capturedTx = tx;
        capturedSigners = signers;
        return mockSig;
      }
    );

    const svc = new AiProvenanceService({
      rpcUrl: "https://api.devnet.solana.com",
    });

    const payload = makeBasePayload({ ownerAddress: owner });
    const record = await svc.recordDecisionProof({
      ...payload,
      agentKeypair,
      sendMemoFn,
    });

    expect(sendMemoFn).toHaveBeenCalledTimes(1);
    expect(capturedSigners).toEqual([agentKeypair]);
    expect(capturedTx).not.toBeNull();
    expect(capturedTx!.feePayer?.equals(agentKeypair.publicKey)).toBe(true);
    expect(capturedTx!.instructions).toHaveLength(1);

    const memoIx = capturedTx!.instructions[0];
    expect(memoIx.programId.equals(SPL_MEMO_PROGRAM_ID)).toBe(true);
    expect(memoIx.keys).toHaveLength(1);
    expect(memoIx.keys[0].pubkey.equals(agentKeypair.publicKey)).toBe(true);
    expect(memoIx.keys[0].isSigner).toBe(true);
    expect(memoIx.keys[0].isWritable).toBe(false);

    const decodedMemo = memoIx.data.toString("utf8");
    expect(decodedMemo).toBe(`TREASOL_AI_V1:${record.digest.slice(0, 32)}`);
    expect(record.memoText).toBe(decodedMemo);
    expect(record.onChainStatus).toBe("confirmed");
    expect(record.txSignature).toBe(mockSig);
    expect(record.explorerUrl).toBe(
      `https://explorer.solana.com/tx/${mockSig}?cluster=devnet`
    );
  });

  it("uses Solana sendAndConfirmTransaction when sendMemoFn is omitted", async () => {
    const mockedSend = vi.mocked(sendAndConfirmTransaction);
    const mockSig = "3MockSendAndConfirmMemoSig22222222222222222222";
    mockedSend.mockResolvedValueOnce(mockSig);

    const agentKeypair = Keypair.generate();
    const svc = new AiProvenanceService();
    const payload = makeBasePayload();

    const record = await svc.recordDecisionProof({
      ...payload,
      agentKeypair,
    });

    expect(mockedSend).toHaveBeenCalledTimes(1);
    const [, txArg, signersArg] = mockedSend.mock.calls[0];
    expect(txArg.instructions[0].programId.equals(SPL_MEMO_PROGRAM_ID)).toBe(true);
    expect(signersArg).toEqual([agentKeypair]);
    expect(record.onChainStatus).toBe("confirmed");
    expect(record.txSignature).toBe(mockSig);
    expect(record.explorerUrl).toContain(mockSig);
  });

  it("falls back gracefully to hash_only without throwing when RPC or funds fail", async () => {
    const agentKeypair = Keypair.generate();
    const svc = new AiProvenanceService();

    const failingSender = vi.fn().mockRejectedValue(
      new Error("Simulation failed: Attempt to debit an account but found no record of a prior credit")
    );

    const payload = makeBasePayload();
    const record = await svc.recordDecisionProof({
      ...payload,
      agentKeypair,
      sendMemoFn: failingSender,
    });

    expect(record.onChainStatus).toBe("hash_only");
    expect(record.txSignature).toBeUndefined();
    expect(record.explorerUrl).toBeUndefined();
    expect(record.fallbackReason).toMatch(/no record of a prior credit/i);
    expect(record.digest).toBe(svc.computeDigest(payload));
    expect(record.memoText).toBe(`TREASOL_AI_V1:${record.digest.slice(0, 32)}`);

    // Default sendAndConfirmTransaction rejection also falls back cleanly
    const mockedSend = vi.mocked(sendAndConfirmTransaction);
    mockedSend.mockRejectedValueOnce(new Error("429 Too Many Requests"));

    const second = await svc.recordDecisionProof({
      ...payload,
      agentKeypair,
    });
    expect(second.onChainStatus).toBe("hash_only");
    expect(second.txSignature).toBeUndefined();
    expect(second.fallbackReason).toContain("429 Too Many Requests");
  });

  it("records hash_only when agentKeypair is missing or recordOnChain is false", async () => {
    const svc = new AiProvenanceService();
    const sendMemoFn = vi.fn();

    const noKeypair = await svc.recordDecisionProof(makeBasePayload());
    expect(noKeypair.onChainStatus).toBe("hash_only");
    expect(noKeypair.txSignature).toBeUndefined();

    const optOut = await svc.recordDecisionProof({
      ...makeBasePayload(),
      agentKeypair: Keypair.generate(),
      recordOnChain: false,
      sendMemoFn,
    });
    expect(optOut.onChainStatus).toBe("hash_only");
    expect(sendMemoFn).not.toHaveBeenCalled();
  });

  it("persists proofs in SQLite across DB reopen and verifies payloads accurately", async () => {
    const db1 = makeDb();
    const ownerA = Keypair.generate().publicKey.toBase58();
    const ownerB = Keypair.generate().publicKey.toBase58();
    const agentKeypair = Keypair.generate();

    const svc1 = new AiProvenanceService({
      db: db1,
      sendMemoFn: vi.fn().mockResolvedValue("4PersistedMemoSig111111111111111111111111111"),
    });

    const p1 = makeBasePayload({
      ownerAddress: ownerA,
      timestamp: "2026-11-27T10:00:00.000Z",
      executionSummary: "First trade",
    });
    const p2 = makeBasePayload({
      ownerAddress: ownerA,
      timestamp: "2026-11-27T11:00:00.000Z",
      executionSummary: "Second trade",
    });
    const pOther = makeBasePayload({
      ownerAddress: ownerB,
      timestamp: "2026-11-27T12:00:00.000Z",
      executionSummary: "Other owner trade",
    });

    const rec1 = await svc1.recordDecisionProof({ ...p1, agentKeypair });
    const rec2 = await svc1.recordDecisionProof({ ...p2 });
    await svc1.recordDecisionProof({ ...pOther });

    const dbPath = db1.dbPath;
    db1.close();

    const db2 = new TreasolDatabase(dbPath);
    const svc2 = new AiProvenanceService({ db: db2 });

    const listA = svc2.listProofs(ownerA, 10);
    expect(listA).toHaveLength(2);
    expect(listA[0].id).toBe(rec2.id);
    expect(listA[1].id).toBe(rec1.id);
    expect(listA[1].onChainStatus).toBe("confirmed");
    expect(listA[1].txSignature).toBe("4PersistedMemoSig111111111111111111111111111");
    expect(listA[0].onChainStatus).toBe("hash_only");

    expect(svc2.listProofs(ownerA, 1)).toHaveLength(1);
    expect(svc2.listProofs(ownerB, 10)).toHaveLength(1);

    // Valid verification even with reordered nested parsedParams keys
    const validCheck = svc2.verifyProof(rec1.id, {
      ...p1,
      parsedParams: {
        tags: ["sol", "funding"],
        nested: { venue: "raydium", slippageBps: 50 },
        amountUsd: 50,
        outputToken: "SOL",
        inputToken: "USDC",
        action: "spot_swap",
      },
    });
    expect(validCheck.found).toBe(true);
    expect(validCheck.verified).toBe(true);
    expect(validCheck.digestMatches).toBe(true);
    expect(validCheck.expectedDigest).toBe(rec1.digest);
    expect(validCheck.computedDigest).toBe(rec1.digest);
    expect(validCheck.record?.id).toBe(rec1.id);

    // Tampered payload fails verification
    const tamperedCheck = svc2.verifyProof(rec1.id, {
      ...p1,
      executionSummary: "Tampered execution summary",
    });
    expect(tamperedCheck.found).toBe(true);
    expect(tamperedCheck.verified).toBe(false);
    expect(tamperedCheck.digestMatches).toBe(false);
    expect(tamperedCheck.computedDigest).not.toBe(rec1.digest);

    // Unknown proof ID returns found: false
    const missingCheck = svc2.verifyProof("proof_nonexistent", p1);
    expect(missingCheck.found).toBe(false);
    expect(missingCheck.verified).toBe(false);
    expect(missingCheck.digestMatches).toBe(false);

    db2.close();
  });

  it("supports in-memory Map storage when db is omitted", async () => {
    const svc = new AiProvenanceService();
    const owner = Keypair.generate().publicKey.toBase58();
    const p1 = makeBasePayload({ ownerAddress: owner, timestamp: "2026-11-27T09:00:00.000Z" });
    const p2 = makeBasePayload({ ownerAddress: owner, timestamp: "2026-11-27T10:00:00.000Z" });

    const r1 = await svc.recordDecisionProof(p1);
    const r2 = await svc.recordDecisionProof(p2);

    const proofs = svc.listProofs(owner);
    expect(proofs).toHaveLength(2);
    expect(proofs[0].id).toBe(r2.id);
    expect(proofs[1].id).toBe(r1.id);

    expect(svc.verifyProof(r1.id, p1).verified).toBe(true);
    expect(svc.verifyProof(r1.id, p2).verified).toBe(false);
  });
});
