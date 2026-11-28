import fs from "fs";
import path from "path";
import os from "os";
import { Keypair, Connection, LAMPORTS_PER_SOL } from "@solana/web3.js";

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58encode(buffer: Uint8Array): string {
  let n = BigInt(0);
  for (const byte of buffer) {
    n = (n << BigInt(8)) + BigInt(byte);
  }
  let result = "";
  while (n > BigInt(0)) {
    const rem = Number(n % BigInt(58));
    n = n / BigInt(58);
    result = B58_ALPHABET[rem] + result;
  }
  for (const byte of buffer) {
    if (byte === 0) {
      result = "1" + result;
    } else {
      break;
    }
  }
  return result;
}

function b58decode(str: string): Uint8Array {
  let n = BigInt(0);
  for (const char of str) {
    const idx = B58_ALPHABET.indexOf(char);
    if (idx === -1) throw new Error(`Invalid Base58 character: ${char}`);
    n = n * BigInt(58) + BigInt(idx);
  }
  const hex = n.toString(16);
  const paddedHex = hex.length % 2 === 0 ? hex : "0" + hex;
  const bytes: number[] = [];
  for (let i = 0; i < paddedHex.length; i += 2) {
    bytes.push(parseInt(paddedHex.slice(i, i + 2), 16));
  }
  for (const char of str) {
    if (char === "1") {
      bytes.unshift(0);
    } else {
      break;
    }
  }
  return new Uint8Array(bytes);
}

function parsePrivateKey(rawInput: string): Keypair {
  const trimmed = rawInput.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const bytes = Uint8Array.from(JSON.parse(trimmed));
    return Keypair.fromSecretKey(bytes);
  } else {
    const bytes = b58decode(trimmed);
    return Keypair.fromSecretKey(bytes);
  }
}

async function main() {
  const arg = process.argv[2] || process.env.DEV_WALLET_PRIVATE_KEY;
  const idJsonPath = path.join(os.homedir(), ".config", "solana", "id.json");

  // If no arg or --export, export the existing ~/.config/solana/id.json
  if (!arg || arg === "--export") {
    if (!fs.existsSync(idJsonPath)) {
      console.error(`❌ Keypair not found at ${idJsonPath}`);
      process.exit(1);
    }
    const raw = JSON.parse(fs.readFileSync(idJsonPath, "utf-8"));
    const keypair = Keypair.fromSecretKey(Uint8Array.from(raw));
    const b58Key = b58encode(keypair.secretKey);

    console.log(`\n======================================================`);
    console.log(`🔑 SOLANA DEVNET KEYPAIR (FROM ~/.config/solana/id.json)`);
    console.log(`======================================================`);
    console.log(`📁 File:        ${idJsonPath}`);
    console.log(`📍 Public Key:  ${keypair.publicKey.toBase58()}`);
    console.log(`🔐 Private Key: ${b58Key}`);
    console.log(`======================================================`);
    console.log(`ℹ️  Import private key di Phantom/Solflare/Backpack:`);
    console.log(`   Pilih "Add / Connect Wallet" -> "Import Private Key" -> paste Base58 di atas.`);

    const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
    try {
      const conn = new Connection(rpcUrl, "confirmed");
      const lamports = await conn.getBalance(keypair.publicKey);
      console.log(`💰 Saldo Devnet saat ini: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
    } catch {
      // offline / rpc rate limit
    }
    return;
  }

  // Import mode
  try {
    const keypair = parsePrivateKey(arg);
    const pubkey = keypair.publicKey.toBase58();
    const solanaConfigDir = path.dirname(idJsonPath);
    if (!fs.existsSync(solanaConfigDir)) {
      fs.mkdirSync(solanaConfigDir, { recursive: true });
    }
    fs.writeFileSync(idJsonPath, JSON.stringify(Array.from(keypair.secretKey)));
    console.log(`\n✅ Dev wallet successfully configured!`);
    console.log(`📁 Saved to: ${idJsonPath}`);
    console.log(`🔑 Wallet Public Key: ${pubkey}`);
    console.log(`🔐 Private Key (Base58): ${b58encode(keypair.secretKey)}`);
  } catch (err: any) {
    console.error("❌ Failed to parse or save private key:", err.message);
    process.exit(1);
  }
}

main();
