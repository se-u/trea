export interface SharedPermitFixture {
  permitPda: string;
  owner: string;
  agent: string;
  maxSpendPerTrade: number;
  maxDailyBudget: number;
  spentToday: number;
  lastSpendTimestamp: number;
  maxSlippageBps: number;
  isActive: boolean;
  durationSeconds: number;
  expiry: number;
  bump: number;
}

export interface SharedMarketFeed {
  current: {
    solPriceUsd: number;
    solFundingRateHourlyPercent: number;
    venue: string;
    updatedAt: string;
  };
  history: Array<{
    timestamp: string;
    solPrice: number;
    fundingRate: number;
  }>;
}
