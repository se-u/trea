use anchor_lang::prelude::*;

pub mod errors;
pub mod instructions;
pub mod state;

use instructions::*;

declare_id!("AbnSM5AnHMmLEymv2KbEYWK8VVSZUouDnSVVpKhnLUWe");

#[program]
pub mod strategy_permit {
    use super::*;

    pub fn create_permit(
        ctx: Context<CreatePermit>,
        agent: Pubkey,
        max_spend_per_trade: u64,
        max_daily_budget: u64,
        max_slippage_bps: u16,
        duration_seconds: i64,
    ) -> Result<()> {
        instructions::create_permit(
            ctx,
            agent,
            max_spend_per_trade,
            max_daily_budget,
            max_slippage_bps,
            duration_seconds,
        )
    }

    pub fn revoke_permit(ctx: Context<RevokePermit>) -> Result<()> {
        instructions::revoke_permit(ctx)
    }

    pub fn execute_trade_verification(
        ctx: Context<ExecuteTradeVerification>,
        amount: u64,
        slippage_bps: u16,
    ) -> Result<()> {
        instructions::execute_trade_verification(ctx, amount, slippage_bps)
    }
}
