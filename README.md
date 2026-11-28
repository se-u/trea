# Treasol — Solana Natural Language Trading Agent

Non-custodial AI trading terminal on Solana combining a natural-language strategy parser, Zod-validated schema execution, simulated paper trading, Raydium Devnet CLMM spot swaps, Pacifica Testnet perpetuals, SPL Memo provenance proofs, and an Anchor on-chain spending permit with an instant kill switch.

## Repository Structure

```text
solana-trading-agent/
├── backend/                  # solana-trading-backend (Hono HTTP API, MCP server, SQLite, strategy runner)
├── web/                      # trading-web (React 18 + Vite + TradingView Lightweight Charts)
├── programs/strategy-permit/ # Anchor Rust program enforcing per-trade & daily spending limits
├── shared/                   # Shared TypeScript types and strategy/permit fixtures
├── tests/                    # Contract & fixture compatibility tests
├── bruno/                    # Bruno API collection for backend endpoints
├── Anchor.toml               # Anchor workspace config (Devnet / Localnet)
├── package.json              # Root pnpm workspace scripts
└── pnpm-workspace.yaml       # Workspace packages: backend, web
```

## Prerequisites

- **Node.js** `>= 20` and **pnpm** (`v11+` recommended; `corepack enable`)
- **Solana CLI** and **Anchor CLI** (`0.30.x`, optional — required only for building/deploying `strategy_permit` on-chain)
- **Bruno CLI** (`bru`, optional — required only for `pnpm test:api`)

## Quick Setup

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure environment variables

Copy both environment templates:

```bash
cp backend/.env.example backend/.env
cp web/.env.example web/.env
```

#### Backend (`backend/.env`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3001` | HTTP API server port |
| `SOLANA_NETWORK` | No | `devnet` | Network identifier (`devnet` or `mainnet-beta`) |
| `SOLANA_CLUSTER` | No | `devnet` | Cluster selector (`devnet` or `mainnet-beta`) |
| `SOLANA_RPC_URL` | No | `https://api.devnet.solana.com` | Solana JSON-RPC endpoint |
| `SWAP_PROVIDER` | No | `auto` | Spot swap routing mode |
| `GEMINI_API_KEY` | No | *(empty)* | Gemini API key for LLM strategy/chat tool calling (falls back to deterministic parser when unset) |
| `CEREBRAS_API_KEY` | No | *(empty)* | Cerebras API key for `gpt-oss-120b` / `qwen-3.8-27b` inference |
| `DEV_WALLET_PRIVATE_KEY` | No | *(empty)* | Base58 or JSON byte-array keypair for Devnet setup scripts / server signer fallback |
| `RAYDIUM_DEVNET_TRADE_API_URL` | No | `https://transaction-v1-devnet.raydium.io` | Override Raydium Devnet Trade API base URL |
| `RAYDIUM_DEVNET_USDC_MINT` | No | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | Override Devnet USDC mint |
| `RAYDIUM_DEVNET_CLMM_DIRECT` | No | `true` | Set to `false` to bypass direct Devnet CLMM swap builder |
| `RAYDIUM_DEVNET_MAX_PRICE_IMPACT_PCT` | No | `50` | Max allowed price impact % for shallow Devnet pools |
| `PACIFICA_API_URL` | No | `https://test-api.pacifica.fi` | Override Pacifica perps API base URL |
| `PACIFICA_PROGRAM_ID` | No | *(IDL default)* | Override Pacifica Solana deposit program ID |
| `PACIFICA_USDC_MINT` | No | *(Testnet USDP)* | Override Pacifica margin token mint |
| `POLLAR_SECRET_KEY` | No | *(empty)* | Pollar Server API (`/v3`) secret key for verifying Pollar wallets & deposits |
| `POLLAR_SERVER_API_URL` | No | `https://server.api.pollar.xyz/v3` | Pollar Server API base URL |
| `POLLAR_MCP_GATEWAY_URL` | No | `https://mcp.api.pollar.xyz/mcp` | Pollar MCP gateway URL |
| `TREASOL_TREASURY_ADDRESS` | No | *(deterministic devnet keypair)* | Treasury wallet receiving AI credit top-up payments |

#### Frontend (`web/.env`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `VITE_API_BASE_URL` | No | `http://localhost:3001` | Backend HTTP API base URL |
| `VITE_POLLAR_PUBLISHABLE_KEY` | No | *(empty)* | Pollar SDK publishable key (`pub_testnet_...` for Devnet). Enables Google/Email login and sponsored SPL deposits |

For Pollar Devnet deposits, configure your Pollar Dashboard app with Solana Devnet enabled, sponsor transfers turned on, and the Devnet mints listed in [web/.env.example](web/.env.example) (`USDC`, `dUSDC`, `dRAY`).

### 3. Run locally

Start the backend API and frontend dev server in separate terminals:

```bash
# Terminal 1: Backend API on http://localhost:3001 (SQLite stored in backend/.data/)
pnpm dev:backend

# Terminal 2: Frontend Vite dev server (default http://localhost:5173)
pnpm dev:web
```

## Available Scripts

Run from the repository root:

| Command | Description |
| --- | --- |
| `pnpm dev:backend` | Start `solana-trading-backend` with `tsx watch` on port `3001` |
| `pnpm dev:web` | Start `trading-web` Vite dev server |
| `pnpm build` | Typecheck and build `trading-web` (`web/dist`) |
| `pnpm typecheck` | Alias for `pnpm build:web` |
| `pnpm test` | Run backend unit & integration test suite (`vitest run`, 19 files) |
| `pnpm seed` | Seed built-in strategies and fixtures into SQLite |
| `pnpm test:api` | Run Bruno API tests in `bruno/` against `--env local` |
| `pnpm --filter solana-trading-backend mcp` | Launch the standalone stdio MCP server (`backend/src/mcp-server.ts`) |

## On-Chain Program & Persistence Notes

- **Program Name:** `strategy_permit`
- **Program ID (Devnet / Localnet):** `AbnSM5AnHMmLEymv2KbEYWK8VVSZUouDnSVVpKhnLUWe`
- **Local Data & Secrets:** Embedded agent wallet keys and SQLite state are stored locally under `backend/.data/` (`agent-wallets.json`, `treasol.sqlite`) and are excluded by [.gitignore](.gitignore).
- **Anchor IDL:** `backend/src/services/permit-service.ts` looks for `target/idl/strategy_permit.json`. Run `anchor build` if you need to regenerate local Anchor build artifacts; when absent or offline, the backend falls back gracefully to deterministic PDA derivation and local permit persistence.
