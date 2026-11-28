use anchor_lang::prelude::*;

#[error_code]
pub enum PermitError {
    #[msg("Permit has expired")]
    PermitExpired,
    #[msg("Permit has been revoked")]
    PermitRevoked,
    #[msg("Execution amount exceeds permitted max spend")]
    LimitExceeded,
    #[msg("Daily volume budget exceeded")]
    DailyBudgetExceeded,
    #[msg("Unauthorized agent signer")]
    UnauthorizedAgent,
    #[msg("Slippage tolerance exceeded allowed threshold")]
    SlippageExceeded,
    #[msg("Target token mint not in approved allowlist")]
    TokenNotAllowed,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
