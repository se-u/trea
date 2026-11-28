import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAccount,
} from "@solana/spl-token";

export const DEVNET_SPL_MINTS = {
  USDC: {
    mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    decimals: 6,
  },
  dUSDC: {
    mint: "USDCoctVLVnvTXBEuP9s8hntucdJokbo17RwHuNXemT",
    decimals: 6,
  },
  dRAY: {
    mint: "DRay3aNHKdjZ4P4DoRnyxdKh6jBrf4HpjfDkQF7MFPpR",
    decimals: 6,
  },
  USDP: {
    mint: "USDPqRbLidFGufty2s3oizmDEKdqx7ePTqzDMbf5ZKM",
    decimals: 6,
  },
} as const;

export type SupportedSplAsset = keyof typeof DEVNET_SPL_MINTS;
export type SupportedTransferAsset = "SOL" | SupportedSplAsset;

export interface SPLBalances {
  dUSDC: number;
  usdc: number;
  dRAY: number;
  usdp: number;
}

export const SOL_TRANSFER_FEE_BUFFER_LAMPORTS = 10_000;

export interface TransferAssetResult {
  success: boolean;
  asset: SupportedTransferAsset;
  mint?: string;
  amount: number;
  destinationAddress: string;
  agentAddress: string;
  txSignature: string;
  explorerUrl: string;
}

const SPL_TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/**
 * Handles Devnet SPL balance queries and non-custodial outbound transfers
 * of native SOL and real Devnet SPL tokens (USDC, dUSDC, dRAY) from Agent Wallets.
 */
export class WalletTransferService {
  private connection: Connection;

  constructor(opts?: { rpcUrl?: string; connection?: Connection }) {
    this.connection =
      opts?.connection ||
      new Connection(
        opts?.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
        {
          commitment: "confirmed",
          disableRetryOnRateLimit: true,
        }
      );
  }

  private async getTokenUiBalance(owner: PublicKey, mint: PublicKey, decimals: number): Promise<number> {
    try {
      const ata = getAssociatedTokenAddressSync(mint, owner);
      const account = await getAccount(this.connection, ata);
      return Number(account.amount) / Math.pow(10, decimals);
    } catch {
      return 0;
    }
  }

  async getSplBalances(agentAddress: string): Promise<SPLBalances> {
    const owner = new PublicKey(agentAddress);

    // Prefer single batched RPC call over 4 sequential/parallel getAccount calls
    if (typeof (this.connection as any).getParsedTokenAccountsByOwner === "function") {
      try {
        const resp = await this.connection.getParsedTokenAccountsByOwner(owner, {
          programId: SPL_TOKEN_PROGRAM_ID,
        });
        const totals = new Map<string, number>();
        for (const item of resp.value) {
          const info = (item.account?.data as any)?.parsed?.info;
          const mint = info?.mint;
          const uiAmt = Number(info?.tokenAmount?.uiAmount ?? 0);
          if (mint && Number.isFinite(uiAmt)) {
            totals.set(mint, (totals.get(mint) ?? 0) + uiAmt);
          }
        }
        return {
          dUSDC: Number((totals.get(DEVNET_SPL_MINTS.dUSDC.mint) ?? 0).toFixed(4)),
          usdc: Number((totals.get(DEVNET_SPL_MINTS.USDC.mint) ?? 0).toFixed(4)),
          dRAY: Number((totals.get(DEVNET_SPL_MINTS.dRAY.mint) ?? 0).toFixed(4)),
          usdp: Number((totals.get(DEVNET_SPL_MINTS.USDP.mint) ?? 0).toFixed(4)),
        };
      } catch {
        // Fall through to individual ATA lookups on transient parse/RPC error
      }
    }

    const [dUSDC, usdc, dRAY, usdp] = await Promise.all([
      this.getTokenUiBalance(owner, new PublicKey(DEVNET_SPL_MINTS.dUSDC.mint), DEVNET_SPL_MINTS.dUSDC.decimals),
      this.getTokenUiBalance(owner, new PublicKey(DEVNET_SPL_MINTS.USDC.mint), DEVNET_SPL_MINTS.USDC.decimals),
      this.getTokenUiBalance(owner, new PublicKey(DEVNET_SPL_MINTS.dRAY.mint), DEVNET_SPL_MINTS.dRAY.decimals),
      this.getTokenUiBalance(owner, new PublicKey(DEVNET_SPL_MINTS.USDP.mint), DEVNET_SPL_MINTS.USDP.decimals),
    ]);
    return {
      dUSDC: Number(dUSDC.toFixed(4)),
      usdc: Number(usdc.toFixed(4)),
      dRAY: Number(dRAY.toFixed(4)),
      usdp: Number(usdp.toFixed(4)),
    };
  }

  private normalizeTransferAsset(raw: string): SupportedTransferAsset {
    const clean = (raw || "").trim().toLowerCase();
    if (clean === "sol") return "SOL";
    if (clean === "usdc") return "USDC";
    if (clean === "dusdc") return "dUSDC";
    if (clean === "dray") return "dRAY";
    if (clean === "usdp") return "USDP";
    throw new Error(`Unsupported asset for transfer: "${raw}"`);
  }

  /**
   * Transfers native SOL or Devnet SPL tokens (USDC, dUSDC, dRAY) out of an Agent Wallet
   * to an external Solana address after validating recipient, balance, and fee buffer.
   */
  async transferAsset(params: {
    fromKeypair: Keypair;
    destinationAddress: string;
    asset: string;
    amountToken?: number;
    sendAll?: boolean;
  }): Promise<TransferAssetResult> {
    const trimmedDest = typeof params.destinationAddress === "string" ? params.destinationAddress.trim() : "";
    if (!trimmedDest) {
      throw new Error("Invalid destination Solana address: empty address");
    }

    let destPubkey: PublicKey;
    try {
      destPubkey = new PublicKey(trimmedDest);
    } catch {
      throw new Error(`Invalid destination Solana address: "${params.destinationAddress}"`);
    }

    const fromPubkey = params.fromKeypair.publicKey;
    if (fromPubkey.toBase58() === destPubkey.toBase58()) {
      throw new Error("Cannot transfer to the same Agent Wallet address (self-transfer)");
    }

    const token = this.normalizeTransferAsset(params.asset);
    const sendAll = Boolean(params.sendAll);

    if (!sendAll) {
      if (typeof params.amountToken !== "number" || !Number.isFinite(params.amountToken) || params.amountToken <= 0) {
        throw new Error("Transfer amountToken must be a positive number when sendAll is false");
      }
    }

    if (token === "SOL") {
      const lamports = await this.connection.getBalance(fromPubkey);
      let transferLamports: number;
      let resolvedAmount: number;

      if (sendAll) {
        if (lamports <= SOL_TRANSFER_FEE_BUFFER_LAMPORTS) {
          throw new Error(
            `Insufficient Devnet SOL balance for transfer (${(lamports / LAMPORTS_PER_SOL).toFixed(6)} SOL available; requires > ${(SOL_TRANSFER_FEE_BUFFER_LAMPORTS / LAMPORTS_PER_SOL).toFixed(6)} SOL fee buffer)`
          );
        }
        transferLamports = lamports - SOL_TRANSFER_FEE_BUFFER_LAMPORTS;
        resolvedAmount = Number((transferLamports / LAMPORTS_PER_SOL).toFixed(9));
      } else {
        transferLamports = Math.round(params.amountToken! * LAMPORTS_PER_SOL);
        if (transferLamports <= 0) {
          throw new Error("Transfer amount too small for SOL");
        }
        if (lamports < transferLamports + SOL_TRANSFER_FEE_BUFFER_LAMPORTS) {
          throw new Error(
            `Insufficient Devnet SOL balance: ${(lamports / LAMPORTS_PER_SOL).toFixed(6)} SOL available, need ${((transferLamports + SOL_TRANSFER_FEE_BUFFER_LAMPORTS) / LAMPORTS_PER_SOL).toFixed(6)} SOL (including fee buffer)`
          );
        }
        resolvedAmount = params.amountToken!;
      }

      const tx = new Transaction();
      tx.feePayer = fromPubkey;
      tx.add(
        SystemProgram.transfer({
          fromPubkey,
          toPubkey: destPubkey,
          lamports: transferLamports,
        })
      );

      const txSignature = await sendAndConfirmTransaction(
        this.connection,
        tx,
        [params.fromKeypair],
        { commitment: "confirmed" }
      );

      return {
        success: true,
        asset: "SOL",
        amount: resolvedAmount,
        destinationAddress: destPubkey.toBase58(),
        agentAddress: fromPubkey.toBase58(),
        txSignature,
        explorerUrl: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
      };
    }

    const spec = DEVNET_SPL_MINTS[token];
    const mintPubkey = new PublicKey(spec.mint);
    const fromAta = getAssociatedTokenAddressSync(mintPubkey, fromPubkey);
    const toAta = getAssociatedTokenAddressSync(mintPubkey, destPubkey);

    let rawBalance = 0n;
    try {
      rawBalance = (await getAccount(this.connection, fromAta)).amount;
    } catch {
      rawBalance = 0n;
    }

    let atomicAmount: bigint;
    let resolvedAmount: number;
    if (sendAll) {
      if (rawBalance <= 0n) {
        throw new Error(`Insufficient ${token} balance on Devnet (0 available)`);
      }
      atomicAmount = rawBalance;
      resolvedAmount = Number(rawBalance) / Math.pow(10, spec.decimals);
    } else {
      atomicAmount = BigInt(Math.round(params.amountToken! * Math.pow(10, spec.decimals)));
      if (atomicAmount <= 0n) {
        throw new Error(`Transfer amount too small for ${token}`);
      }
      const uiBalance = Number(rawBalance) / Math.pow(10, spec.decimals);
      if (rawBalance < atomicAmount) {
        throw new Error(
          `Insufficient ${token} balance on Devnet (${uiBalance} available, need ${params.amountToken})`
        );
      }
      resolvedAmount = params.amountToken!;
    }

    const senderLamports = await this.connection.getBalance(fromPubkey);
    if (senderLamports < SOL_TRANSFER_FEE_BUFFER_LAMPORTS) {
      throw new Error(
        `Insufficient SOL balance for transaction fee (${(senderLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL available, need at least ${(SOL_TRANSFER_FEE_BUFFER_LAMPORTS / LAMPORTS_PER_SOL).toFixed(6)} SOL)`
      );
    }

    const tx = new Transaction();
    tx.feePayer = fromPubkey;
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        fromPubkey,
        toAta,
        destPubkey,
        mintPubkey
      ),
      createTransferInstruction(fromAta, toAta, fromPubkey, atomicAmount)
    );

    const txSignature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [params.fromKeypair],
      { commitment: "confirmed" }
    );

    return {
      success: true,
      asset: token,
      mint: spec.mint,
      amount: resolvedAmount,
      destinationAddress: destPubkey.toBase58(),
      agentAddress: fromPubkey.toBase58(),
      txSignature,
      explorerUrl: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
    };
  }
}
