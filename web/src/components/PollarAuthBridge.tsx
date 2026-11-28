import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { PollarProvider, usePollar } from "@pollar/react";
import type {
  AuthState,
  EnabledAssetsState,
  PollarClientConfig,
  SendPaymentParams,
  SubmitOutcome,
  WalletBalanceState,
  WalletInfo,
} from "@pollar/core";
import { solanaWalletStandardAdapters } from "@pollar/solana-wallet-standard-adapter";
import "@pollar/react/styles.css";

export interface PollarAuthContextValue {
  pollarEnabled: boolean;
  isAuthenticated: boolean;
  verified: boolean;
  solanaAddress: string;
  provider: string | null;
  wallets: WalletInfo[];
  authStep: AuthState["step"] | "disabled";
  authError: string | null;
  loginWithGoogle: () => void;
  openEmailLogin: () => void;
  openLoginModal: () => void;
  logout: () => void;
  clearError: () => void;
  sendPayment: ((params: SendPaymentParams) => Promise<SubmitOutcome>) | null;
  openRampModal: (() => void) | null;
  openReceiveModal: (() => void) | null;
  openSendModal: (() => void) | null;
  sponsoredFeesEnabled: boolean;
}

const DISABLED_HINT =
  "Pollar social & email login requires VITE_POLLAR_PUBLISHABLE_KEY in web/.env. Connect a Solana wallet above for local dev.";

const DEFAULT_CONTEXT: PollarAuthContextValue = {
  pollarEnabled: false,
  isAuthenticated: false,
  verified: false,
  solanaAddress: "",
  provider: null,
  wallets: [],
  authStep: "disabled",
  authError: null,
  loginWithGoogle: () => {},
  openEmailLogin: () => {},
  openLoginModal: () => {},
  logout: () => {},
  clearError: () => {},
  sendPayment: null,
  openRampModal: null,
  openReceiveModal: null,
  openSendModal: null,
  sponsoredFeesEnabled: false,
};

const SPONSORED_FEE_KEYS = [
  "sponsoredFees",
  "sponsoredTransactions",
  "sponsorFees",
  "gasless",
  "gaslessEnabled",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function readBooleanFlag(record: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "boolean") return val;
  }
  return null;
}

function deriveSponsoredFeesEnabled(
  appConfig: unknown,
  enabledAssets: EnabledAssetsState,
  walletBalance: WalletBalanceState
): boolean {
  if (isRecord(appConfig)) {
    const topFlag = readBooleanFlag(appConfig, SPONSORED_FEE_KEYS);
    if (topFlag !== null) return topFlag;

    if (isRecord(appConfig.application)) {
      const appFlag = readBooleanFlag(appConfig.application, SPONSORED_FEE_KEYS);
      if (appFlag !== null) return appFlag;
    }
  }

  if (enabledAssets.step === "loaded") {
    if (enabledAssets.data.assets.some((asset) => asset.sponsored === true)) {
      return true;
    }
  }

  if (walletBalance.step === "loaded") {
    if (walletBalance.data.balances.some((balance) => balance.sponsored === true)) {
      return true;
    }
  }

  return false;
}

const PollarAuthContext = createContext<PollarAuthContextValue>(DEFAULT_CONTEXT);

function getPollarPublishableKey(): string {
  return (import.meta.env.VITE_POLLAR_PUBLISHABLE_KEY || "").trim();
}

function PollarBridgeInner({ children }: { children: React.ReactNode }) {
  const pollar = usePollar();
  const [authStep, setAuthStep] = useState<AuthState["step"]>(() =>
    pollar.getClient().getAuthState().step
  );
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const client = pollar.getClient();
    return client.onAuthStateChange((state) => {
      setAuthStep(state.step);
      if (state.step === "error") {
        setAuthError(state.message || "Authentication failed. Please try again.");
      } else if (state.step === "authenticated" || state.step === "idle") {
        setAuthError(null);
      }
    });
  }, [pollar]);

  const solanaWallet = useMemo(
    () =>
      pollar.wallets.find((w) => w.chain === "SOLANA") ??
      (pollar.wallet?.chain === "SOLANA" ? pollar.wallet : undefined),
    [pollar.wallets, pollar.wallet]
  );

  const solanaAddress = solanaWallet?.address ?? "";
  const provider = solanaWallet?.provider ?? pollar.wallet?.provider ?? null;

  const loginWithGoogle = useCallback(() => {
    setAuthError(null);
    pollar.login({ provider: "google" });
  }, [pollar]);

  const openEmailLogin = useCallback(() => {
    setAuthError(null);
    pollar.openLoginModal();
  }, [pollar]);

  const openLoginModal = useCallback(() => {
    setAuthError(null);
    pollar.openLoginModal();
  }, [pollar]);

  const openRampModal = useCallback(() => {
    setAuthError(null);
    pollar.openRampModal();
  }, [pollar]);

  const openReceiveModal = useCallback(() => {
    setAuthError(null);
    pollar.openReceiveModal();
  }, [pollar]);

  const openSendModal = useCallback(() => {
    setAuthError(null);
    pollar.openSendModal();
  }, [pollar]);

  const logout = useCallback(() => {
    setAuthError(null);
    pollar.logout();
  }, [pollar]);

  const clearError = useCallback(() => {
    setAuthError(null);
  }, []);

  const sponsoredFeesEnabled = useMemo(
    () =>
      deriveSponsoredFeesEnabled(
        pollar.appConfig,
        pollar.enabledAssets,
        pollar.walletBalance
      ),
    [pollar.appConfig, pollar.enabledAssets, pollar.walletBalance]
  );

  const value = useMemo<PollarAuthContextValue>(
    () => ({
      pollarEnabled: true,
      isAuthenticated: pollar.isAuthenticated,
      verified: pollar.verified,
      solanaAddress,
      provider,
      wallets: pollar.wallets,
      authStep,
      authError,
      loginWithGoogle,
      openEmailLogin,
      openLoginModal,
      logout,
      clearError,
      sendPayment: pollar.sendPayment,
      openRampModal,
      openReceiveModal,
      openSendModal,
      sponsoredFeesEnabled,
    }),
    [
      pollar.isAuthenticated,
      pollar.verified,
      pollar.wallets,
      pollar.sendPayment,
      solanaAddress,
      provider,
      authStep,
      authError,
      loginWithGoogle,
      openEmailLogin,
      openLoginModal,
      logout,
      clearError,
      openRampModal,
      openReceiveModal,
      openSendModal,
      sponsoredFeesEnabled,
    ]
  );

  return <PollarAuthContext.Provider value={value}>{children}</PollarAuthContext.Provider>;
}

function DisabledPollarBridge({ children }: { children: React.ReactNode }) {
  const [hintError, setHintError] = useState<string | null>(null);

  const triggerHint = useCallback(() => {
    setHintError(DISABLED_HINT);
  }, []);

  const clearError = useCallback(() => {
    setHintError(null);
  }, []);

  const value = useMemo<PollarAuthContextValue>(
    () => ({
      ...DEFAULT_CONTEXT,
      authError: hintError,
      loginWithGoogle: triggerHint,
      openEmailLogin: triggerHint,
      openLoginModal: triggerHint,
      clearError,
    }),
    [hintError, triggerHint, clearError]
  );

  return <PollarAuthContext.Provider value={value}>{children}</PollarAuthContext.Provider>;
}

export function PollarAuthBridge({ children }: { children: React.ReactNode }) {
  const pollarKey = getPollarPublishableKey();

  const clientConfig = useMemo<PollarClientConfig | null>(() => {
    if (!pollarKey) return null;
    return {
      apiKey: pollarKey,
      walletAdapters: solanaWalletStandardAdapters(),
    };
  }, [pollarKey]);

  if (!clientConfig) {
    return <DisabledPollarBridge>{children}</DisabledPollarBridge>;
  }

  return (
    <PollarProvider client={clientConfig}>
      <PollarBridgeInner>{children}</PollarBridgeInner>
    </PollarProvider>
  );
}

export function usePollarAuth(): PollarAuthContextValue {
  return useContext(PollarAuthContext);
}
