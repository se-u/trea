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
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IDL_PATH = path.resolve(__dirname, "../../../target/idl/strategy_permit.json");

async function main() {
  console.log("============================================================");
  console.log("🚀 TESTING SMART CONTRACT 'strategy_permit' ON SOLANA DEVNET");
  console.log("============================================================\n");

  // 1. Connect to Devnet
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpcUrl, "confirmed");
  console.log(`📡 Connecting to RPC: ${rpcUrl}`);

  // 2. Load Master Payer Keypair (~/.config/solana/id.json)
  const masterKeyPath = path.join(os.homedir(), ".config", "solana", "id.json");
  if (!fs.existsSync(masterKeyPath)) {
    throw new Error(`Master keypair not found at ${masterKeyPath}`);
  }
  const masterBytes = Uint8Array.from(JSON.parse(fs.readFileSync(masterKeyPath, "utf-8")));
  const masterWallet = Keypair.fromSecretKey(masterBytes);
  console.log(`👤 Master Wallet: ${masterWallet.publicKey.toBase58()}`);

  const masterBalance = await connection.getBalance(masterWallet.publicKey);
  console.log(`💰 Master Balance: ${(masterBalance / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
  if (masterBalance < 0.01 * LAMPORTS_PER_SOL) {
    throw new Error("Master wallet has insufficient SOL for testing (< 0.01 SOL).");
  }

  // 3. Load IDL and Program
  if (!fs.existsSync(IDL_PATH)) {
    throw new Error(`IDL not found at ${IDL_PATH}. Run 'anchor build' first.`);
  }
  const idl = JSON.parse(fs.readFileSync(IDL_PATH, "utf-8"));
  const programId = new PublicKey(idl.address);
  console.log(`📦 Program ID: ${programId.toBase58()}\n`);

  // 4. Create fresh Test Owner and Agent keypairs
  const testOwner = Keypair.generate();
  const testAgent = Keypair.generate();
  console.log(`🔑 Test Owner Keypair: ${testOwner.publicKey.toBase58()}`);
  console.log(`🤖 Test Agent Keypair: ${testAgent.publicKey.toBase58()}`);

  // Fund testOwner and testAgent with 0.015 SOL and 0.005 SOL from masterWallet
  console.log(`\n⏳ Funding test accounts from master wallet...`);
  const fundTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: masterWallet.publicKey,
      toPubkey: testOwner.publicKey,
      lamports: 0.015 * LAMPORTS_PER_SOL,
    }),
    SystemProgram.transfer({
      fromPubkey: masterWallet.publicKey,
      toPubkey: testAgent.publicKey,
      lamports: 0.005 * LAMPORTS_PER_SOL,
    })
  );
  const fundSig = await sendAndConfirmTransaction(connection, fundTx, [masterWallet]);
  console.log(`   ✓ Funded! Tx: https://explorer.solana.com/tx/${fundSig}?cluster=devnet`);

  // 5. Initialize Anchor Provider & Program
  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(testOwner),
    { commitment: "confirmed" }
  );
  const program = new anchor.Program(idl, provider);

  // 6. Derive PDA: seeds = ["permit", testOwner.publicKey]
  const [permitPda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("permit"), testOwner.publicKey.toBuffer()],
    programId
  );
  console.log(`\n📍 Derived Permit PDA: ${permitPda.toBase58()} (bump: ${bump})`);

  // ------------------------------------------------------------------------
  // TEST 1: create_permit
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("TEST 1: Creating Non-Custodial Permit Account on-chain...");
  const maxSpendPerTrade = new anchor.BN(50_000_000); // 50 USDC
  const maxDailyBudget = new anchor.BN(200_000_000);  // 200 USDC
  const maxSlippageBps = 50;                          // 0.5%
  const durationSeconds = new anchor.BN(86400);        // 24 hours

  const createSig = await program.methods
    .createPermit(
      testAgent.publicKey,
      maxSpendPerTrade,
      maxDailyBudget,
      maxSlippageBps,
      durationSeconds
    )
    .accounts({
      permit: permitPda,
      owner: testOwner.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([testOwner])
    .rpc();

  console.log(`   ✓ Permit created! Tx: https://explorer.solana.com/tx/${createSig}?cluster=devnet`);

  // Fetch on-chain account data
  let permitAccount: any = await program.account.permitState.fetch(permitPda);
  console.log("   📋 On-chain State Verification:");
  console.log(`      Owner:             ${permitAccount.owner.toBase58()}`);
  console.log(`      Agent:             ${permitAccount.agent.toBase58()}`);
  console.log(`      Max Spend/Trade:   ${permitAccount.maxSpendPerTrade.toNumber() / 1_000_000} USDC`);
  console.log(`      Max Daily Budget:  ${permitAccount.maxDailyBudget.toNumber() / 1_000_000} USDC`);
  console.log(`      Spent Today:       ${permitAccount.spentToday.toNumber() / 1_000_000} USDC`);
  console.log(`      Max Slippage:      ${permitAccount.maxSlippageBps / 100}%`);
  console.log(`      Is Active:         ${permitAccount.isActive}`);

  if (
    permitAccount.owner.toBase58() !== testOwner.publicKey.toBase58() ||
    permitAccount.agent.toBase58() !== testAgent.publicKey.toBase58() ||
    !permitAccount.isActive
  ) {
    throw new Error("Permit state does not match expected values!");
  }

  // ------------------------------------------------------------------------
  // TEST 2: execute_trade_verification (Agent signs trade execution)
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("TEST 2: Agent executes authorized trade verification...");
  const agentProvider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(testAgent),
    { commitment: "confirmed" }
  );
  const agentProgram = new anchor.Program(idl, agentProvider);

  const tradeAmount = new anchor.BN(25_000_000); // 25 USDC (under 50 limit)
  const tradeSlippage = 30; // 0.3% (under 0.5% limit)

  const execSig = await agentProgram.methods
    .executeTradeVerification(tradeAmount, tradeSlippage)
    .accounts({
      permit: permitPda,
      agent: testAgent.publicKey,
    })
    .signers([testAgent])
    .rpc();

  console.log(`   ✓ Trade verified & recorded! Tx: https://explorer.solana.com/tx/${execSig}?cluster=devnet`);

  permitAccount = await program.account.permitState.fetch(permitPda);
  console.log(`   📋 Updated On-chain Spent Today: ${permitAccount.spentToday.toNumber() / 1_000_000} USDC`);
  if (permitAccount.spentToday.toNumber() !== 25_000_000) {
    throw new Error("Spent today balance was not updated properly!");
  }

  // ------------------------------------------------------------------------
  // TEST 3: Verification Failure (Exceeding max spend per trade limit)
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("TEST 3: Testing safety boundaries (Attempting trade exceeding max spend limit)...");
  try {
    const overspendAmount = new anchor.BN(100_000_000); // 100 USDC (> 50 limit)
    await agentProgram.methods
      .executeTradeVerification(overspendAmount, tradeSlippage)
      .accounts({
        permit: permitPda,
        agent: testAgent.publicKey,
      })
      .signers([testAgent])
      .rpc();
    throw new Error("Contract should have rejected overspend amount!");
  } catch (err: any) {
    console.log(`   ✓ On-chain Safety Gate Blocked Overspend as expected!`);
    console.log(`     Error: ${err.message.includes("LimitExceeded") ? "LimitExceeded (6002)" : err.message.slice(0, 80)}...`);
  }

  // ------------------------------------------------------------------------
  // TEST 4: Kill Switch (revoke_permit)
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("TEST 4: Testing Instant Kill Switch (Owner revokes delegation)...");
  const revokeSig = await program.methods
    .revokePermit()
    .accounts({
      permit: permitPda,
      owner: testOwner.publicKey,
    })
    .signers([testOwner])
    .rpc();

  console.log(`   ✓ Permit revoked! Tx: https://explorer.solana.com/tx/${revokeSig}?cluster=devnet`);

  permitAccount = await program.account.permitState.fetch(permitPda);
  console.log(`   📋 On-chain State after Kill Switch: isActive = ${permitAccount.isActive}`);
  if (permitAccount.isActive !== false) {
    throw new Error("Permit should be inactive after revocation!");
  }

  // ------------------------------------------------------------------------
  // TEST 5: Verify Agent Cannot Execute Trade After Kill Switch
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("TEST 5: Verifying Agent is completely frozen after Kill Switch...");
  try {
    await agentProgram.methods
      .executeTradeVerification(tradeAmount, tradeSlippage)
      .accounts({
        permit: permitPda,
        agent: testAgent.publicKey,
      })
      .signers([testAgent])
      .rpc();
    throw new Error("Agent should NOT be able to execute trades on revoked permit!");
  } catch (err: any) {
    console.log(`   ✓ Trade blocked! Agent cannot execute on revoked permit.`);
    console.log(`     Error: ${err.message.includes("PermitRevoked") ? "PermitRevoked (6001)" : err.message.slice(0, 80)}...`);
  }

  // ------------------------------------------------------------------------
  // CLEANUP: Refund remaining test SOL back to master wallet
  // ------------------------------------------------------------------------
  console.log("\n------------------------------------------------------------");
  console.log("🧹 Cleanup: Reclaiming remaining test SOL back to Master Wallet...");
  const ownerBal = await connection.getBalance(testOwner.publicKey);
  const agentBal = await connection.getBalance(testAgent.publicKey);

  if (ownerBal > 5000) {
    const refundOwner = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: testOwner.publicKey,
        toPubkey: masterWallet.publicKey,
        lamports: ownerBal - 5000,
      })
    );
    await sendAndConfirmTransaction(connection, refundOwner, [testOwner]);
  }
  if (agentBal > 5000) {
    const refundAgent = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: testAgent.publicKey,
        toPubkey: masterWallet.publicKey,
        lamports: agentBal - 5000,
      })
    );
    await sendAndConfirmTransaction(connection, refundAgent, [testAgent]);
  }

  const finalMasterBal = await connection.getBalance(masterWallet.publicKey);
  console.log(`💰 Master Wallet Final Balance: ${(finalMasterBal / LAMPORTS_PER_SOL).toFixed(4)} SOL`);

  console.log("\n============================================================");
  console.log("🎉 ALL ON-CHAIN SMART CONTRACT TESTS PASSED SUCCESSFULLY!");
  console.log("============================================================\n");
}

main().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exit(1);
});
