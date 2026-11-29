import React, { useRef, useEffect, useState } from "react";
import { ThinkingOrb } from "thinking-orbs";
import { BorderBeam } from "border-beam";
import { MetalFx, useMetalBend } from "metal-fx";
import {
  ArrowUpIcon,
  SparklesIcon,
  TokenBadge,
  RefreshIcon,
  PlayIcon,
  MenuIcon,
  PlusIcon,
  MoreHorizontalIcon,
  CloseIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronDownIcon,
  ArchiveIcon,
  BoltIcon,
  WalletIcon,
  SolanaMark,
  CheckIcon,
  FlowArrowBadge,
  TextWithArrows,
} from "./Icons";
import { FloatingApprovalDock, FloatingApprovalItem } from "./FloatingApprovalDock";
import {
  AiCreditBalance,
  CreditPurchaseRecord,
  PromptShortcut,
  StrategyPreview,
  ChatMessage,
  ChatSession,
  ExecutionMode,
  PendingTradeAction,
  SplBalances,
} from "../types";

interface LeftSidebarProps {
  shortcuts: PromptShortcut[];
  currentPrompt: string;
  onPromptChange: (val: string) => void;
  onSubmitPrompt?: () => void;
  onSubmitMessage?: (msg: string) => void;
  onSelectShortcut: (shortcut: PromptShortcut) => void;
  onWhatCanDoClick: () => void;
  loading: boolean;
  strategyPreview?: StrategyPreview | null;
  messages?: ChatMessage[];
  onClearChat?: () => void;
  onDeployStrategy?: (strategy: StrategyPreview) => void;
  onOpenStrategyDrawer?: (strategy: StrategyPreview, messageId: string, status?: "pending" | "confirmed" | "cancelled") => void;
  onConfirmStrategy?: (messageId: string, strategy: StrategyPreview) => void;
  onCancelStrategy?: (messageId: string) => void;
  onApproveAction?: (messageId: string, action: PendingTradeAction) => void;
  onCancelAction?: (messageId: string, actionId: string) => void;
  executionMode?: ExecutionMode;
  onChangeExecutionMode?: (mode: ExecutionMode) => void;
  extraApprovals?: FloatingApprovalItem[];
  selectedModel?: string;
  onSelectModel?: (model: string) => void;
  creditBalance?: AiCreditBalance | null;
  creditLoading?: boolean;
  agentSolBalance?: number;
  agentSplBalances?: SplBalances | null;
  canUseMainWallet?: boolean;
  onPurchaseCredits?: (
    credits: number,
    paymentSource: "agent_wallet" | "main_wallet",
    paymentAsset?: "SOL" | "USDC" | "dUSDC"
  ) => Promise<{ purchase: CreditPurchaseRecord; credits: AiCreditBalance }>;
  sessions?: ChatSession[];
  activeSessionId?: string;
  onSelectSession?: (sessionId: string) => void;
  onNewSession?: () => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onToggleArchiveSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
}

const INLINE_MD_REGEX =
  /(\*\*[^*\n]+?\*\*|`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*[^*\s\n][^*\n]*?\*|https?:\/\/[^\s<>()]+[^\s<>().,;!?])/g;

function renderInlineMarkdown(text: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let keyIdx = 0;

  for (const match of text.matchAll(INLINE_MD_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(text.slice(lastIndex, idx));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`md-${keyIdx++}`} className="chat-md-strong">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`md-${keyIdx++}`} className="chat-md-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <a
            key={`md-${keyIdx++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="chat-mcp-explorer-link"
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={`md-${keyIdx++}`} className="chat-md-em">
          {token.slice(1, -1)}
        </em>
      );
    } else if (/^https?:\/\//.test(token)) {
      nodes.push(
        <a
          key={`md-${keyIdx++}`}
          href={token}
          target="_blank"
          rel="noreferrer"
          className="chat-mcp-explorer-link"
        >
          {token}
        </a>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes.length > 0 ? nodes : text;
}

function isPipeRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith("|") && t.includes("|", 1);
}

function isTableSeparator(line: string): boolean {
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = t.split("|").map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitPipeCells(line: string): string[] {
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return t.split("|").map((c) => c.trim());
}

function formatMessageContent(content: string) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const nodes: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmedLine = line.trim();

    // Fenced code blocks (```lang ... ``` or ~~~lang ... ~~~)
    const fenceMatch = trimmedLine.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1];
      const fenceChar = fenceMarker[0];
      const lang = fenceMatch[2] || "";
      const codeLines: string[] = [];
      let cursor = i + 1;
      while (cursor < lines.length) {
        const closeTrimmed = lines[cursor].trim();
        if (
          closeTrimmed.startsWith(fenceChar.repeat(fenceMarker.length)) &&
          new RegExp(`^${fenceChar}{${fenceMarker.length},}\\s*$`).test(closeTrimmed)
        ) {
          cursor++;
          break;
        }
        codeLines.push(lines[cursor]);
        cursor++;
      }
      nodes.push(
        <div key={`code-${i}`} className="chat-md-pre-wrap">
          {lang && <div className="chat-md-pre-lang font-mono">{lang}</div>}
          <pre className="chat-md-pre">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>
      );
      i = cursor;
      continue;
    }

    // Horizontal rules (---, ***, ___)
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmedLine)) {
      nodes.push(<hr key={`hr-${i}`} className="chat-md-hr" />);
      i++;
      continue;
    }

    // Headings (# .. ######)
    const headingMatch = trimmedLine.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      nodes.push(
        <div key={`hd-${i}`} className={`chat-md-heading level-${Math.min(level, 4)}`} role="heading" aria-level={level}>
          {renderInlineMarkdown(headingMatch[2])}
        </div>
      );
      i++;
      continue;
    }

    // Blockquotes (> ...)
    if (trimmedLine.startsWith("> ") || trimmedLine === ">") {
      const quoteLines: string[] = [];
      let cursor = i;
      while (cursor < lines.length) {
        const qTrim = lines[cursor].trim();
        if (!qTrim.startsWith(">")) break;
        quoteLines.push(qTrim.replace(/^>\s?/, ""));
        cursor++;
      }
      nodes.push(
        <blockquote key={`bq-${i}`} className="chat-md-blockquote">
          {quoteLines.map((qLine, qIdx) =>
            qLine ? (
              <p key={qIdx} className="chat-md-p">
                {renderInlineMarkdown(qLine)}
              </p>
            ) : (
              <div key={qIdx} className="chat-md-spacer" />
            )
          )}
        </blockquote>
      );
      i = cursor;
      continue;
    }

    // Markdown pipe tables (also tolerating single blank lines between rows)
    if (isPipeRow(line)) {
      let sepIdx = i + 1;
      while (sepIdx < lines.length && !lines[sepIdx].trim()) sepIdx++;

      if (sepIdx < lines.length && isPipeRow(lines[sepIdx]) && isTableSeparator(lines[sepIdx])) {
        const headers = splitPipeCells(line);
        const rows: string[][] = [];
        let cursor = sepIdx + 1;

        while (cursor < lines.length) {
          if (!lines[cursor].trim()) {
            let lookAhead = cursor + 1;
            while (lookAhead < lines.length && !lines[lookAhead].trim()) lookAhead++;
            if (lookAhead < lines.length && isPipeRow(lines[lookAhead])) {
              cursor = lookAhead;
              continue;
            }
            break;
          }
          if (!isPipeRow(lines[cursor])) break;
          if (!isTableSeparator(lines[cursor])) {
            rows.push(splitPipeCells(lines[cursor]));
          }
          cursor++;
        }

        nodes.push(
          <div key={`tbl-${i}`} className="chat-md-table-wrap">
            <table className="chat-md-table">
              <thead>
                <tr>
                  {headers.map((h, hIdx) => (
                    <th key={hIdx}>{renderInlineMarkdown(h)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderInlineMarkdown(row[cIdx] ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );

        i = cursor;
        continue;
      }
    }

    const orderedMatch = trimmedLine.match(/^(\d+)\.\s+(.+)$/);
    if (orderedMatch) {
      nodes.push(
        <div key={`ol-${i}`} className="chat-md-bullet-row">
          <span className="chat-md-ol-num font-mono">{orderedMatch[1]}.</span>
          <div className="chat-md-bullet-text">{renderInlineMarkdown(orderedMatch[2])}</div>
        </div>
      );
      i++;
      continue;
    }

    const isBullet =
      trimmedLine.startsWith("- ") ||
      trimmedLine.startsWith("* ") ||
      trimmedLine.startsWith("• ");

    if (isBullet) {
      nodes.push(
        <div key={`ul-${i}`} className="chat-md-bullet-row">
          <span className="chat-md-bullet-dot">•</span>
          <div className="chat-md-bullet-text">{renderInlineMarkdown(trimmedLine.slice(2))}</div>
        </div>
      );
    } else if (!trimmedLine) {
      nodes.push(<div key={`sp-${i}`} className="chat-md-spacer" />);
    } else {
      nodes.push(
        <p key={`p-${i}`} className="chat-md-p">
          {renderInlineMarkdown(line)}
        </p>
      );
    }

    i++;
  }

  return nodes;
}

export function LeftSidebar({
  shortcuts,
  currentPrompt,
  onPromptChange,
  onSubmitPrompt,
  onSubmitMessage,
  onSelectShortcut,
  onWhatCanDoClick,
  loading,
  messages = [],
  onClearChat,
  onDeployStrategy,
  onOpenStrategyDrawer,
  onConfirmStrategy,
  onCancelStrategy,
  onApproveAction,
  onCancelAction,
  executionMode = "ask",
  onChangeExecutionMode,
  extraApprovals = [],
  selectedModel = "gpt-oss-120b",
  onSelectModel,
  creditBalance = null,
  creditLoading = false,
  agentSolBalance = 0,
  agentSplBalances = null,
  canUseMainWallet = false,
  onPurchaseCredits,
  sessions = [],
  activeSessionId,
  onSelectSession,
  onNewSession,
  onRenameSession,
  onToggleArchiveSession,
  onDeleteSession,
}: LeftSidebarProps) {
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const sendMetalRef = useRef<HTMLDivElement>(null);
  const creditDockRef = useRef<HTMLDivElement>(null);
  useMetalBend(sendMetalRef);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [expandedCalls, setExpandedCalls] = useState<Record<string, boolean>>({});
  const [creditsModalOpen, setCreditsModalOpen] = useState(false);
  const [creditAmountInput, setCreditAmountInput] = useState<string>("50");
  const [creditSource, setCreditSource] = useState<"agent_wallet" | "main_wallet">("agent_wallet");
  const [creditAsset, setCreditAsset] = useState<"SOL" | "USDC" | "dUSDC">("SOL");
  const [creditPayLoading, setCreditPayLoading] = useState(false);
  const [creditPayError, setCreditPayError] = useState<string | null>(null);
  const [creditPaySuccess, setCreditPaySuccess] = useState<CreditPurchaseRecord | null>(null);

  const parsedCreditAmount = Math.max(0, Math.round(Number(creditAmountInput) || 0));
  const estimatedCreditSol = Number((parsedCreditAmount * 0.0002).toFixed(4));
  const estimatedCreditUsd = Number((parsedCreditAmount * 0.02).toFixed(2));

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  useEffect(() => {
    if (!creditsModalOpen) return;
    const onOutsideClick = (e: MouseEvent) => {
      if (creditDockRef.current && !creditDockRef.current.contains(e.target as Node) && !creditPayLoading) {
        setCreditsModalOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !creditPayLoading) {
        setCreditsModalOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutsideClick);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onOutsideClick);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [creditsModalOpen, creditPayLoading]);

  const handleSend = () => {
    const trimmed = currentPrompt.trim();
    if (!trimmed || loading) return;

    if (onSubmitMessage) {
      onSubmitMessage(trimmed);
    } else if (onSubmitPrompt) {
      onSubmitPrompt();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const activeSessions = sessions.filter((s) => !s.archived);
  const archivedSessions = sessions.filter((s) => s.archived);
  const visibleSessions = showArchived ? archivedSessions : activeSessions;

  const commitRename = (sessionId: string) => {
    const cleaned = renameDraft.trim();
    if (cleaned && onRenameSession) {
      onRenameSession(sessionId, cleaned);
    }
    setRenamingId(null);
    setRenameDraft("");
  };

  const pendingApprovals: FloatingApprovalItem[] = [];

  for (const msg of messages) {
    if (msg.pendingActions && msg.pendingActions.length > 0) {
      for (const act of msg.pendingActions) {
        const st = act.status || "pending";
        if (st === "pending" || st === "executing" || st === "failed") {
          const isCreditPurchase = act.tool === "buy_ai_credits";
          const isTransfer = act.tool === "transfer_token";
          const isSpotTrade = act.tool === "execute_spot_trade";
          const isUsdpMint = act.tool === "mint_testnet_usdp";
          const mintUsdpAmount = Number(act.args?.amountUsdp || 500);
          const creditAssetLabel =
            act.args?.paymentAsset === "USDC" ||
            act.args?.paymentAsset === "dUSDC" ||
            act.args?.paymentAsset === "SOL"
              ? act.args.paymentAsset
              : act.inputToken === "USDC" || act.inputToken === "dUSDC"
                ? act.inputToken
                : "SOL";

          const transferQtyText = act.args?.sendAll
            ? "ALL"
            : String(act.args?.amountToken ?? act.amountLabel.split(" ")[0] ?? "");
          const transferAsset = String(act.args?.asset || act.inputToken || "SOL");
          const fullDest = String(act.args?.destinationAddress || "");
          const shortDest =
            act.outputToken && act.outputToken.includes("(")
              ? act.outputToken
              : fullDest.length > 10
                ? `${fullDest.slice(0, 4)}...${fullDest.slice(-4)}`
                : act.outputToken;

          const creditQty = Number(act.args?.credits || 50);
          const creditCostQty =
            creditAssetLabel === "SOL"
              ? String(act.args?.amountSol ?? Number((creditQty * 0.0002).toFixed(4)))
              : String(Number((creditQty * 0.02).toFixed(2)));
          const creditSourceLabel =
            act.args?.paymentSource === "main_wallet" ? "Main Wallet" : "Agent Wallet";

          const rows: FloatingApprovalItem["rows"] = isTransfer
            ? [
                {
                  label: "Transfer",
                  value: `${transferQtyText} ${transferAsset} -> ${shortDest}`,
                  node: (
                    <span className="floating-approval-flow">
                      <span className="floating-approval-token-pill">
                        <span className="floating-approval-token-num font-mono">{transferQtyText}</span>
                        <span className="floating-approval-token-icon">
                          <TokenBadge symbol={transferAsset.toLowerCase()} />
                        </span>
                        <span className="floating-approval-token-sym">{transferAsset}</span>
                      </span>
                      <FlowArrowBadge />
                      <span className="floating-approval-dest-pill font-mono" title={fullDest || shortDest}>
                        {shortDest}
                      </span>
                    </span>
                  ),
                },
              ]
            : isSpotTrade
              ? [
                  {
                    label: "Swap",
                    value: `${act.amountLabel} -> ${act.outputToken}`,
                    node: (
                      <span className="floating-approval-flow">
                        <span className="floating-approval-token-pill">
                          <span className="floating-approval-token-num font-mono">{act.amountLabel}</span>
                          <span className="floating-approval-token-icon">
                            <TokenBadge symbol={act.inputToken.toLowerCase()} />
                          </span>
                          <span className="floating-approval-token-sym">{act.inputToken}</span>
                        </span>
                        <FlowArrowBadge />
                        <span className="floating-approval-token-pill">
                          <span className="floating-approval-token-icon">
                            <TokenBadge symbol={act.outputToken.toLowerCase()} />
                          </span>
                          <span className="floating-approval-token-sym">{act.outputToken}</span>
                        </span>
                      </span>
                    ),
                  },
                ]
              : isCreditPurchase
                ? [
                    {
                      label: "Top Up",
                      value: `${creditCostQty} ${creditAssetLabel} -> +${creditQty} Credits`,
                      node: (
                        <span className="floating-approval-flow">
                          <span className="floating-approval-token-pill">
                            <span className="floating-approval-token-num font-mono">{creditCostQty}</span>
                            <span className="floating-approval-token-icon">
                              <TokenBadge symbol={creditAssetLabel.toLowerCase()} />
                            </span>
                            <span className="floating-approval-token-sym">{creditAssetLabel}</span>
                          </span>
                          <FlowArrowBadge />
                          <span className="floating-approval-dest-pill font-mono">
                            +{creditQty} Credits
                          </span>
                        </span>
                      ),
                    },
                  ]
                : isUsdpMint
                  ? [
                      {
                        label: "Mint",
                        value: `Testnet Faucet -> +${mintUsdpAmount} USDP`,
                        node: (
                          <span className="floating-approval-flow">
                            <span className="floating-approval-token-pill">
                              <span className="floating-approval-token-icon">
                                <TokenBadge symbol="pacifica" />
                              </span>
                              <span className="floating-approval-token-sym">Pacifica Testnet</span>
                            </span>
                            <FlowArrowBadge />
                            <span className="floating-approval-token-pill">
                              <span className="floating-approval-token-num font-mono">+{mintUsdpAmount}</span>
                              <span className="floating-approval-token-icon">
                                <TokenBadge symbol="usdp" />
                              </span>
                              <span className="floating-approval-token-sym">USDP Margin</span>
                            </span>
                          </span>
                        ),
                      },
                    ]
                  : [
                    { label: "Order", value: act.summary, highlight: true, mono: true },
                    {
                      label: "Pair",
                      value: `${act.inputToken} -> ${act.outputToken} (${act.amountLabel})`,
                      mono: true,
                      node: (
                        <span className="floating-approval-flow">
                          <span className="floating-approval-token-pill">
                            <span className="floating-approval-token-icon">
                              <TokenBadge symbol={act.inputToken.toLowerCase()} />
                            </span>
                            <span className="floating-approval-token-sym">{act.inputToken}</span>
                          </span>
                          <FlowArrowBadge />
                          <span className="floating-approval-token-pill">
                            <span className="floating-approval-token-icon">
                              <TokenBadge symbol={act.outputToken.toLowerCase()} />
                            </span>
                            <span className="floating-approval-token-sym">{act.outputToken}</span>
                          </span>
                          <span className="floating-approval-dest-pill font-mono">({act.amountLabel})</span>
                        </span>
                      ),
                    },
                  ];

          pendingApprovals.push({
            id: `exec-${msg.id}-${act.id}`,
            kind: "execute",
            badge:
              st === "executing"
                ? isCreditPurchase
                  ? `Processing ${creditAssetLabel} Payment...`
                  : "Executing Order..."
                : st === "failed"
                  ? isCreditPurchase
                    ? "Payment Failed"
                    : "Execution Failed"
                  : isCreditPurchase
                    ? "Pay AI Credits"
                    : "Approve Execution",
            meta: isCreditPurchase
              ? creditSourceLabel
              : isTransfer || act.slippageBps <= 0
                ? undefined
                : `${(act.slippageBps / 100).toFixed(2)}% slip`,
            status: st,
            rows,
            shieldReport: act.shieldReport,
            quoteComparison: act.quoteComparison,
            error: act.error,
            confirmLabel:
              st === "failed"
                ? isCreditPurchase
                  ? `Retry ${creditAssetLabel} Payment`
                  : "Retry & Execute"
                : isCreditPurchase
                  ? `Approve & Pay ${creditAssetLabel}`
                  : "Approve & Execute",
            executingLabel: isCreditPurchase ? `Paying ${creditAssetLabel}...` : "Executing...",
            onConfirm: () => onApproveAction && onApproveAction(msg.id, act),
            onCancel: () => onCancelAction && onCancelAction(msg.id, act.id),
          });
        }
      }
    }

    if (msg.strategy && (msg.strategyStatus || "pending") === "pending") {
      const strat = msg.strategy;
      const rows = [
        { label: "Entry", value: strat.trigger, highlight: true },
        ...(strat.exitTrigger ? [{ label: "Exit", value: strat.exitTrigger, highlight: true }] : []),
        { label: "Action", value: strat.action },
        { label: "Venue", value: `${strat.venue} · ${strat.dailyBudget}` },
      ];
      pendingApprovals.push({
        id: `strat-${msg.id}-${strat.id}`,
        kind: "strategy",
        badge: "Confirm Strategy",
        meta: strat.leverage,
        status: "pending",
        rows,
        confirmLabel: "Confirm & Save",
        executingLabel: "Saving...",
        onConfirm: () => onConfirmStrategy && onConfirmStrategy(msg.id, strat),
        onCancel: () => onCancelStrategy && onCancelStrategy(msg.id),
        onInspect: onOpenStrategyDrawer
          ? () => onOpenStrategyDrawer(strat, msg.id, "pending")
          : undefined,
        inspectLabel: "Inspect ↗",
      });
    }
  }

  for (const extra of extraApprovals) {
    pendingApprovals.push(extra);
  }

  return (
    <aside className="treasol-sidebar treasol-chat-layout">
      <div className="chat-history-toolbar">
        <button
          type="button"
          className={`sk-btn-sm icon-only ${historyOpen ? "accent" : ""}`}
          onClick={() => {
            setHistoryOpen(true);
            setShowArchived(false);
            setMenuOpenId(null);
          }}
          title="Saved Chat History"
          aria-label="Open chat history"
        >
          <MenuIcon size={14} />
        </button>

        <span className="chat-session-current-title" title={activeSession?.title || "New Chat"}>
          {activeSession?.title || "New Chat"}
        </span>

        {onNewSession && (
          <button
            type="button"
            className="sk-btn-sm icon-only"
            onClick={() => {
              onNewSession();
              setHistoryOpen(false);
            }}
            title="New Chat"
            aria-label="New chat"
          >
            <PlusIcon size={13} />
          </button>
        )}
      </div>

      {historyOpen && (
        <div className="chat-history-drawer" role="dialog" aria-label="Chat history drawer">
          <div className="chat-history-drawer-header">
            <div className="chat-history-drawer-title-wrap">
              {showArchived && (
                <button
                  type="button"
                  className="sk-btn-sm icon-only"
                  onClick={() => {
                    setShowArchived(false);
                    setMenuOpenId(null);
                  }}
                  title="Back to chats"
                  aria-label="Back to chats"
                >
                  <ChevronLeftIcon size={14} />
                </button>
              )}
              <span className="chat-history-drawer-title">
                {showArchived ? "Archived Chats" : "All Chats"}
              </span>
            </div>

            <div className="chat-history-drawer-actions">
              {!showArchived && onNewSession && (
                <button
                  type="button"
                  className="sk-btn-sm icon-only"
                  onClick={() => {
                    onNewSession();
                    setHistoryOpen(false);
                    setShowArchived(false);
                  }}
                  title="New Chat"
                  aria-label="New chat"
                >
                  <PlusIcon size={13} />
                </button>
              )}
              <button
                type="button"
                className="sk-btn-sm icon-only"
                onClick={() => {
                  setHistoryOpen(false);
                  setShowArchived(false);
                  setMenuOpenId(null);
                }}
                title="Close drawer"
                aria-label="Close chat history"
              >
                <CloseIcon size={13} />
              </button>
            </div>
          </div>

          <div className="chat-history-list drawer-body">
            {visibleSessions.length === 0 ? (
              <div className="chat-history-empty">
                {showArchived ? "No archived chats." : "No saved chats yet."}
              </div>
            ) : (
              visibleSessions.map((sess) => {
                const isSelected = sess.id === activeSessionId;
                return (
                  <div
                    key={sess.id}
                    className={`chat-history-item ${isSelected ? "active" : ""}`}
                    onClick={() => {
                      if (renamingId === sess.id) return;
                      onSelectSession && onSelectSession(sess.id);
                      setHistoryOpen(false);
                      setShowArchived(false);
                      setMenuOpenId(null);
                    }}
                  >
                    {renamingId === sess.id ? (
                      <input
                        type="text"
                        className="chat-rename-input"
                        value={renameDraft}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(sess.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitRename(sess.id);
                          if (e.key === "Escape") {
                            setRenamingId(null);
                            setRenameDraft("");
                          }
                        }}
                      />
                    ) : (
                      <div className="chat-history-item-meta">
                        <span className="chat-history-item-title">{sess.title}</span>
                        <span className="chat-history-item-sub">
                          {new Date(sess.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                    )}

                    <div className="chat-history-menu-wrap" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="chat-three-dots-btn"
                        onClick={() => setMenuOpenId(menuOpenId === sess.id ? null : sess.id)}
                        title="Chat options"
                        aria-label="Chat options"
                      >
                        <MoreHorizontalIcon size={14} />
                      </button>

                      {menuOpenId === sess.id && (
                        <div className="chat-session-menu">
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingId(sess.id);
                              setRenameDraft(sess.title);
                              setMenuOpenId(null);
                            }}
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onToggleArchiveSession && onToggleArchiveSession(sess.id);
                              setMenuOpenId(null);
                            }}
                          >
                            {sess.archived ? "Unarchive" : "Archive"}
                          </button>
                          <button
                            type="button"
                            className="danger"
                            onClick={() => {
                              onDeleteSession && onDeleteSession(sess.id);
                              setMenuOpenId(null);
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="chat-history-drawer-footer">
            {showArchived ? (
              <button
                type="button"
                className="chat-archive-bottom-btn"
                onClick={() => {
                  setShowArchived(false);
                  setMenuOpenId(null);
                }}
              >
                <span className="chat-archive-bottom-left">
                  <ChevronLeftIcon size={14} />
                  <span>Back to All Chats</span>
                </span>
                <span className="chat-archive-bottom-count">{activeSessions.length}</span>
              </button>
            ) : (
              <button
                type="button"
                className="chat-archive-bottom-btn"
                onClick={() => {
                  setShowArchived(true);
                  setMenuOpenId(null);
                }}
              >
                <span className="chat-archive-bottom-left">
                  <ArchiveIcon size={14} />
                  <span>Archive</span>
                </span>
                <span className="chat-archive-bottom-right">
                  <span className="chat-archive-bottom-count">{archivedSessions.length}</span>
                  <ChevronRightIcon size={13} />
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="copilot-chips-bar">
        <MetalFx
          preset="chromatic"
          theme="dark"
          strength={0.95}
          className="metal-inline-wrap"
        >
          <button className="copilot-chip what-can-do-chip" onClick={onWhatCanDoClick}>
            <SparklesIcon size={12} />
            <span>What can Treasol do?</span>
          </button>
        </MetalFx>
        {shortcuts.slice(0, 4).map((sc) => (
          <button
            key={sc.id}
            className="copilot-chip"
            onClick={() => onSelectShortcut(sc)}
            title={sc.prompt}
          >
            <div className="chip-badge-wrap">
              <TokenBadge symbol={sc.iconType} />
            </div>
            <span>
              <TextWithArrows text={sc.label.split("(")[0].trim()} />
            </span>
          </button>
        ))}
      </div>

      <div className="treasol-chat-stream">
        {messages.map((msg) => {
          const callCount = msg.toolCalls?.length || 0;
          const isCallsOpen = Boolean(expandedCalls[msg.id]);
          return (
            <div
              key={msg.id}
              className={`chat-bubble-row ${msg.sender === "user" ? "user-row" : "treasol-row"}`}
            >
              {msg.sender === "treasol" && callCount > 0 && msg.toolCalls && (
                <div className="chat-mcp-accordion">
                  <button
                    type="button"
                    className={`chat-mcp-accordion-btn ${isCallsOpen ? "open" : ""}`}
                    onClick={() =>
                      setExpandedCalls((prev) => ({
                        ...prev,
                        [msg.id]: !prev[msg.id],
                      }))
                    }
                    aria-expanded={isCallsOpen}
                  >
                    <span className="chat-mcp-accordion-label">
                      {callCount === 1 ? "Call Service" : `${callCount} Call Service`}
                    </span>
                    <span className="chat-mcp-accordion-chevron">
                      <ChevronDownIcon size={11} />
                    </span>
                  </button>

                  {isCallsOpen && (
                    <div className="chat-mcp-tools-list">
                      {msg.toolCalls.map((tc, idx) => (
                        <div key={idx} className={`chat-mcp-pill ${tc.category}`}>
                          <span className="chat-mcp-pill-tag">
                            {tc.category === "tx" ? "TX" : tc.category === "strategy" ? "CRON" : "MCP"}: {tc.tool}
                          </span>
                          <span className="chat-mcp-pill-summary" title={tc.summary}>
                            {tc.summary}
                          </span>
                          {tc.result?.explorerUrl && (
                            <a
                              href={tc.result.explorerUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="chat-mcp-explorer-link"
                            >
                              Explorer ↗
                            </a>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className={`chat-bubble ${msg.sender === "user" ? "user-bubble" : "treasol-bubble"}`}>
                <div className="chat-bubble-body">
                  {msg.sender === "user" ? (
                    <p className="chat-user-p">{msg.text}</p>
                  ) : (
                    formatMessageContent(msg.text)
                  )}
                </div>

                <span className={msg.sender === "user" ? "chat-bubble-time-user" : "chat-bubble-time-assistant"}>
                  {msg.timestamp}
                </span>
              </div>

              {msg.sender === "treasol" && msg.provenance && (
                <div className="chat-provenance-chip">
                  <span className="chat-provenance-dot" aria-hidden="true">
                    <CheckIcon size={9} />
                  </span>
                  <span className="chat-provenance-hash font-mono" title={msg.provenance.digest}>
                    sha256:{msg.provenance.digest.slice(0, 8)}
                  </span>
                  {msg.provenance.onChainStatus === "confirmed" && msg.provenance.explorerUrl ? (
                    <a
                      href={msg.provenance.explorerUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="chat-provenance-link"
                      title={`SPL Memo Tx: ${msg.provenance.txSignature || ""}`}
                    >
                      On-Chain Memo ↗
                    </a>
                  ) : (
                    <span
                      className="chat-provenance-status"
                      title="Digest SHA-256 tersimpan di audit log lokal; bukti SPL Memo on-chain dicatat saat eksekusi trade"
                    >
                      Local SHA-256
                    </span>
                  )}
                </div>
              )}

              {msg.sender === "treasol" && msg.strategy && msg.strategyStatus === "confirmed" && (
                <div className="chat-confirmed-strategy-note">
                  <span className="chat-confirmed-strategy-label">
                    Strategy Saved · {msg.strategy.venue}
                  </span>
                  <div className="chat-confirmed-strategy-links">
                    {onOpenStrategyDrawer && (
                      <button
                        type="button"
                        className="chat-plain-link-btn"
                        onClick={() => onOpenStrategyDrawer(msg.strategy!, msg.id, "confirmed")}
                      >
                        Inspect ↗
                      </button>
                    )}
                    {onDeployStrategy && (
                      <button
                        type="button"
                        className="chat-plain-link-btn"
                        onClick={() => onDeployStrategy(msg.strategy!)}
                      >
                        <PlayIcon size={10} />
                        <span>Run Tick</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {loading && (
          <div className="chat-bubble-row treasol-row">
            <div className="chat-bubble treasol-bubble loading-bubble">
              <ThinkingOrb state="solving" size={20} theme="dark" color="#e4e4e7" />
              <span className="typing-text">Reasoning &amp; executing...</span>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      <div className="sidebar-input-dock" ref={creditDockRef}>
        {creditsModalOpen && (
          <div
            className="credits-floating-popover"
            role="dialog"
            aria-label="Top up AI Credits"
          >
            <div className="wallet-transfer-head">
              <div className="wallet-transfer-title-wrap">
                <span className="credits-modal-bolt">
                  <BoltIcon size={14} />
                </span>
                <h3 className="wallet-transfer-title">AI Credits</h3>
              </div>
              <button
                type="button"
                className="nav-icon-btn"
                onClick={() => !creditPayLoading && setCreditsModalOpen(false)}
                aria-label="Close AI Credits popover"
              >
                <CloseIcon size={14} />
              </button>
            </div>

            <div className="credits-balance-bar">
              <span className="credits-balance-label">Balance</span>
              <span className="credits-balance-value font-mono">
                {creditBalance?.credits ?? 0} cr
              </span>
            </div>

            <div className="wallet-transfer-section">
              <div className="wallet-transfer-label-row">
                <label htmlFor="credits-topup-input" className="wallet-transfer-label">
                  Amount
                </label>
                <span className="wallet-transfer-avail font-mono">
                  {creditAsset === "SOL"
                    ? `= ${estimatedCreditSol} SOL`
                    : `= $${estimatedCreditUsd.toFixed(2)} ${creditAsset}`}
                </span>
              </div>
              <div className="wallet-transfer-input-wrap">
                <input
                  id="credits-topup-input"
                  type="number"
                  min={10}
                  max={50000}
                  step={10}
                  className="wallet-transfer-input font-mono"
                  placeholder="50"
                  value={creditAmountInput}
                  disabled={creditPayLoading}
                  onChange={(e) => {
                    setCreditAmountInput(e.target.value);
                    setCreditPayError(null);
                  }}
                />
                <span className="security-unit-suffix font-mono">credits</span>
              </div>
              <div className="wallet-deposit-presets">
                {[50, 200, 500, 1000].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`security-chip font-mono ${parsedCreditAmount === preset ? "active" : ""}`}
                    onClick={() => {
                      setCreditAmountInput(String(preset));
                      setCreditPayError(null);
                    }}
                    disabled={creditPayLoading}
                  >
                    +{preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="wallet-transfer-section">
              <div className="wallet-transfer-label-row">
                <span className="wallet-transfer-label">Pay with</span>
                <span className="wallet-transfer-avail font-mono">
                  {creditAsset === "SOL"
                    ? `${agentSolBalance.toFixed(4)} SOL`
                    : creditAsset === "USDC"
                      ? `${(agentSplBalances?.usdc ?? 0).toFixed(2)} USDC`
                      : `${(agentSplBalances?.dUSDC ?? 0).toFixed(2)} dUSDC`}
                </span>
              </div>
              <div className="credits-asset-toggle" role="group" aria-label="Payment asset">
                {(["SOL", "dUSDC", "USDC"] as const).map((asset) => (
                  <button
                    key={asset}
                    type="button"
                    className={`credits-asset-btn font-mono ${creditAsset === asset ? "active" : ""}`}
                    onClick={() => {
                      setCreditAsset(asset);
                      setCreditPayError(null);
                    }}
                    disabled={creditPayLoading}
                  >
                    {asset}
                  </button>
                ))}
              </div>
              <div className="credits-source-toggle">
                <button
                  type="button"
                  className={`credits-source-btn ${creditSource === "agent_wallet" ? "active" : ""}`}
                  onClick={() => {
                    setCreditSource("agent_wallet");
                    setCreditPayError(null);
                  }}
                  disabled={creditPayLoading}
                >
                  <WalletIcon size={13} />
                  <span>Agent Wallet</span>
                </button>
                <button
                  type="button"
                  className={`credits-source-btn ${creditSource === "main_wallet" ? "active" : ""}`}
                  onClick={() => {
                    setCreditSource("main_wallet");
                    setCreditPayError(null);
                  }}
                  disabled={creditPayLoading || !canUseMainWallet}
                >
                  <SolanaMark size={13} />
                  <span>Main Wallet</span>
                </button>
              </div>
            </div>

            {creditPayError && (
              <div className="wallet-transfer-error" role="alert">
                {creditPayError}
              </div>
            )}

            {creditPaySuccess && (
              <div className="credits-success-banner" role="status">
                <span className="font-mono">
                  +{creditPaySuccess.credits} cr (
                  {creditPaySuccess.paymentAsset &&
                  creditPaySuccess.paymentAsset !== "SOL" &&
                  creditPaySuccess.amountToken != null
                    ? `${creditPaySuccess.amountToken} ${creditPaySuccess.paymentAsset}`
                    : `${creditPaySuccess.amountSol} SOL`}
                  )
                </span>
                <a
                  href={creditPaySuccess.explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="chat-mcp-explorer-link"
                >
                  Explorer ↗
                </a>
              </div>
            )}

            <div className="wallet-transfer-footer">
              <button
                type="button"
                className="sk-btn-sm"
                onClick={() => setCreditsModalOpen(false)}
                disabled={creditPayLoading}
              >
                Close
              </button>
              <MetalFx preset="chromatic" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                <button
                  type="button"
                  className="sk-btn-sm accent"
                  disabled={creditPayLoading || !onPurchaseCredits || parsedCreditAmount < 10}
                  onClick={async () => {
                    if (!onPurchaseCredits) return;
                    if (parsedCreditAmount < 10) {
                      setCreditPayError(
                        creditAsset === "SOL"
                          ? "Minimum 10 credits (0.002 SOL)."
                          : `Minimum 10 credits ($0.20 ${creditAsset}).`
                      );
                      return;
                    }
                    setCreditPayLoading(true);
                    setCreditPayError(null);
                    setCreditPaySuccess(null);
                    try {
                      const res = await onPurchaseCredits(parsedCreditAmount, creditSource, creditAsset);
                      setCreditPaySuccess(res.purchase);
                    } catch (err: any) {
                      setCreditPayError(err?.message || "Payment failed");
                    } finally {
                      setCreditPayLoading(false);
                    }
                  }}
                >
                  {creditPayLoading
                    ? "Sending..."
                    : creditAsset === "SOL"
                      ? `Pay ${estimatedCreditSol} SOL`
                      : `Pay $${estimatedCreditUsd.toFixed(2)} ${creditAsset}`}
                </button>
              </MetalFx>
            </div>
          </div>
        )}

        <FloatingApprovalDock items={pendingApprovals} globalBusy={loading} />

        <BorderBeam
          size="md"
          colorVariant="colorful"
          strength={0.7}
          theme="dark"
          borderRadius={14}
          className="sidebar-prompt-beam-wrap"
        >
        <div className="sidebar-prompt-card">
          <textarea
            className="sidebar-prompt-textarea"
            rows={2}
            placeholder="Ask Treasol or execute via MCP... (e.g. swap 5 dollar dari sol ke dusdc)"
            value={currentPrompt}
            onChange={(e) => onPromptChange(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={loading}
          />
          <div className="sidebar-prompt-footer">
            <div className="sidebar-footer-left">
              <div className="sk-model-select-wrap">
                <SparklesIcon size={11} />
                <select
                  className="sk-model-select"
                  value={selectedModel}
                  onChange={(e) => onSelectModel && onSelectModel(e.target.value)}
                  aria-label="Select AI model"
                >
                  <option value="gpt-oss-120b">GPT-OSS 120B (2 cr)</option>
                  <option value="qwen-3.8-27b">Qwen 3.8 27B (1 cr)</option>
                  <option value="gemini-3-flash-preview">Gemini 3 Flash (2 cr)</option>
                  <option value="gemini-2.5-flash">Gemini 2.5 Flash (2 cr)</option>
                  <option value="gemini-2.5-flash-lite">Gemini 2.5 Lite (1 cr)</option>
                  <option value="deterministic-mcp">Offline MCP (Free)</option>
                </select>
              </div>

              {onChangeExecutionMode && (
                <div className="sk-perm-toggle" role="group" aria-label="Execution permission mode">
                  <button
                    type="button"
                    className={`sk-perm-btn ${executionMode === "ask" ? "active ask" : ""}`}
                    onClick={() => onChangeExecutionMode("ask")}
                    title="Ask mode: requires Approve click before trading"
                  >
                    Ask
                  </button>
                  <button
                    type="button"
                    className={`sk-perm-btn ${executionMode === "auto" ? "active auto" : ""}`}
                    onClick={() => onChangeExecutionMode("auto")}
                    title="Auto mode: executes within Security Settings limits"
                  >
                    Auto
                  </button>
                </div>
              )}

              <button
                type="button"
                className={`sk-credit-pill ${creditsModalOpen ? "open" : ""} ${
                  creditBalance && creditBalance.credits === 0
                    ? "empty"
                    : creditBalance && creditBalance.credits <= 3
                      ? "low"
                      : ""
                }`}
                onClick={() => {
                  setCreditPayError(null);
                  setCreditPaySuccess(null);
                  setCreditsModalOpen((prev) => !prev);
                }}
                aria-expanded={creditsModalOpen}
                title={
                  creditBalance
                    ? `AI Credits: ${creditBalance.credits} cr. Top up with SOL, dUSDC, or USDC.`
                    : "AI Credits"
                }
              >
                <span className="sk-credit-pill-bolt">
                  <BoltIcon size={10} />
                </span>
                {creditLoading && !creditBalance ? (
                  <span className="sk-skeleton sk-skel-line" style={{ width: 28, height: 11 }} />
                ) : (
                  <span className="font-mono">
                    {creditBalance ? `${creditBalance.credits} cr` : "10 cr"}
                  </span>
                )}
              </button>
            </div>

            <div className="sidebar-prompt-actions">
              {onClearChat && messages.length > 1 && (
                <button
                  className="sidebar-clear-btn"
                  onClick={onClearChat}
                  title="Clear chat history"
                  type="button"
                >
                  <RefreshIcon size={13} />
                </button>
              )}
              <MetalFx
                ref={sendMetalRef}
                preset="chromatic"
                variant="circle"
                theme="dark"
                innerShadow
                strength={currentPrompt.trim() || loading ? 0.95 : 0.4}
                paused={!currentPrompt.trim() && !loading}
                className="metal-circle-wrap"
              >
                <button
                  className="sidebar-send-btn"
                  onClick={handleSend}
                  disabled={!currentPrompt.trim() || loading}
                  title={currentPrompt.trim() ? "Send to Treasol AI" : "Enter a message"}
                  aria-label="Send message"
                >
                  {loading ? <ThinkingOrb state="working" size={20} theme="dark" color="#e4e4e7" /> : <ArrowUpIcon size={15} />}
                </button>
              </MetalFx>
            </div>
          </div>
        </div>
        </BorderBeam>
      </div>
    </aside>
  );
}
