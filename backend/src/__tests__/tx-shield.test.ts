import { describe, it, expect, vi } from "vitest";
import {
  Keypair,
  MessageV0,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { DEVNET_SPL_MINTS } from "../services/wallet-transfer.js";
import { TxShieldService } from "../services/tx-shield.js";

describe("TxShieldService", () => {
  const ownerPubkey = Keypair.generate().publicKey.toBase58();
  const agentPubkey = Keypair.generate().publicKey.toBase58();
  const externalPubkey = Keypair.generate().publicKey.toBase58();

  function createService(mockSimulate?: ReturnType<typeof vi.fn>) {
    const connection = {
      simulateTransaction:
        mockSimulate ??
        vi.fn().mockResolvedValue({
          context: { slot: 12345 },
          value: { err: null, logs: ["Program log: success"], unitsConsumed: 4200 },
        }),
    } as any;
    return { service: new TxShieldService({ connection }), connection };
  }

  describe("assessPendingAction - low risk", () => {
    it("rates verified spot swap within slippage and price impact thresholds as low risk", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: {
          side: "buy",
          asset: "SOL",
          inputToken: "dUSDC",
          outputToken: "SOL",
          amountUsd: 50,
          slippageBps: 50,
        },
        ownerAddress: ownerPubkey,
        agentAddress: agentPubkey,
        priceImpactPct: 0.35,
      });

      expect(report.riskLevel).toBe("low");
      expect(report.warnings).toHaveLength(0);
      expect(report.simulationSummary.simulated).toBe(false);
      expect(report.simulationSummary.summary).toContain("dUSDC -> SOL");
      expect(report.simulationSummary.balanceChanges).toEqual(["-$50 dUSDC", "+estimated SOL"]);
    });

    it("accepts all known Devnet SPL mints and verified asset symbols without UNVERIFIED_ASSET warning", () => {
      const { service } = createService();

      for (const mint of [
        DEVNET_SPL_MINTS.USDC.mint,
        DEVNET_SPL_MINTS.dUSDC.mint,
        DEVNET_SPL_MINTS.dRAY.mint,
        DEVNET_SPL_MINTS.USDP.mint,
      ]) {
        const report = service.assessPendingAction({
          tool: "execute_spot_trade",
          args: {
            inputMint: mint,
            outputMint: "So11111111111111111111111111111111111111112",
            amountToken: 10,
            slippageBps: 50,
          },
        });
        expect(report.warnings).toHaveLength(0);
        expect(report.riskLevel).toBe("low");
      }

      for (const symbol of ["SOL", "BTC", "ETH", "USDC", "dUSDC", "dRAY", "USDP"]) {
        const report = service.assessPendingAction({
          tool: "execute_spot_trade",
          args: { asset: symbol, amountUsd: 25, slippageBps: 50 },
        });
        expect(report.warnings).toHaveLength(0);
      }
    });

    it("allows transfer_token to ownerAddress or MAIN_WALLET without external transfer warning", () => {
      const { service } = createService();

      const directOwner = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: ownerPubkey, asset: "SOL", amountToken: 0.5 },
        ownerAddress: ownerPubkey,
        agentAddress: agentPubkey,
      });
      expect(directOwner.riskLevel).toBe("low");
      expect(directOwner.warnings).toHaveLength(0);

      const mainWallet = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: "MAIN_WALLET", asset: "dUSDC", sendAll: true },
        ownerAddress: ownerPubkey,
        agentAddress: agentPubkey,
      });
      expect(mainWallet.riskLevel).toBe("low");
      expect(mainWallet.warnings).toHaveLength(0);
      expect(mainWallet.simulationSummary.balanceChanges[0]).toContain("ALL dUSDC");
    });

    it("flags 2x perp leverage with info MAX_LEVERAGE_2X and keeps riskLevel low", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_perp_order",
        args: { side: "long", asset: "SOL", amountUsd: 50, leverage: 2, slippageBps: 50 },
        ownerAddress: ownerPubkey,
      });

      expect(report.riskLevel).toBe("low");
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]).toMatchObject({
        code: "MAX_LEVERAGE_2X",
        severity: "info",
      });
      expect(report.simulationSummary.summary).toContain("2x leverage");
    });

    it("preserves caller-provided estimatedBalanceChanges", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "buy_ai_credits",
        args: { packageId: "trader", credits: 200 },
        estimatedBalanceChanges: ["-0.03 SOL", "+200 AI Credits"],
      });

      expect(report.riskLevel).toBe("low");
      expect(report.simulationSummary.balanceChanges).toEqual(["-0.03 SOL", "+200 AI Credits"]);
    });
  });

  describe("assessPendingAction - medium risk", () => {
    it("flags slippageBps > 100 and <= 300 with HIGH_SLIPPAGE warning", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "SOL", amountUsd: 50, slippageBps: 150 },
      });

      expect(report.riskLevel).toBe("medium");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "HIGH_SLIPPAGE",
          severity: "warning",
        }),
      ]);
    });

    it("flags priceImpactPct > 1 and <= 3 with HIGH_PRICE_IMPACT warning", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "SOL", amountUsd: 100, slippageBps: 50 },
        priceImpactPct: 2.25,
      });

      expect(report.riskLevel).toBe("medium");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "HIGH_PRICE_IMPACT",
          severity: "warning",
        }),
      ]);
    });

    it("flags transfer_token to a different valid address with EXTERNAL_TRANSFER warning", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: externalPubkey, asset: "USDC", amountToken: 20 },
        ownerAddress: ownerPubkey,
        agentAddress: agentPubkey,
      });

      expect(report.riskLevel).toBe("medium");
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]).toMatchObject({
        code: "EXTERNAL_TRANSFER",
        severity: "warning",
      });
      expect(report.warnings[0].message).toContain("leave your main/agent custody");
      expect(report.warnings[0].message).toContain(externalPubkey);
    });

    it("flags unknown ticker symbol with UNVERIFIED_ASSET warning", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "MYSTERY", inputToken: "USDC", outputToken: "MYSTERY", amountUsd: 15 },
      });

      expect(report.riskLevel).toBe("medium");
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0]).toMatchObject({
        code: "UNVERIFIED_ASSET",
        severity: "warning",
      });
    });

    it("flags perp leverage > 2 with warning severity", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_perp_order",
        args: { side: "short", asset: "BTC", amountUsd: 50, leverage: 5 },
      });

      expect(report.riskLevel).toBe("medium");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "MAX_LEVERAGE_2X",
          severity: "warning",
        }),
      ]);
    });
  });

  describe("assessPendingAction - high risk", () => {
    it("flags slippageBps > 300 with EXTREME_SLIPPAGE high severity", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "SOL", amountUsd: 50, slippageBps: 450 },
      });

      expect(report.riskLevel).toBe("high");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "EXTREME_SLIPPAGE",
          severity: "high",
        }),
      ]);
    });

    it("flags priceImpactPct > 3 with HIGH_PRICE_IMPACT high severity", () => {
      const { service } = createService();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "SOL", amountUsd: 500, slippageBps: 50 },
        priceImpactPct: 4.8,
      });

      expect(report.riskLevel).toBe("high");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "HIGH_PRICE_IMPACT",
          severity: "high",
        }),
      ]);
    });

    it("flags unknown base58 mint address with UNVERIFIED_ASSET high severity", () => {
      const { service } = createService();
      const unknownMint = Keypair.generate().publicKey.toBase58();

      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { inputMint: DEVNET_SPL_MINTS.USDC.mint, outputMint: unknownMint, amountUsd: 10 },
      });

      expect(report.riskLevel).toBe("high");
      expect(report.warnings).toEqual([
        expect.objectContaining({
          code: "UNVERIFIED_ASSET",
          severity: "high",
        }),
      ]);
    });

    it("flags invalid base58 destinationAddress on transfer_token with INVALID_DESTINATION high severity", () => {
      const { service } = createService();

      const invalidChars = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: "not-a-valid-solana-pubkey-0OIl", asset: "SOL", amountToken: 1 },
        ownerAddress: ownerPubkey,
      });
      expect(invalidChars.riskLevel).toBe("high");
      expect(invalidChars.warnings).toEqual([
        expect.objectContaining({
          code: "INVALID_DESTINATION",
          severity: "high",
        }),
      ]);

      const emptyDest = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: "   ", asset: "SOL", amountToken: 1 },
        ownerAddress: ownerPubkey,
      });
      expect(emptyDest.riskLevel).toBe("high");
      expect(emptyDest.warnings[0].code).toBe("INVALID_DESTINATION");

      const unresolvedMain = service.assessPendingAction({
        tool: "transfer_token",
        args: { destinationAddress: "MAIN_WALLET", asset: "SOL", amountToken: 1 },
      });
      expect(unresolvedMain.riskLevel).toBe("high");
      expect(unresolvedMain.warnings[0].code).toBe("INVALID_DESTINATION");
    });
  });

  describe("simulateSolanaTransaction", () => {
    it("simulates a legacy Transaction and returns structured unitsConsumed and logs", async () => {
      const mockSimulate = vi.fn().mockResolvedValue({
        context: { slot: 999 },
        value: {
          err: null,
          logs: ["Program 11111111111111111111111111111111 invoke [1]", "Program success"],
          unitsConsumed: 1500,
        },
      });
      const { service } = createService(mockSimulate);

      const from = Keypair.generate().publicKey;
      const to = Keypair.generate().publicKey;
      const tx = new Transaction().add(
        SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: 1000 })
      );

      const res = await service.simulateSolanaTransaction(tx);

      expect(mockSimulate).toHaveBeenCalledWith(tx);
      expect(res).toEqual({
        simulated: true,
        unitsConsumed: 1500,
        logs: ["Program 11111111111111111111111111111111 invoke [1]", "Program success"],
        err: null,
      });
    });

    it("simulates a VersionedTransaction with sigVerify false", async () => {
      const mockSimulate = vi.fn().mockResolvedValue({
        context: { slot: 1000 },
        value: {
          err: null,
          logs: ["Program log: swap ok"],
          unitsConsumed: 55210,
        },
      });
      const { service } = createService(mockSimulate);

      const payer = Keypair.generate().publicKey;
      const message = MessageV0.compile({
        payerKey: payer,
        instructions: [
          SystemProgram.transfer({
            fromPubkey: payer,
            toPubkey: new PublicKey(ownerPubkey),
            lamports: 1000,
          }),
        ],
        recentBlockhash: "11111111111111111111111111111111",
      });
      const vtx = new VersionedTransaction(message);

      const res = await service.simulateSolanaTransaction(vtx);

      expect(mockSimulate).toHaveBeenCalledWith(vtx, { sigVerify: false });
      expect(res).toEqual({
        simulated: true,
        unitsConsumed: 55210,
        logs: ["Program log: swap ok"],
        err: null,
      });
    });

    it("returns simulated: true with serialized err when simulation reports an InstructionError", async () => {
      const mockSimulate = vi.fn().mockResolvedValue({
        context: { slot: 1001 },
        value: {
          err: { InstructionError: [0, { Custom: 6001 }] },
          logs: ["Program log: SlippageToleranceExceeded"],
          unitsConsumed: 18200,
        },
      });
      const { service } = createService(mockSimulate);

      const tx = new Transaction();
      const res = await service.simulateSolanaTransaction(tx);

      expect(res.simulated).toBe(true);
      expect(res.unitsConsumed).toBe(18200);
      expect(res.logs).toEqual(["Program log: SlippageToleranceExceeded"]);
      expect(res.err).toBe(JSON.stringify({ InstructionError: [0, { Custom: 6001 }] }));
    });

    it("catches RPC errors cleanly without throwing", async () => {
      const mockSimulate = vi.fn().mockRejectedValue(new Error("429 Too Many Requests"));
      const { service } = createService(mockSimulate);

      const tx = new Transaction();
      const res = await service.simulateSolanaTransaction(tx);

      expect(res).toEqual({
        simulated: false,
        unitsConsumed: null,
        logs: [],
        err: "429 Too Many Requests",
      });
    });

    it("supports initialization with rpcUrl option", () => {
      const service = new TxShieldService({ rpcUrl: "https://api.devnet.solana.com" });
      const report = service.assessPendingAction({
        tool: "execute_spot_trade",
        args: { asset: "SOL", amountUsd: 10 },
      });
      expect(report.riskLevel).toBe("low");
    });
  });
});
