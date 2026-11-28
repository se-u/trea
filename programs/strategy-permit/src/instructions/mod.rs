use anchor_lang::prelude::*;
use crate::errors::PermitError;
use crate::state::*;

pub fn create_permit(
    ctx: Context<CreatePermit>,
    agent: Pubkey,
    max_spend_per_trade: u64,
    max_daily_budget: u64,
    max_slippage_bps: u16,
    duration_seconds: i64,
) -> Result<()> {
    let permit = &mut ctx.accounts.permit;
    let now = Clock::get()?.unix_timestamp;

    permit.owner = ctx.accounts.owner.key();
    permit.agent = agent;
    permit.max_spend_per_trade = max_spend_per_trade;
    permit.max_daily_budget = max_daily_budget;
    permit.spent_today = 0;
    permit.last_spend_timestamp = now;
    permit.max_slippage_bps = max_slippage_bps;
    permit.is_active = true;
    permit.expiry = now.checked_add(duration_seconds).ok_or(PermitError::MathOverflow)?;
    permit.bump = ctx.bumps.permit;

    Ok(())
}

#[derive(Accounts)]
pub struct CreatePermit<'info> {
    #[account(
        init,
        payer = owner,
        space = PermitState::LEN,
        seeds = [PERMIT_SEED, owner.key().as_ref()],
        bump
    )]
    pub permit: Account<'info, PermitState>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

pub fn revoke_permit(ctx: Context<RevokePermit>) -> Result<()> {
    let permit = &mut ctx.accounts.permit;
    permit.is_active = false;
    Ok(())
}

#[derive(Accounts)]
pub struct RevokePermit<'info> {
    #[account(
        mut,
        seeds = [PERMIT_SEED, owner.key().as_ref()],
        bump = permit.bump,
        has_one = owner
    )]
    pub permit: Account<'info, PermitState>,
    pub owner: Signer<'info>,
}

pub fn execute_trade_verification(
    ctx: Context<ExecuteTradeVerification>,
    amount: u64,
    slippage_bps: u16,
) -> Result<()> {
    let permit = &mut ctx.accounts.permit;
    let now = Clock::get()?.unix_timestamp;

    require!(permit.is_active, PermitError::PermitRevoked);
    require!(now <= permit.expiry, PermitError::PermitExpired);
    require!(permit.agent == ctx.accounts.agent.key(), PermitError::UnauthorizedAgent);
    require!(amount <= permit.max_spend_per_trade, PermitError::LimitExceeded);
    require!(slippage_bps <= permit.max_slippage_bps, PermitError::SlippageExceeded);

    // Reset daily budget if 24 hours elapsed
    let one_day = 86400i64;
    if now.checked_sub(permit.last_spend_timestamp).unwrap_or(0) >= one_day {
        permit.spent_today = 0;
        permit.last_spend_timestamp = now;
    }

    let new_spent_today = permit.spent_today.checked_add(amount).ok_or(PermitError::MathOverflow)?;
    require!(new_spent_today <= permit.max_daily_budget, PermitError::DailyBudgetExceeded);

    permit.spent_today = new_spent_today;

    Ok(())
}

#[derive(Accounts)]
pub struct ExecuteTradeVerification<'info> {
    #[account(
        mut,
        seeds = [PERMIT_SEED, permit.owner.as_ref()],
        bump = permit.bump
    )]
    pub permit: Account<'info, PermitState>,
    pub agent: Signer<'info>,
}
