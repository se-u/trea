import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import bs58 from "bs58";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  DEVNET_PROGRAM_ID,
  Raydium,
  TxVersion,
  getCpmmPdaAmmConfigId,
  getCpmmPdaPoolId,
  parseBigNumberish,
  type ApiCpmmConfigInfo,
} from "@raydium-io/raydium-sdk-v2";
import { PacificaClient } from "../services/pacifica-client.js";
import { TOKEN_MINTS } from "../services/raydium-client.js";
import { DEVNET_SPL_MINTS } from "../services/wallet-transfer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POOLS_OUTPUT_PATH = path.resolve(__dirname, "../../.data/raydium-devnet-pools.json");

export interface BootstrappedPoolRecord {
  pair: string;
  poolId: string;
  mintA: string;
  mintB: string;
  amountA: string;
  amountB: string;
  status: "created" | "already_exists" | "dry_run";
  txId?: string;
}

function loadPayerKeypair(): Keypair {
  const envKey = process.env.DEV_WALLET_PRIVATE_KEY?.trim();
  if (envKey) {
    if (envKey.startsWith("[") && envKey.endsWith("]")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(envKey)));
    }
    return Keypair.fromSecretKey(bs58.decode(envKey));
  }

  const idPath = path.join(os.homedir(), ".config", "solana", "id.json");
  if (!fs.existsSync(idPath)) {
    throw new Error(
      `No DEV_WALLET_PRIVATE_KEY env var and no Solana CLI keypair at ${idPath}`
    );
  }
  const raw = JSON.parse(fs.readFileSync(idPath, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function sortMintsCanonical(a: PublicKey, b: PublicKey): [PublicKey, PublicKey] {
  return Buffer.compare(a.toBuffer(), b.toBuffer()) <= 0 ? [a, b] : [b, a];
}

async function resolveDevnetFeeConfig(
  connection: Connection,
  raydium: Raydium
): Promise<ApiCpmmConfigInfo> {
  const configs = await raydium.api.getCpmmConfigs();
  if (!configs.length) {
    throw new Error("Raydium Devnet API returned no CPMM fee configs");
  }
  const selected = { ...configs[0] };
  const apiConfigPubkey = new PublicKey(selected.id);
  const existing = await connection.getAccountInfo(apiConfigPubkey);
  if (!existing) {
    const devnetConfigPda = getCpmmPdaAmmConfigId(
      DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM,
      selected.index
    ).publicKey;
    selected.id = devnetConfigPda.toBase58();
  }
  return selected;
}

async function ensureSplSeedBalance(params: {
  connection: Connection;
  payer: Keypair;
  mint: PublicKey;
  decimals: number;
  requiredAtomic: bigint;
  dryRun: boolean;
}): Promise<void> {
  const ata = getAssociatedTokenAddressSync(params.mint, params.payer.publicKey);
  let current = 0n;
  try {
    const acc = await getAccount(params.connection, ata);
    current = acc.amount;
  } catch {
    current = 0n;
  }

  if (current >= params.requiredAtomic || params.dryRun) {
    return;
  }

  const deficit = params.requiredAtomic - current;
  const { Transaction, sendAndConfirmTransaction } = await import("@solana/web3.js");
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(
      params.payer.publicKey,
      ata,
      params.payer.publicKey,
      params.mint
    ),
    createMintToInstruction(
      params.mint,
      ata,
      params.payer.publicKey,
      deficit
    )
  );
  await sendAndConfirmTransaction(params.connection, tx, [params.payer]);
}

async function bootstrapPoolPair(params: {
  connection: Connection;
  raydium: Raydium;
  payer: Keypair;
  feeConfig: ApiCpmmConfigInfo;
  pair: string;
  tokenA: { address: string; decimals: number; amountUi: number; isNativeSol?: boolean };
  tokenB: { address: string; decimals: number; amountUi: number; isNativeSol?: boolean };
  dryRun: boolean;
}): Promise<BootstrappedPoolRecord> {
  const programId = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
  const configPubkey = new PublicKey(params.feeConfig.id);
  const pubA = new PublicKey(params.tokenA.address);
  const pubB = new PublicKey(params.tokenB.address);
  const [sortedA, sortedB] = sortMintsCanonical(pubA, pubB);

  const poolId = getCpmmPdaPoolId(programId, configPubkey, sortedA, sortedB).publicKey;

  const atomicA = BigInt(Math.round(params.tokenA.amountUi * 10 ** params.tokenA.decimals));
  const atomicB = BigInt(Math.round(params.tokenB.amountUi * 10 ** params.tokenB.decimals));

  const existing = await params.connection.getAccountInfo(poolId);
  if (existing) {
    return {
      pair: params.pair,
      poolId: poolId.toBase58(),
      mintA: params.tokenA.address,
      mintB: params.tokenB.address,
      amountA: atomicA.toString(),
      amountB: atomicB.toString(),
      status: "already_exists",
    };
  }

  if (params.dryRun) {
    return {
      pair: params.pair,
      poolId: poolId.toBase58(),
      mintA: params.tokenA.address,
      mintB: params.tokenB.address,
      amountA: atomicA.toString(),
      amountB: atomicB.toString(),
      status: "dry_run",
    };
  }

  if (!params.tokenA.isNativeSol) {
    await ensureSplSeedBalance({
      connection: params.connection,
      payer: params.payer,
      mint: pubA,
      decimals: params.tokenA.decimals,
      requiredAtomic: atomicA,
      dryRun: params.dryRun,
    });
  }
  if (!params.tokenB.isNativeSol) {
    await ensureSplSeedBalance({
      connection: params.connection,
      payer: params.payer,
      mint: pubB,
      decimals: params.tokenB.decimals,
      requiredAtomic: atomicB,
      dryRun: params.dryRun,
    });
  }

  const { execute, extInfo } = await params.raydium.cpmm.createPool({
    programId,
    poolFeeAccount: DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_FEE_ACC,
    mintA: {
      address: params.tokenA.address,
      decimals: params.tokenA.decimals,
      programId: TOKEN_PROGRAM_ID.toBase58(),
    },
    mintB: {
      address: params.tokenB.address,
      decimals: params.tokenB.decimals,
      programId: TOKEN_PROGRAM_ID.toBase58(),
    },
    mintAAmount: parseBigNumberish(atomicA.toString()),
    mintBAmount: parseBigNumberish(atomicB.toString()),
    startTime: parseBigNumberish(0),
    feeConfig: params.feeConfig,
    associatedOnly: false,
    ownerInfo: {
      useSOLBalance: true,
    },
    txVersion: TxVersion.V0,
  });

  const { txId } = await execute({ sendAndConfirm: true });

  return {
    pair: params.pair,
    poolId: extInfo.address.poolId.toBase58(),
    mintA: params.tokenA.address,
    mintB: params.tokenB.address,
    amountA: atomicA.toString(),
    amountB: atomicB.toString(),
    status: "created",
    txId,
  };
}

export async function runDevnetPoolBootstrap(opts?: {
  dryRun?: boolean;
  seedSolAmount?: number;
  seedRayUsdValue?: number;
  usdcMint?: string;
  rayMint?: string;
}): Promise<BootstrappedPoolRecord[]> {
  const dryRun = opts?.dryRun ?? process.argv.includes("--dry-run");
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpcUrl, "confirmed");
  const payer = loadPayerKeypair();

  const solBalance = (await connection.getBalance(payer.publicKey)) / LAMPORTS_PER_SOL;
  const seedSolAmount = opts?.seedSolAmount ?? 0.5;
  const seedRayUsdValue = opts?.seedRayUsdValue ?? 500;
  const usdcMint = opts?.usdcMint || process.env.RAYDIUM_DEVNET_USDC_MINT || DEVNET_SPL_MINTS.dUSDC.mint;
  const rayMint = opts?.rayMint || process.env.RAYDIUM_DEVNET_RAY_MINT || DEVNET_SPL_MINTS.dRAY.mint;

  console.log(`Raydium Devnet CPMM Bootstrap (${dryRun ? "DRY RUN" : "LIVE"})`);
  console.log(`  Payer: ${payer.publicKey.toBase58()} (${solBalance.toFixed(4)} SOL)`);
  console.log(`  RPC:   ${rpcUrl}`);

  const pacifica = new PacificaClient();
  let solPriceUsd = 185;
  const rayPriceUsd = 2.5;
  try {
    const solPx = await pacifica.getPrice("SOL").catch(() => null);
    if (solPx?.mark && Number(solPx.mark) > 0) solPriceUsd = Number(solPx.mark);
  } catch {
    // Use fallback reference prices when Pacifica is offline
  }

  console.log(`  Live Prices -> SOL: $${solPriceUsd} | dRAY ref: $${rayPriceUsd}`);

  const raydium = await Raydium.load({
    owner: payer,
    connection,
    cluster: "devnet",
    disableFeatureCheck: true,
    disableLoadToken: true,
    blockhashCommitment: "confirmed",
  });

  const feeConfig = await resolveDevnetFeeConfig(connection, raydium);

  const solUsdcAmount = Number((seedSolAmount * solPriceUsd).toFixed(2));
  const rayAmount = Number((seedRayUsdValue / rayPriceUsd).toFixed(4));

  const results: BootstrappedPoolRecord[] = [];

  results.push(
    await bootstrapPoolPair({
      connection,
      raydium,
      payer,
      feeConfig,
      pair: "SOL/dUSDC",
      tokenA: {
        address: TOKEN_MINTS.SOL.mint,
        decimals: TOKEN_MINTS.SOL.decimals,
        amountUi: seedSolAmount,
        isNativeSol: true,
      },
      tokenB: {
        address: usdcMint,
        decimals: DEVNET_SPL_MINTS.dUSDC.decimals,
        amountUi: solUsdcAmount,
      },
      dryRun,
    })
  );

  results.push(
    await bootstrapPoolPair({
      connection,
      raydium,
      payer,
      feeConfig,
      pair: "dRAY/dUSDC",
      tokenA: {
        address: rayMint,
        decimals: DEVNET_SPL_MINTS.dRAY.decimals,
        amountUi: rayAmount,
      },
      tokenB: {
        address: usdcMint,
        decimals: DEVNET_SPL_MINTS.dUSDC.decimals,
        amountUi: seedRayUsdValue,
      },
      dryRun,
    })
  );

  if (!dryRun) {
    const dir = path.dirname(POOLS_OUTPUT_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      POOLS_OUTPUT_PATH,
      JSON.stringify(
        {
          cluster: "devnet",
          updatedAt: new Date().toISOString(),
          dUSDC: usdcMint,
          dRAY: rayMint,
          pools: results,
        },
        null,
        2
      )
    );
  }

  for (const rec of results) {
    console.log(
      `  [${rec.status}] ${rec.pair} -> poolId=${rec.poolId}${rec.txId ? ` tx=${rec.txId}` : ""}`
    );
  }
  console.log(`  To route standard USDC swaps through this pool: RAYDIUM_DEVNET_USDC_MINT=${usdcMint}`);

  return results;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  runDevnetPoolBootstrap().catch((err) => {
    console.error("Failed to bootstrap Raydium Devnet CPMM pools:", err);
    process.exit(1);
  });
}
