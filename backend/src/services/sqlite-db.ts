import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { Strategy, StrategySchema } from "../schemas/strategy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "../../.data");
const DEFAULT_DB_PATH = path.join(DATA_DIR, "treasol.sqlite");
const LEGACY_WALLETS_JSON = path.join(DATA_DIR, "agent-wallets.json");
const LEGACY_SECURITY_JSON = path.join(DATA_DIR, "security-settings.json");

export interface StoredAgentWalletRow {
  ownerAddress: string;
  agentPublicKey: string;
  secretKeyBase58: string;
  label: string;
  shortTag: string;
  isActive: boolean;
  createdAt: string;
}

export interface StoredSecurityRow {
  ownerAddress: string;
  agentAddress?: string;
  pdaAddress: string;
  isActive: boolean;
  isRevoked?: boolean;
  executionMode: "ask" | "auto";
  maxSpendPerTradeUsd: number;
  maxDailyBudgetUsd: number;
  spentTodayUsd: number;
  spentDateKey: string;
  maxSlippageBps: number;
  txSignature?: string;
  explorerUrl: string;
  updatedAt: string;
}

export interface StoredNotificationRow {
  id: string;
  ownerAddress: string;
  strategyId: string;
  status: "executed" | "failed" | "completed";
  title: string;
  message: string;
  explorerUrl?: string;
  dedupeKey: string;
  isRead: boolean;
  createdAt: string;
}

export interface StoredAiCreditRow {
  ownerAddress: string;
  credits: number;
  dailyGrantDate: string;
  totalSpent: number;
  updatedAt: string;
}

export interface StoredCreditPurchaseRow {
  txSignature: string;
  ownerAddress: string;
  packageId: string;
  credits: number;
  amountSol: number;
  paymentSource: string;
  payerAddress: string;
  treasuryAddress: string;
  explorerUrl: string;
  createdAt: string;
}

export class TreasolDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath?: string) {
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    this.dbPath = dbPath || (isTestEnv ? ":memory:" : DEFAULT_DB_PATH);

    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();

    if (this.dbPath !== ":memory:" && !isTestEnv) {
      this.migrateLegacyJsonFiles();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS agent_wallets (
        agent_public_key TEXT PRIMARY KEY,
        owner_address TEXT NOT NULL,
        secret_key_base58 TEXT NOT NULL,
        label TEXT NOT NULL,
        short_tag TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_wallets_owner ON agent_wallets(owner_address);

      CREATE TABLE IF NOT EXISTS faucet_balances (
        wallet_address TEXT PRIMARY KEY,
        usdc_balance REAL NOT NULL DEFAULT 0,
        simulated_sol_balance REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS security_settings (
        owner_address TEXT PRIMARY KEY,
        agent_address TEXT,
        pda_address TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        is_revoked INTEGER NOT NULL DEFAULT 0,
        execution_mode TEXT NOT NULL DEFAULT 'ask',
        max_spend_per_trade_usd REAL NOT NULL,
        max_daily_budget_usd REAL NOT NULL,
        spent_today_usd REAL NOT NULL DEFAULT 0,
        spent_date_key TEXT NOT NULL,
        max_slippage_bps INTEGER NOT NULL DEFAULT 50,
        tx_signature TEXT,
        explorer_url TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        owner_address TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        explorer_url TEXT,
        dedupe_key TEXT NOT NULL UNIQUE,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_owner ON notifications(owner_address, created_at DESC);

      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
        wallet_address TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_trades (
        id TEXT PRIMARY KEY,
        strategy_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_paper_trades_strategy ON paper_trades(strategy_id);

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        owner_address TEXT NOT NULL,
        asset TEXT NOT NULL,
        venue TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_positions_owner ON positions(owner_address);

      CREATE TABLE IF NOT EXISTS cron_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        strategy_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cron_logs_strategy ON cron_logs(strategy_id);

      CREATE TABLE IF NOT EXISTS ai_credits (
        owner_address TEXT PRIMARY KEY,
        credits INTEGER NOT NULL DEFAULT 10,
        daily_grant_date TEXT NOT NULL,
        total_spent INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_credit_purchases (
        tx_signature TEXT PRIMARY KEY,
        owner_address TEXT NOT NULL,
        package_id TEXT NOT NULL,
        credits INTEGER NOT NULL,
        amount_sol REAL NOT NULL,
        payment_source TEXT NOT NULL,
        payer_address TEXT NOT NULL,
        treasury_address TEXT NOT NULL,
        explorer_url TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_credit_purchases_owner ON ai_credit_purchases(owner_address, created_at DESC);
    `);

    try {
      this.db.exec("ALTER TABLE security_settings ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ask'");
    } catch {
      // Column already exists
    }

    try {
      this.db.exec("ALTER TABLE security_settings ADD COLUMN is_revoked INTEGER NOT NULL DEFAULT 0");
    } catch {
      // Column already exists
    }

    try {
      this.db.exec("ALTER TABLE ai_credits ADD COLUMN credits INTEGER NOT NULL DEFAULT 10");
      this.db.exec(
        "UPDATE ai_credits SET credits = COALESCE(free_credits, 0) + COALESCE(paid_credits, 0)"
      );
    } catch {
      // Column already exists or fresh unified table
    }
  }

  private migrateLegacyJsonFiles(): void {
    try {
      const walletCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM agent_wallets").get() as { cnt: number };
      if (walletCount.cnt === 0 && fs.existsSync(LEGACY_WALLETS_JSON)) {
        const raw = JSON.parse(fs.readFileSync(LEGACY_WALLETS_JSON, "utf-8"));
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (entry?.ownerAddress && entry?.agentPublicKey && entry?.secretKeyBase58) {
              this.upsertAgentWallet({
                ownerAddress: entry.ownerAddress,
                agentPublicKey: entry.agentPublicKey,
                secretKeyBase58: entry.secretKeyBase58,
                label: entry.label || "Wallet 1",
                shortTag: entry.shortTag || "W1",
                isActive: entry.isActive ?? true,
                createdAt: entry.createdAt || new Date().toISOString(),
              });
            }
          }
        }
      }
    } catch {
      // Ignore legacy wallet migration error
    }

    try {
      const secCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM security_settings").get() as { cnt: number };
      if (secCount.cnt === 0 && fs.existsSync(LEGACY_SECURITY_JSON)) {
        const raw = JSON.parse(fs.readFileSync(LEGACY_SECURITY_JSON, "utf-8"));
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (entry?.ownerAddress && entry?.pdaAddress) {
              this.upsertSecuritySetting({
                ownerAddress: entry.ownerAddress,
                agentAddress: entry.agentAddress,
                pdaAddress: entry.pdaAddress,
                isActive: Boolean(entry.isActive),
                executionMode: entry.executionMode === "auto" ? "auto" : "ask",
                maxSpendPerTradeUsd: Number(entry.maxSpendPerTradeUsd) || 200,
                maxDailyBudgetUsd: Number(entry.maxDailyBudgetUsd) || 200,
                spentTodayUsd: Number(entry.spentTodayUsd) || 0,
                spentDateKey: entry.spentDateKey || new Date().toISOString().slice(0, 10),
                maxSlippageBps: Number(entry.maxSlippageBps) || 50,
                txSignature: entry.txSignature,
                explorerUrl: entry.explorerUrl || "",
                updatedAt: entry.updatedAt || new Date().toISOString(),
              });
            }
          }
        }
      }
    } catch {
      // Ignore legacy security migration error
    }
  }

  // --- Agent Wallets ---
  listAgentWallets(): StoredAgentWalletRow[] {
    const rows = this.db
      .prepare(
        "SELECT owner_address, agent_public_key, secret_key_base58, label, short_tag, is_active, created_at FROM agent_wallets ORDER BY created_at ASC"
      )
      .all() as any[];
    return rows.map((r) => ({
      ownerAddress: r.owner_address,
      agentPublicKey: r.agent_public_key,
      secretKeyBase58: r.secret_key_base58,
      label: r.label,
      shortTag: r.short_tag,
      isActive: Boolean(r.is_active),
      createdAt: r.created_at,
    }));
  }

  upsertAgentWallet(row: StoredAgentWalletRow): void {
    this.db
      .prepare(
        `INSERT INTO agent_wallets (agent_public_key, owner_address, secret_key_base58, label, short_tag, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_public_key) DO UPDATE SET
           owner_address = excluded.owner_address,
           secret_key_base58 = excluded.secret_key_base58,
           label = excluded.label,
           short_tag = excluded.short_tag,
           is_active = excluded.is_active`
      )
      .run(
        row.agentPublicKey,
        row.ownerAddress,
        row.secretKeyBase58,
        row.label,
        row.shortTag,
        row.isActive ? 1 : 0,
        row.createdAt
      );
  }

  deleteAgentWallet(agentPublicKey: string): void {
    this.db.prepare("DELETE FROM agent_wallets WHERE agent_public_key = ?").run(agentPublicKey);
  }

  // --- Faucet / Ledger Balances ---
  listBalances(): Array<{ walletAddress: string; usdcBalance: number; simulatedSolBalance: number }> {
    const rows = this.db
      .prepare("SELECT wallet_address, usdc_balance, simulated_sol_balance FROM faucet_balances")
      .all() as any[];
    return rows.map((r) => ({
      walletAddress: r.wallet_address,
      usdcBalance: Number(r.usdc_balance) || 0,
      simulatedSolBalance: Number(r.simulated_sol_balance) || 0,
    }));
  }

  upsertBalance(walletAddress: string, usdcBalance: number, simulatedSolBalance: number): void {
    this.db
      .prepare(
        `INSERT INTO faucet_balances (wallet_address, usdc_balance, simulated_sol_balance, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(wallet_address) DO UPDATE SET
           usdc_balance = excluded.usdc_balance,
           simulated_sol_balance = excluded.simulated_sol_balance,
           updated_at = excluded.updated_at`
      )
      .run(walletAddress, usdcBalance, simulatedSolBalance, new Date().toISOString());
  }

  // --- Security Settings / Permits ---
  listSecuritySettings(): StoredSecurityRow[] {
    const rows = this.db.prepare("SELECT * FROM security_settings").all() as any[];
    return rows.map((r) => ({
      ownerAddress: r.owner_address,
      agentAddress: r.agent_address || undefined,
      pdaAddress: r.pda_address,
      isActive: Boolean(r.is_active),
      isRevoked: Boolean(r.is_revoked),
      executionMode: r.execution_mode === "auto" ? "auto" : "ask",
      maxSpendPerTradeUsd: Number(r.max_spend_per_trade_usd),
      maxDailyBudgetUsd: Number(r.max_daily_budget_usd),
      spentTodayUsd: Number(r.spent_today_usd),
      spentDateKey: r.spent_date_key,
      maxSlippageBps: Number(r.max_slippage_bps),
      txSignature: r.tx_signature || undefined,
      explorerUrl: r.explorer_url,
      updatedAt: r.updated_at,
    }));
  }

  upsertSecuritySetting(row: StoredSecurityRow): void {
    this.db
      .prepare(
        `INSERT INTO security_settings (
           owner_address, agent_address, pda_address, is_active, is_revoked, execution_mode,
           max_spend_per_trade_usd, max_daily_budget_usd, spent_today_usd,
           spent_date_key, max_slippage_bps, tx_signature, explorer_url, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_address) DO UPDATE SET
           agent_address = excluded.agent_address,
           pda_address = excluded.pda_address,
           is_active = excluded.is_active,
           is_revoked = excluded.is_revoked,
           execution_mode = excluded.execution_mode,
           max_spend_per_trade_usd = excluded.max_spend_per_trade_usd,
           max_daily_budget_usd = excluded.max_daily_budget_usd,
           spent_today_usd = excluded.spent_today_usd,
           spent_date_key = excluded.spent_date_key,
           max_slippage_bps = excluded.max_slippage_bps,
           tx_signature = excluded.tx_signature,
           explorer_url = excluded.explorer_url,
           updated_at = excluded.updated_at`
      )
      .run(
        row.ownerAddress,
        row.agentAddress ?? null,
        row.pdaAddress,
        row.isActive ? 1 : 0,
        row.isRevoked ? 1 : 0,
        row.executionMode === "auto" ? "auto" : "ask",
        row.maxSpendPerTradeUsd,
        row.maxDailyBudgetUsd,
        row.spentTodayUsd,
        row.spentDateKey,
        row.maxSlippageBps,
        row.txSignature ?? null,
        row.explorerUrl,
        row.updatedAt
      );
  }

  // --- Notifications ---
  insertNotification(n: StoredNotificationRow): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO notifications (
           id, owner_address, strategy_id, status, title, message, explorer_url, dedupe_key, is_read, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        n.id,
        n.ownerAddress,
        n.strategyId,
        n.status,
        n.title,
        n.message,
        n.explorerUrl ?? null,
        n.dedupeKey,
        n.isRead ? 1 : 0,
        n.createdAt
      );
    return Number(res.changes) > 0;
  }

  listNotifications(ownerAddress?: string, limit: number = 50): StoredNotificationRow[] {
    const rows = ownerAddress
      ? (this.db
          .prepare(
            "SELECT * FROM notifications WHERE owner_address = ? OR owner_address = '' ORDER BY created_at DESC LIMIT ?"
          )
          .all(ownerAddress, limit) as any[])
      : (this.db
          .prepare("SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?")
          .all(limit) as any[]);
    return rows.map((r) => ({
      id: r.id,
      ownerAddress: r.owner_address,
      strategyId: r.strategy_id,
      status: r.status,
      title: r.title,
      message: r.message,
      explorerUrl: r.explorer_url || undefined,
      dedupeKey: r.dedupe_key,
      isRead: Boolean(r.is_read),
      createdAt: r.created_at,
    }));
  }

  markNotificationsRead(ownerAddress?: string, id?: string): void {
    if (id) {
      this.db.prepare("UPDATE notifications SET is_read = 1 WHERE id = ?").run(id);
      return;
    }
    if (ownerAddress) {
      this.db
        .prepare("UPDATE notifications SET is_read = 1 WHERE owner_address = ? OR owner_address = ''")
        .run(ownerAddress);
      return;
    }
    this.db.prepare("UPDATE notifications SET is_read = 1").run();
  }

  // --- Strategies ---
  listStrategies(): Strategy[] {
    const rows = this.db.prepare("SELECT data_json FROM strategies ORDER BY created_at DESC").all() as any[];
    const list: Strategy[] = [];
    for (const r of rows) {
      try {
        const parsed = StrategySchema.safeParse(JSON.parse(r.data_json));
        if (parsed.success) list.push(parsed.data);
      } catch {}
    }
    return list;
  }

  upsertStrategy(strat: Strategy): void {
    this.db
      .prepare(
        `INSERT INTO strategies (id, wallet_address, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           wallet_address = excluded.wallet_address,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`
      )
      .run(
        strat.id,
        strat.walletAddress,
        JSON.stringify(strat),
        strat.createdAt || new Date().toISOString(),
        new Date().toISOString()
      );
  }

  deleteStrategy(id: string): void {
    this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id);
  }

  clearStrategies(): void {
    this.db.prepare("DELETE FROM strategies").run();
  }

  // --- Paper Trades ---
  listPaperTrades(): any[] {
    const rows = this.db.prepare("SELECT data_json FROM paper_trades ORDER BY timestamp DESC").all() as any[];
    const out: any[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.data_json));
      } catch {}
    }
    return out;
  }

  upsertPaperTrade(trade: { id: string; strategyId: string; timestamp: string }): void {
    this.db
      .prepare(
        `INSERT INTO paper_trades (id, strategy_id, timestamp, data_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
      )
      .run(trade.id, trade.strategyId, trade.timestamp, JSON.stringify(trade));
  }

  // --- Open Positions ---
  listPositions(): any[] {
    const rows = this.db.prepare("SELECT data_json FROM positions").all() as any[];
    const out: any[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.data_json));
      } catch {}
    }
    return out;
  }

  upsertPosition(pos: { id: string; ownerAddress: string; asset: string; venue: string }): void {
    this.db
      .prepare(
        `INSERT INTO positions (id, owner_address, asset, venue, data_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
      )
      .run(pos.id, pos.ownerAddress, pos.asset, pos.venue, JSON.stringify(pos));
  }

  deletePosition(id: string): void {
    this.db.prepare("DELETE FROM positions WHERE id = ?").run(id);
  }

  // --- Cron Logs ---
  listCronLogs(limit: number = 100): any[] {
    const rows = this.db
      .prepare("SELECT data_json FROM cron_logs ORDER BY id DESC LIMIT ?")
      .all(limit) as any[];
    const out: any[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.data_json));
      } catch {}
    }
    return out;
  }

  appendCronLog(log: { strategyId: string; timestamp: string }, keepMax: number = 500): void {
    this.db
      .prepare("INSERT INTO cron_logs (strategy_id, timestamp, data_json) VALUES (?, ?, ?)")
      .run(log.strategyId, log.timestamp, JSON.stringify(log));
    this.db
      .prepare(
        `DELETE FROM cron_logs WHERE id NOT IN (SELECT id FROM cron_logs ORDER BY id DESC LIMIT ?)`
      )
      .run(keepMax);
  }

  // --- AI Credits & Native SOL Purchases ---
  getAiCredits(ownerAddress: string): StoredAiCreditRow | null {
    const row = this.db
      .prepare(
        `SELECT owner_address, credits, daily_grant_date, total_spent, updated_at
         FROM ai_credits WHERE owner_address = ?`
      )
      .get(ownerAddress) as any;
    if (!row) return null;
    return {
      ownerAddress: row.owner_address,
      credits: Number(row.credits) || 0,
      dailyGrantDate: row.daily_grant_date,
      totalSpent: Number(row.total_spent) || 0,
      updatedAt: row.updated_at,
    };
  }

  upsertAiCredits(row: StoredAiCreditRow): void {
    this.db
      .prepare(
        `INSERT INTO ai_credits (owner_address, credits, daily_grant_date, total_spent, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_address) DO UPDATE SET
           credits = excluded.credits,
           daily_grant_date = excluded.daily_grant_date,
           total_spent = excluded.total_spent,
           updated_at = excluded.updated_at`
      )
      .run(
        row.ownerAddress,
        row.credits,
        row.dailyGrantDate,
        row.totalSpent,
        row.updatedAt
      );
  }

  hasCreditPurchaseSignature(txSignature: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM ai_credit_purchases WHERE tx_signature = ?")
      .get(txSignature);
    return Boolean(row);
  }

  recordCreditPurchase(row: StoredCreditPurchaseRow): void {
    this.db
      .prepare(
        `INSERT INTO ai_credit_purchases (
           tx_signature, owner_address, package_id, credits, amount_sol,
           payment_source, payer_address, treasury_address, explorer_url, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.txSignature,
        row.ownerAddress,
        row.packageId,
        row.credits,
        row.amountSol,
        row.paymentSource,
        row.payerAddress,
        row.treasuryAddress,
        row.explorerUrl,
        row.createdAt
      );
  }

  listCreditPurchases(ownerAddress: string, limit: number = 15): StoredCreditPurchaseRow[] {
    const rows = this.db
      .prepare(
        `SELECT tx_signature, owner_address, package_id, credits, amount_sol,
                payment_source, payer_address, treasury_address, explorer_url, created_at
         FROM ai_credit_purchases
         WHERE owner_address = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(ownerAddress, limit) as any[];
    return rows.map((r) => ({
      txSignature: r.tx_signature,
      ownerAddress: r.owner_address,
      packageId: r.package_id,
      credits: Number(r.credits) || 0,
      amountSol: Number(r.amount_sol) || 0,
      paymentSource: r.payment_source,
      payerAddress: r.payer_address,
      treasuryAddress: r.treasury_address,
      explorerUrl: r.explorer_url,
      createdAt: r.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}

export class PersistentStrategyStore extends Map<string, Strategy> {
  private sqlite: TreasolDatabase;

  constructor(sqlite: TreasolDatabase) {
    super();
    this.sqlite = sqlite;
    for (const strat of sqlite.listStrategies()) {
      super.set(strat.id, strat);
    }
  }

  override set(key: string, value: Strategy): this {
    super.set(key, value);
    this.sqlite.upsertStrategy(value);
    return this;
  }

  override delete(key: string): boolean {
    const removed = super.delete(key);
    this.sqlite.deleteStrategy(key);
    return removed;
  }

  override clear(): void {
    super.clear();
    this.sqlite.clearStrategies();
  }
}

let sharedInstance: TreasolDatabase | null = null;

export function getSharedDatabase(): TreasolDatabase {
  if (!sharedInstance) {
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    sharedInstance = new TreasolDatabase(isTestEnv ? ":memory:" : DEFAULT_DB_PATH);
  }
  return sharedInstance;
}

export function getDefaultDbPath(): string {
  return DEFAULT_DB_PATH;
}
