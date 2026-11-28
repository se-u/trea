import React, { useState, useEffect, useCallback } from "react";
import { AgentGrid } from "./components/AgentGrid";
import { TokensView } from "./components/TokensView";
import { TokenDetailView } from "./components/TokenDetailView";
import { ActivityView } from "./components/ActivityView";
import { AgentWalletView } from "./components/AgentWalletView";
import { AgentItem, AgentWalletInfo, ExecutionMode, OnChainPermitInfo, PaperTrade } from "./types";

export type AppRoute = "agent" | "token" | "activity" | "wallet";

export const ROUTES = {
  agent: "/agent",
  token: "/token",
  activity: "/activity",
  wallet: "/wallet",
  walletSecurity: "/wallet/security",
} as const;

export interface NavItemConfig {
  route: AppRoute;
  path: string;
  label: string;
  requiresAgentWallet?: boolean;
}

export const NAV_ITEMS: NavItemConfig[] = [
  { route: "agent", path: ROUTES.agent, label: "Agents" },
  { route: "token", path: ROUTES.token, label: "Tokens" },
  { route: "activity", path: ROUTES.activity, label: "Activity" },
  { route: "wallet", path: ROUTES.wallet, label: "Wallet", requiresAgentWallet: true },
];

export interface ParsedRoute {
  route: AppRoute;
  canonicalPath: string;
  isWalletSecurity: boolean;
  tokenSymbol: string | null;
}

export function parsePathname(pathname: string): ParsedRoute {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  const clean = trimmed.toLowerCase();

  if (clean === "/token" || clean === "/tokens") {
    return { route: "token", canonicalPath: ROUTES.token, isWalletSecurity: false, tokenSymbol: null };
  }
  const tokenMatch = trimmed.match(/^\/tokens?\/([a-zA-Z0-9_-]+)$/);
  if (tokenMatch && tokenMatch[1]) {
    const sym = tokenMatch[1].toUpperCase();
    return {
      route: "token",
      canonicalPath: `/token/${sym}`,
      isWalletSecurity: false,
      tokenSymbol: sym,
    };
  }
  if (clean === "/activity") {
    return { route: "activity", canonicalPath: ROUTES.activity, isWalletSecurity: false, tokenSymbol: null };
  }
  if (clean === "/wallet/security") {
    return { route: "wallet", canonicalPath: ROUTES.walletSecurity, isWalletSecurity: true, tokenSymbol: null };
  }
  if (clean === "/wallet") {
    return { route: "wallet", canonicalPath: ROUTES.wallet, isWalletSecurity: false, tokenSymbol: null };
  }
  return { route: "agent", canonicalPath: ROUTES.agent, isWalletSecurity: false, tokenSymbol: null };
}

export function useAppRouter() {
  const [parsed, setParsed] = useState<ParsedRoute>(() => parsePathname(window.location.pathname));

  useEffect(() => {
    const sync = () => {
      const next = parsePathname(window.location.pathname);
      if (window.location.pathname !== next.canonicalPath) {
        window.history.replaceState({}, "", next.canonicalPath);
      }
      setParsed(next);
    };

    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  const navigate = useCallback((to: string) => {
    const next = parsePathname(to);
    if (window.location.pathname !== next.canonicalPath) {
      window.history.pushState({}, "", next.canonicalPath);
    }
    setParsed(next);
  }, []);

  return { ...parsed, navigate };
}

interface MainViewportProps {
  route: AppRoute;
  isWalletSecurity: boolean;
  tokenSymbol: string | null;
  navigate: (to: string) => void;
  mainWalletAddress: string;
  agentWallet: AgentWalletInfo | null;
  onAgentWalletChange?: (wallet: AgentWalletInfo) => void;
  permitActive: boolean;
  executionMode: ExecutionMode;
  onChangeExecutionMode: (mode: ExecutionMode) => void;
  onChainPermit: OnChainPermitInfo | null;
  paperTrades: PaperTrade[];
  onRefreshWallet: () => void;
  onSendPrompt: (prompt: string) => void;
  onSaveSecuritySettings: (settings: { dailyBudgetUsd: number; slippageBps: number }) => Promise<void>;
  onRevokeSecurity: () => Promise<void>;
  securitySaving: boolean;
  loadingAgents?: boolean;
  treasolAgents: AgentItem[];
  communityAgents: AgentItem[];
  selectedAgent: AgentItem | null;
  onSelectAgent: (agent: AgentItem) => void;
  onBuildYourOwnClick: () => void;
}

export function MainViewport(props: MainViewportProps) {
  switch (props.route) {
    case "wallet":
      return (
        <AgentWalletView
          mainWalletAddress={props.mainWalletAddress}
          agentWallet={props.agentWallet}
          onAgentWalletChange={props.onAgentWalletChange}
          permitActive={props.permitActive}
          executionMode={props.executionMode}
          onChangeExecutionMode={props.onChangeExecutionMode}
          onChainPermit={props.onChainPermit}
          initialBottomTab={props.isWalletSecurity ? "security" : "strategies"}
          paperTrades={props.paperTrades}
          onRefreshWallet={props.onRefreshWallet}
          onSendPrompt={props.onSendPrompt}
          onSaveSecuritySettings={props.onSaveSecuritySettings}
          onRevokeSecurity={props.onRevokeSecurity}
          securitySaving={props.securitySaving}
          onOpenToken={(sym) => props.navigate(`/token/${sym}`)}
        />
      );
    case "token":
      return props.tokenSymbol ? (
        <TokenDetailView
          symbol={props.tokenSymbol}
          mainWalletAddress={props.mainWalletAddress}
          paperTrades={props.paperTrades}
          onBack={() => props.navigate(ROUTES.token)}
          onSelectToken={(sym) => props.navigate(`/token/${sym}`)}
          onSendPrompt={props.onSendPrompt}
        />
      ) : (
        <TokensView
          onSelectToken={(sym) => props.navigate(`/token/${sym}`)}
          onSelectPrompt={props.onSendPrompt}
        />
      );
    case "activity":
      return <ActivityView paperTrades={props.paperTrades} />;
    case "agent":
    default:
      return (
        <AgentGrid
          loading={props.loadingAgents}
          agents={props.treasolAgents}
          communityAgents={props.communityAgents}
          selectedAgent={props.selectedAgent}
          onSelectAgent={props.onSelectAgent}
          onBuildYourOwnClick={props.onBuildYourOwnClick}
        />
      );
  }
}
