import { describe, it, expect, vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import { DEVNET_SPL_MINTS } from "../services/wallet-transfer.js";
import {
  buildSolanaPayUri,
  parseSolanaPayUri,
  executeScheduledSplPayout,
} from "../services/solana-pay.js";

describe("Solana Pay URI builder, parser & scheduled SPL payroll", () => {
  const recipient = Keypair.generate().publicKey.toBase58();
  const owner = Keypair.generate().publicKey.toBase58();
  const ref1 = Keypair.generate().publicKey.toBase58();
  const ref2 = Keypair.generate().publicKey.toBase58();
  const customMint = Keypair.generate().publicKey.toBase58();

  describe("buildSolanaPayUri", () => {
    it("builds a native SOL URI without spl-token and encodes metadata", () => {
      const uri = buildSolanaPayUri({
        recipient,
        amount: 1.25,
        asset: "SOL",
        label: "Treasol Payroll",
        message: "Monthly contributor payout",
        memo: "payroll-nov-2026",
      });

      expect(uri).toBe(
        `solana:${recipient}?amount=1.25&label=Treasol%20Payroll&message=Monthly%20contributor%20payout&memo=payroll-nov-2026`
      );
      expect(uri).not.toContain("spl-token=");
    });

    it("defaults to native SOL when asset and splTokenMint are omitted", () => {
      const uri = buildSolanaPayUri({ recipient, amount: 0.5 });
      expect(uri).toBe(`solana:${recipient}?amount=0.5`);
    });

    it("resolves DEVNET_SPL_MINTS for USDC, dUSDC, dRAY, and USDP", () => {
      const assets = ["USDC", "dUSDC", "dRAY", "USDP"] as const;
      for (const asset of assets) {
        const uri = buildSolanaPayUri({
          recipient,
          amount: 50,
          asset,
        });
        expect(uri).toBe(
          `solana:${recipient}?amount=50&spl-token=${DEVNET_SPL_MINTS[asset].mint}`
        );
      }
    });

    it("prefers explicit splTokenMint over resolved asset mint", () => {
      const uri = buildSolanaPayUri({
        recipient,
        amount: 100,
        asset: "USDC",
        splTokenMint: customMint,
      });

      expect(uri).toBe(`solana:${recipient}?amount=100&spl-token=${customMint}`);
    });

    it("encodes single and multiple reference public keys and avoids scientific notation", () => {
      const uri = buildSolanaPayUri({
        recipient,
        amount: 1e-7,
        asset: "dUSDC",
        reference: [ref1, ref2],
      });

      expect(uri).toBe(
        `solana:${recipient}?amount=0.0000001&spl-token=${DEVNET_SPL_MINTS.dUSDC.mint}&reference=${ref1}&reference=${ref2}`
      );
    });

    it("rejects invalid recipient, amount, asset, splTokenMint, and reference", () => {
      expect(() =>
        buildSolanaPayUri({ recipient: "not-base58", amount: 10 })
      ).toThrow(/recipient/i);

      expect(() =>
        buildSolanaPayUri({ recipient: "   ", amount: 10 })
      ).toThrow(/recipient/i);

      for (const badAmount of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() =>
          buildSolanaPayUri({ recipient, amount: badAmount })
        ).toThrow(/positive finite/i);
      }

      expect(() =>
        buildSolanaPayUri({
          recipient,
          amount: 10,
          asset: "BONK" as never,
        })
      ).toThrow(/unsupported asset/i);

      expect(() =>
        buildSolanaPayUri({
          recipient,
          amount: 10,
          splTokenMint: "invalid-mint",
        })
      ).toThrow(/splTokenMint/i);

      expect(() =>
        buildSolanaPayUri({
          recipient,
          amount: 10,
          reference: ["invalid-ref"],
        })
      ).toThrow(/reference/i);
    });
  });

  describe("parseSolanaPayUri", () => {
    it("round-trips SOL and USDC/dUSDC Solana Pay URIs accurately", () => {
      const solUri = buildSolanaPayUri({
        recipient,
        amount: 2.5,
        asset: "SOL",
        label: "Treasol Checkout",
        message: "Deposit SOL",
        memo: "order-42",
      });

      expect(parseSolanaPayUri(solUri)).toEqual({
        recipient,
        amount: 2.5,
        label: "Treasol Checkout",
        message: "Deposit SOL",
        memo: "order-42",
      });

      const usdcUri = buildSolanaPayUri({
        recipient,
        amount: 250.75,
        asset: "USDC",
        reference: [ref1, ref2],
        label: "Contractor Payroll",
        memo: "week-12",
      });

      expect(parseSolanaPayUri(usdcUri)).toEqual({
        recipient,
        amount: 250.75,
        splTokenMint: DEVNET_SPL_MINTS.USDC.mint,
        reference: [ref1, ref2],
        label: "Contractor Payroll",
        memo: "week-12",
      });

      const dusdcUri = buildSolanaPayUri({
        recipient,
        amount: 75,
        asset: "dUSDC",
      });

      expect(parseSolanaPayUri(dusdcUri)).toEqual({
        recipient,
        amount: 75,
        splTokenMint: DEVNET_SPL_MINTS.dUSDC.mint,
      });
    });

    it("parses a recipient-only solana: URI without amount", () => {
      expect(parseSolanaPayUri(`solana:${recipient}`)).toEqual({
        recipient,
      });
    });

    it("throws clean validation errors for malformed or unsafe URIs", () => {
      expect(() => parseSolanaPayUri("")).toThrow(/empty URI/i);
      expect(() => parseSolanaPayUri(`https://${recipient}`)).toThrow(
        /must start with 'solana:'/i
      );
      expect(() => parseSolanaPayUri(`solana://${recipient}`)).toThrow(
        /authority '\/\/'/i
      );
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?amount=10#frag`)
      ).toThrow(/fragments/i);
      expect(() => parseSolanaPayUri("solana:?amount=10")).toThrow(
        /recipient/i
      );
      expect(() =>
        parseSolanaPayUri("solana:bad-address?amount=10")
      ).toThrow(/recipient/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?amount=0`)
      ).toThrow(/positive/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?amount=-10`)
      ).toThrow(/amount/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?amount=abc`)
      ).toThrow(/amount/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?amount=1&amount=2`)
      ).toThrow(/duplicate amount/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?spl-token=bad-mint`)
      ).toThrow(/spl-token/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?spl-token=${customMint}&spl-token=${customMint}`)
      ).toThrow(/duplicate spl-token/i);
      expect(() =>
        parseSolanaPayUri(`solana:${recipient}?reference=bad-ref`)
      ).toThrow(/reference/i);
    });
  });

  describe("executeScheduledSplPayout", () => {
    it("enforces checkPermit, executes transferAsset for USDC, and returns receipt URI", async () => {
      const checkPermit = vi.fn().mockResolvedValue({ allowed: true });
      const transferAsset = vi.fn().mockResolvedValue({
        success: true,
        txSignature: "5PayrollSigUSDC1111111111111111111111111111111111",
        mint: DEVNET_SPL_MINTS.USDC.mint,
        amount: 120,
      });

      const res = await executeScheduledSplPayout({
        ownerAddress: owner,
        recipientAddress: recipient,
        asset: "USDC",
        amount: 120,
        label: "Team Payroll",
        message: "Bi-weekly USDC salary",
        memo: "payroll-001",
        reference: ref1,
        checkPermit,
        transferAsset,
      });

      expect(checkPermit).toHaveBeenCalledTimes(1);
      expect(checkPermit).toHaveBeenCalledWith({
        ownerAddress: owner,
        recipientAddress: recipient,
        asset: "USDC",
        amount: 120,
      });

      expect(transferAsset).toHaveBeenCalledTimes(1);
      expect(transferAsset).toHaveBeenCalledWith({
        ownerAddress: owner,
        recipientAddress: recipient,
        asset: "USDC",
        amount: 120,
        memo: "payroll-001",
      });

      expect(res.success).toBe(true);
      expect(res.ownerAddress).toBe(owner);
      expect(res.recipientAddress).toBe(recipient);
      expect(res.asset).toBe("USDC");
      expect(res.mint).toBe(DEVNET_SPL_MINTS.USDC.mint);
      expect(res.amount).toBe(120);
      expect(res.txSignature).toBe(
        "5PayrollSigUSDC1111111111111111111111111111111111"
      );
      expect(res.explorerUrl).toContain(res.txSignature);
      expect(Number.isNaN(Date.parse(res.executedAt))).toBe(false);
      expect(res.solanaPayReceiptUri).toBeDefined();

      const parsedReceipt = parseSolanaPayUri(res.solanaPayReceiptUri!);
      expect(parsedReceipt).toEqual({
        recipient,
        amount: 120,
        splTokenMint: DEVNET_SPL_MINTS.USDC.mint,
        reference: [ref1],
        label: "Team Payroll",
        message: "Bi-weekly USDC salary",
        memo: "payroll-001",
      });
    });

    it("supports SOL payouts without checkPermit and honors includeReceiptUri: false", async () => {
      const transferAsset = vi.fn().mockResolvedValue({
        success: true,
        txSignature: "5PayrollSigSOL11111111111111111111111111111111111",
      });

      const res = await executeScheduledSplPayout({
        ownerAddress: owner,
        recipientAddress: recipient,
        asset: "SOL",
        amount: 0.25,
        includeReceiptUri: false,
        transferAsset,
      });

      expect(res.asset).toBe("SOL");
      expect(res.mint).toBeUndefined();
      expect(res.solanaPayReceiptUri).toBeUndefined();
      expect(transferAsset).toHaveBeenCalledOnce();
    });

    it("blocks transferAsset execution when checkPermit denies the payout", async () => {
      const checkPermit = vi.fn().mockReturnValue({
        allowed: false,
        reason: "Kill switch active: permit revoked",
      });
      const transferAsset = vi.fn();

      await expect(
        executeScheduledSplPayout({
          ownerAddress: owner,
          recipientAddress: recipient,
          asset: "dUSDC",
          amount: 50,
          checkPermit,
          transferAsset,
        })
      ).rejects.toThrow("Kill switch active: permit revoked");

      expect(checkPermit).toHaveBeenCalledTimes(1);
      expect(transferAsset).not.toHaveBeenCalled();
    });

    it("rejects invalid addresses, amounts, or failed transfer responses", async () => {
      const transferAsset = vi.fn();

      await expect(
        executeScheduledSplPayout({
          ownerAddress: "bad-owner",
          recipientAddress: recipient,
          asset: "USDC",
          amount: 10,
          transferAsset,
        })
      ).rejects.toThrow(/ownerAddress/i);

      await expect(
        executeScheduledSplPayout({
          ownerAddress: owner,
          recipientAddress: "bad-recipient",
          asset: "USDC",
          amount: 10,
          transferAsset,
        })
      ).rejects.toThrow(/recipientAddress/i);

      await expect(
        executeScheduledSplPayout({
          ownerAddress: owner,
          recipientAddress: recipient,
          asset: "USDC",
          amount: 0,
          transferAsset,
        })
      ).rejects.toThrow(/positive finite/i);

      const failingTransfer = vi.fn().mockResolvedValue({
        success: false,
        txSignature: "",
      });

      await expect(
        executeScheduledSplPayout({
          ownerAddress: owner,
          recipientAddress: recipient,
          asset: "dUSDC",
          amount: 20,
          transferAsset: failingTransfer,
        })
      ).rejects.toThrow(/failed/i);
    });
  });
});
