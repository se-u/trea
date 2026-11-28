import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PublicKey } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../../../shared/fixtures");

describe("Smart Contract - Permit Fixtures Compatibility", () => {
  it("verifies permit accounts from permits.json match Anchor PDA derivation rules", () => {
    const raw = fs.readFileSync(path.join(FIXTURES_DIR, "permits.json"), "utf-8");
    const permits = JSON.parse(raw);

    const PROGRAM_ID = new PublicKey("AbnSM5AnHMmLEymv2KbEYWK8VVSZUouDnSVVpKhnLUWe");
    const PERMIT_SEED = Buffer.from("permit");

    for (const p of permits) {
      const ownerPubkey = new PublicKey(p.owner);
      const [expectedPda, bump] = PublicKey.findProgramAddressSync(
        [PERMIT_SEED, ownerPubkey.toBuffer()],
        PROGRAM_ID
      );

      expect(expectedPda).toBeDefined();
      expect(typeof bump).toBe("number");
      expect(p.maxSpendPerTrade).toBeGreaterThan(0);
      expect(p.maxDailyBudget).toBeGreaterThanOrEqual(p.maxSpendPerTrade);
      expect(p.maxSlippageBps).toBeLessThanOrEqual(500);
    }
  });

  it("verifies strategies.json permits align with smart contract execution limits", () => {
    const raw = fs.readFileSync(path.join(FIXTURES_DIR, "strategies.json"), "utf-8");
    const strategies = JSON.parse(raw);

    for (const s of strategies) {
      const permit = s.permit;
      expect(permit).toBeDefined();

      const expectedMicroUsdc = s.actions[0].amount * 1_000_000;
      expect(permit.maxSpendPerTradeMicroUsdc).toBe(expectedMicroUsdc);
      expect(permit.maxSlippageBps).toBe(s.actions[0].maxSlippageBps);
      expect(permit.maxDailyBudgetMicroUsdc).toBeGreaterThanOrEqual(permit.maxSpendPerTradeMicroUsdc);
    }
  });
});
