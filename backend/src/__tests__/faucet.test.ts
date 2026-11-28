import { describe, it, expect } from "vitest";
import { FaucetService } from "../services/faucet.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { Strategy } from "../schemas/strategy.js";
import { seedInitialData } from "../services/seed.js";

describe("FaucetService and Seeder", () => {
  const testWallet = "4WPe9kgns88aReGsY398kFqUTpna2URdijGQgRhnFrgY";

  it("retrieves wallet balance with default initial funds", async () => {
    const faucet = new FaucetService();
    const bal = await faucet.getBalance(testWallet);

    expect(bal.walletAddress).toBe(testWallet);
    expect(bal.solBalance).toBeGreaterThanOrEqual(0);
    expect(bal.usdcBalance).toBe(0);
    expect(typeof bal.isLiveRpc).toBe("boolean");
  });

  it("requests faucet airdrop and credits both SOL and USDC", async () => {
    const faucet = new FaucetService();
    const initialBal = await faucet.getBalance(testWallet);

    const res = await faucet.requestFaucet(testWallet, 2.5, 750);
    expect(res.success).toBe(true);
    expect(res.walletAddress).toBe(testWallet);
    expect(res.solAirdropped).toBe(2.5);
    expect(res.usdcCredited).toBe(750);
    expect(res.txSignature).toBeDefined();
    expect(res.usdcBalance).toBe(initialBal.usdcBalance + 750);
  });

  it("handles invalid wallet addresses gracefully", async () => {
    const faucet = new FaucetService();
    await expect(faucet.getBalance("not-a-valid-solana-key")).rejects.toThrow();
    await expect(faucet.requestFaucet("invalid-key", 1, 100)).rejects.toThrow();
  });

  it("seeds initial strategies, paper trades, and faucet funds together", async () => {
    const strategiesStore = new Map<string, Strategy>();
    const paperEngine = new PaperTradingEngine();
    const faucet = new FaucetService();

    const result = seedInitialData(strategiesStore, paperEngine, faucet);
    expect(result.seededCount).toBeGreaterThan(0);
    expect(result.seededStrategiesCount).toBeGreaterThan(0);
    expect(result.seededTradesCount).toBeGreaterThan(0);

    const firstStrat = Array.from(strategiesStore.values())[0];
    const trades = paperEngine.getPaperHistory(firstStrat.id);
    expect(trades.length).toBeGreaterThan(0);
  });
});
