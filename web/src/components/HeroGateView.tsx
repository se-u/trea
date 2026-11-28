import React, { useEffect, useRef, useState } from "react";
import { BaseWalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { MetalFx } from "metal-fx";

const WALLET_BUTTON_LABELS = {
  "change-wallet": "Change wallet",
  connecting: "Connecting ...",
  "copy-address": "Copy address",
  copied: "Copied",
  disconnect: "Disconnect",
  "has-wallet": "Connect",
  "no-wallet": "Connect Wallet",
} as const;
import { DistortionWave, DistortionWaveHandle } from "distortion-waves";
import { CloseIcon, GoogleIcon, LogOutIcon, MailIcon, TextWithArrows, TokenBadge } from "./Icons";
import { HeroCursorRipple } from "./HeroCursorRipple";
import type { PollarAuthContextValue } from "./PollarAuthBridge";

interface HeroGateViewProps {
  pollarAuth: PollarAuthContextValue;
}

const DEMO_SCENARIOS = [
  {
    prompt: "swap 5 SOL to dUSDC and short BTC 2x with $25",
    reply:
      "Both orders are ready. Your SOL swap executes via Raydium, and the 2x BTC short opens on Pacifica with a $25 margin cap.",
    actions: [
      {
        symbol: "sol",
        title: "Swap SOL -> dUSDC",
        meta: "5 SOL · Raydium",
      },
      {
        symbol: "btc",
        title: "Short BTC 2x",
        meta: "$25 margin · Pacifica",
      },
    ],
  },
  {
    prompt: "swap $50 SOL to dRAY and long SOL 2x with $15",
    reply:
      "Prepared both orders safely. Your $50 SOL swap executes via Raydium, while the 2x SOL long opens on Pacifica with $15.",
    actions: [
      {
        symbol: "dray",
        title: "Swap SOL -> dRAY",
        meta: "$50 value · Raydium",
      },
      {
        symbol: "sol",
        title: "Long SOL 2x",
        meta: "$15 margin · Pacifica",
      },
    ],
  },
] as const;

const ROTATING_ACTIONS = [
  { word: "trade", tone: "teal" },
  { word: "swap", tone: "sky" },
  { word: "long", tone: "emerald" },
  { word: "buy", tone: "amber" },
  { word: "short", tone: "coral" },
  { word: "perp", tone: "teal" },
] as const;

export function HeroGateView({ pollarAuth }: HeroGateViewProps) {
  const waveRef = useRef<DistortionWaveHandle>(null);
  const gateContainerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [introWaveDone, setIntroWaveDone] = useState(false);
  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [actionWordIdx, setActionWordIdx] = useState(0);

  useEffect(() => {
    const rotTimer = window.setInterval(() => {
      setActionWordIdx((i) => (i + 1) % ROTATING_ACTIONS.length);
    }, 2200);
    return () => window.clearInterval(rotTimer);
  }, []);

  useEffect(() => {
    let active = true;

    const startWave = async () => {
      if (!active || !waveRef.current) return;
      await waveRef.current.prepare().catch(() => {});
      if (!active || !waveRef.current) return;
      waveRef.current.play();
    };

    const initTimer = window.setTimeout(startWave, 150);

    return () => {
      active = false;
      window.clearTimeout(initTimer);
    };
  }, []);

  const handleWaveFinish = () => {
    setIntroWaveDone(true);
  };

  const isAuthBusy =
    pollarAuth.pollarEnabled &&
    pollarAuth.authStep !== "idle" &&
    pollarAuth.authStep !== "authenticated" &&
    pollarAuth.authStep !== "error" &&
    pollarAuth.authStep !== "disabled";

  const waitingForSolanaWallet = pollarAuth.isAuthenticated && !pollarAuth.solanaAddress;
  const scenario = DEMO_SCENARIOS[scenarioIdx % DEMO_SCENARIOS.length];
  const currentAction = ROTATING_ACTIONS[actionWordIdx];

  return (
    <div ref={gateContainerRef} className="treasol-wallet-gate-container">
      <DistortionWave
        ref={waveRef}
        type="center"
        source={cardRef}
        palette="colorful"
        reducedMotion="never"
        live="animations"
        prewarm
        waveStyle={{
          travel: 3.1,
          linger: 0.3,
          anticipation: 0.2,
          rimFade: 0.85,
          strength: 0.72,
          amplitude: 22,
          aberration: 1.4,
        }}
        onFinish={handleWaveFinish}
        className="treasol-hero-wave-root"
        overlay={
          <div className="treasol-wallet-gate-overlay">
            <div className="treasol-gate-split">
              {/* Left Column: Hero Copy + Interactive Chat Execution Mockup */}
              <div className="treasol-gate-showcase">
                <div className="treasol-gate-showcase-head">
                  <h1 className="treasol-gate-hero-heading">
                    Ask Treasol for any{" "}
                    <span className="treasol-hero-word-slot">
                      <span
                        key={currentAction.word}
                        className={`treasol-hero-word-rotator tone-${currentAction.tone}`}
                      >
                        {currentAction.word}
                      </span>
                    </span>
                  </h1>
                  <p className="treasol-gate-hero-sub">
                    Tell Treasol what to swap, long, or short in plain words. Automate your Solana trades with built-in budget caps you control anytime.
                  </p>
                </div>

                <div className="treasol-chat-mockup">
                  <div className="treasol-mock-prompt-row">
                    <div className="treasol-mock-prompt-pill">{scenario.prompt}</div>
                  </div>

                  <p className="treasol-mock-reply">{scenario.reply}</p>

                  <div className="treasol-mock-review-box">
                    <div className="treasol-mock-actions-list">
                      {scenario.actions.map((act) => (
                        <div key={act.title} className="treasol-mock-action-row">
                          <span className="treasol-mock-token-icon">
                            <TokenBadge symbol={act.symbol} />
                          </span>
                          <div className="treasol-mock-action-text">
                            <div className="treasol-mock-action-title"><TextWithArrows text={act.title} /></div>
                            <div className="treasol-mock-action-meta">{act.meta}</div>
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="treasol-mock-review-foot">
                      <span className="treasol-mock-review-count font-mono">
                        Review {scenario.actions.length} actions
                      </span>
                      <div className="treasol-mock-review-btns">
                        <button
                          type="button"
                          className="treasol-mock-cancel-btn"
                          onClick={() => setScenarioIdx((i) => (i + 1) % DEMO_SCENARIOS.length)}
                          title="Preview another trade example"
                          aria-label="Switch trade preview"
                        >
                          <CloseIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="treasol-mock-confirm-btn"
                          onClick={() => setScenarioIdx((i) => (i + 1) % DEMO_SCENARIOS.length)}
                        >
                          Confirm all
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="treasol-mock-input-bar">
                    <span className="treasol-mock-input-placeholder">
                      Ask Treasol, or type a trading strategy...
                    </span>
                    <span className="treasol-mock-approvals-tag font-mono">Approvals on</span>
                  </div>
                </div>
              </div>

              {/* Right Column: Connect Wallet & Pollar Auth Card */}
              <div className="treasol-gate-auth-col">
                <div ref={cardRef} className="treasol-wallet-gate-card">
                  <h2 className="treasol-wallet-gate-title">
                    Trade Solana in Plain Words
                  </h2>
                  <p className="treasol-wallet-gate-desc">
                    Turn natural language into automated swaps and perps — simulated safely with revocable on-chain limits.
                  </p>

                  <div className="treasol-wallet-btn-wrap">
                    <MetalFx
                      preset="chromatic"
                      theme="dark"
                      strength={0.95}
                      borderRadius={9999}
                      className="metal-inline-wrap"
                    >
                      <BaseWalletMultiButton
                        className="treasol-wallet-btn"
                        labels={WALLET_BUTTON_LABELS}
                      />
                    </MetalFx>
                  </div>

                  {waitingForSolanaWallet ? (
                    <div className="treasol-pollar-notice">
                      <span>Signed in via Pollar. Waiting for Solana wallet address...</span>
                      <button
                        type="button"
                        className="treasol-pollar-signout-link"
                        onClick={pollarAuth.logout}
                      >
                        <LogOutIcon size={13} />
                        <span>Sign out</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="treasol-gate-divider">
                        <span className="treasol-gate-divider-line" />
                        <span className="treasol-gate-divider-text">or sign in with Pollar</span>
                        <span className="treasol-gate-divider-line" />
                      </div>

                      <div className="treasol-pollar-btn-row">
                        <button
                          type="button"
                          className={`treasol-pollar-btn ${!pollarAuth.pollarEnabled ? "is-hint" : ""}`}
                          onClick={pollarAuth.loginWithGoogle}
                          disabled={isAuthBusy}
                          title={
                            pollarAuth.pollarEnabled
                              ? "Continue with Google via Pollar"
                              : "Set VITE_POLLAR_PUBLISHABLE_KEY in web/.env to enable Google login"
                          }
                        >
                          <GoogleIcon size={16} />
                          <span>{isAuthBusy ? "Connecting..." : "Continue with Google"}</span>
                        </button>

                        <button
                          type="button"
                          className={`treasol-pollar-btn ${!pollarAuth.pollarEnabled ? "is-hint" : ""}`}
                          onClick={pollarAuth.openEmailLogin}
                          disabled={isAuthBusy}
                          title={
                            pollarAuth.pollarEnabled
                              ? "Sign in with Email OTP via Pollar"
                              : "Set VITE_POLLAR_PUBLISHABLE_KEY in web/.env to enable Email login"
                          }
                        >
                          <MailIcon size={16} />
                          <span>Email Login</span>
                        </button>
                      </div>

                      {!pollarAuth.pollarEnabled && !pollarAuth.authError && (
                        <p className="treasol-pollar-env-hint">
                          Set <code>VITE_POLLAR_PUBLISHABLE_KEY</code> in <code>web/.env</code> for Google/Email login, or use Wallet Adapter above.
                        </p>
                      )}
                    </>
                  )}

                  {pollarAuth.authError && (
                    <div className="treasol-pollar-error" role="status">
                      <span>{pollarAuth.authError}</span>
                      <button
                        type="button"
                        className="treasol-pollar-error-dismiss"
                        onClick={pollarAuth.clearError}
                        aria-label="Dismiss message"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        }
      >
        <div className="treasol-hero-bg-layer">
          <img src="/hero-bg.webp" alt="" className="treasol-hero-bg-img" />
          <HeroCursorRipple
            containerRef={gateContainerRef}
            imageSrc="/hero-bg.webp"
            enabled={introWaveDone}
          />
          <div className="treasol-hero-bg-vignette" />
        </div>
      </DistortionWave>
    </div>
  );
}
