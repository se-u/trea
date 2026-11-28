import { PaperTradingEngine } from "../services/paper-engine.js";
import { FaucetService } from "../services/faucet.js";
import { Strategy } from "../schemas/strategy.js";
import { seedInitialData } from "../services/seed.js";

async function runSeed() {
  console.log("==========================================");
  console.log("  Treasol Solana - Seeder & Faucet Setup  ");
  console.log("==========================================");

  const strategiesStore = new Map<string, Strategy>();
  const paperEngine = new PaperTradingEngine();
  const faucetService = new FaucetService();

  const demoWallet = "4WPe9kgns88aReGsY398kFqUTpna2URdijGQgRhnFrgY";

  console.log(`\n[1/3] Seeding strategies and paper trade records...`);
  const result = await seedInitialData(strategiesStore, paperEngine, faucetService);
  console.log(`  ✓ Seeded ${result.seededStrategiesCount} strategies`);
  console.log(`  ✓ Initialized ${result.seededTradesCount} initial paper trades`);

  console.log(`\n[2/3] Requesting Faucet funds for demo wallet: ${demoWallet}...`);
  const faucetRes = await faucetService.requestFaucet(demoWallet, 5.0, 2500.0);
  console.log(`  ✓ Mode: ${faucetRes.isLiveRpc ? "On-chain Live RPC" : "Simulated Faucet"}`);
  console.log(`  ✓ Airdropped: +${faucetRes.solAirdropped} SOL (Balance: ${faucetRes.solBalance} SOL)`);
  console.log(`  ✓ Credited: +${faucetRes.usdcCredited} USDC (Balance: $${faucetRes.usdcBalance})`);
  console.log(`  ✓ Signature: ${faucetRes.txSignature}`);

  console.log(`\n[3/3] Checking final wallet status...`);
  const bal = await faucetService.getBalance(demoWallet);
  console.log(`  ✓ Wallet ${demoWallet.slice(0, 4)}...${demoWallet.slice(-4)}`);
  console.log(`  ✓ SOL Balance: ${bal.solBalance} SOL`);
  console.log(`  ✓ USDC Balance: $${bal.usdcBalance} USDC`);

  console.log("\nSeeder completed successfully. Frontend is ready to consume live data.");
}

runSeed().catch((err) => {
  console.error("Seeder failed:", err);
  process.exit(1);
});
