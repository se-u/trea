use anchor_lang::prelude::*;

pub const PERMIT_SEED: &[u8] = b"permit";
pub const VAULT_SEED: &[u8] = b"vault";

#[account]
pub struct PermitState {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub max_spend_per_trade: u64,
    pub max_daily_budget: u64,
    pub spent_today: u64,
    pub last_spend_timestamp: i64,
    pub max_slippage_bps: u16,
    pub is_active: bool,
    pub expiry: i64,
    pub bump: u8,
}

impl PermitState {
    // 8 disc + 32 owner + 32 agent + 8 max_spend + 8 daily_budget + 8 spent_today + 8 timestamp + 2 slippage + 1 active + 8 expiry + 1 bump
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 8 + 8 + 2 + 1 + 8 + 1;
}

#[account]
pub struct AgentVault {
    pub owner: Pubkey,
    pub total_deposited: u64,
    pub bump: u8,
}

impl AgentVault {
    pub const LEN: usize = 8 + 32 + 8 + 1;
}
