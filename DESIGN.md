# DESIGN.md — Treasol Design System (Powered by Pools.xyz Design Language)

Treasol (Natural Language Trading Agent) design system adopting the visual architecture, typography, tokens, and component ergonomics of **Pools.xyz**.

---

## 1. Design Ethos: High-Frequency DeFi, Safety Terminal & Natural Language Execution

Pools.xyz combines the raw utility of high-frequency on-chain trading with an ultra-polished Swiss graphic design foundation:
- **Stealth Deep Surfaces**: Deep matte dark base (`#131313`) layered with elevated panels (`#1F1F1F` and `#242424`).
- **Electric Acid Lime Accent**: Brand green (`#D0ED27`) delivering vibrant energy for profitable PnL, strategy deployment, and active execution.
- **Hyper-Pop Magenta / Violet Secondary**: Electric accent (`#FF37C7`) for prompt parsing tags, high-priority state chips, and wallet connectivity.
- **Safety Indicators**: Critical Coral Red (`#FF593C`) dedicated to the Kill Switch and stop-loss triggers; Amber Gold (`#FFBF17`) for Paper Trading sandbox mode and pending conditions.
- **Basel & Grotesk Typography**: Geometric precision, tight tracking, and clean mono figures.
- **Pill Badges & Rounded Ergonomics**: Generous card radius (`16px`-`20px`) with tight inner pill badges (`9999px`).
- **Anti-Slop Cleanliness**: Zero generic icon libraries. Text-only functional buttons, real vector marks for protocols/chains (Jupiter, Solana), and crisp telemetry visualization.

---

## 2. Color Palette (Extracted directly from Pools.xyz)

### Core Surfaces & Neutrals
| Token | Hex / Value | Role |
|---|---|---|
| `--surface-1` | `#131313` | Root base terminal background |
| `--surface-1-hovered` | `#1A1A1A` | Root interactive hover |
| `--surface-2` | `#1F1F1F` | Elevated strategy cards & monitor container surface |
| `--surface-2-hovered` | `#242424` | Elevated card hover state |
| `--surface-3` | `rgba(255, 255, 255, 0.12)` | Subtle borders, divider lines, and tags |
| `--surface-3-solid` | `#393939` | Solid input borders and divider lines |
| `--neutral-1` | `#FFFFFF` | Primary high-contrast text |
| `--neutral-2` | `rgba(255, 255, 255, 0.65)` | Secondary helper text & labels |
| `--neutral-3` | `rgba(255, 255, 255, 0.38)` | Placeholder, disabled, and tertiary telemetry labels |

### Brand & Semantic Accents
| Token | Hex / Value | Role |
|---|---|---|
| `--pools-brand-green` | `#D0ED27` | Primary electric lime (Positive PnL, Deploy Strategy, Active Bot) |
| `--accent-1` | `#FF37C7` | Vivid magenta (Natural language prompt highlight, wallet state) |
| `--accent-2-solid` | `#261621` | Dark magenta tint for badge backgrounds |
| `--success` | `#21C95E` | Emerald green for verified on-chain permit confirmation |
| `--warning` | `#FFBF17` | Amber gold for Paper Trading sandbox & pending trigger alerts |
| `--critical` | `#FF593C` | Coral red for Kill Switch, stop-loss, and delegation revocation |

---

## 3. Typography Hierarchy

- **Display & Titles**: `Space Grotesk` / `Basel Grotesk` — `font-weight: 600-700`, `letter-spacing: -0.02em`
- **Body & Controls**: `Inter` — `font-weight: 400-500`, neutral readable line-height
- **Numerical, PnL & Addresses**: `JetBrains Mono` — `font-weight: 500`, clean tabular alignment for prices, funding rates, slippage limits, and address truncations (`7xKX...3bWq`)

---

## 4. Components & Layout Standards

### Terminal Split Layout
- Left panel: Natural Language Strategy Composer & Structured Parameter Preview.
- Right panel: Live Strategy Monitor, Paper Trading Ledger, and Permit Safeguard Controls.

### Cards & Surfaces
- Root background is `--surface-1` (`#131313`).
- Cards use `--surface-2` (`#1F1F1F`) with a 1px border of `--surface-3` (`rgba(255,255,255,0.08)`).
- Card border-radius is `16px` to `20px` (`rounded-2xl`).
- Hover state smoothly elevates border to `--surface-3-hovered` (`rgba(255,255,255,0.16)`).

### Pill Badges
- Strict pill silhouette (`rounded-full`, `px-3 py-1 text-xs font-medium`).
- **Paper Trading**: `bg-[#FFBF17]/10 text-[#FFBF17] border border-[#FFBF17]/25`
- **Live Automated**: `bg-[#D0ED27]/10 text-[#D0ED27] border border-[#D0ED27]/25`
- **Permit Active**: `bg-[#21C95E]/10 text-[#21C95E] border border-[#21C95E]/25`
- **Revoked / Inactive**: `bg-white/5 text-neutral3 border border-white/10`

### Buttons & Inputs
- **Primary Action (Run / Deploy)**: Solid Pools Brand Green (`#D0ED27`), black text (`#131313`), `font-weight: 600`, `rounded-full`.
- **Kill Switch (Emergency Revoke)**: Coral Red (`#FF593C`), white text, `font-weight: 700`, `rounded-full`, instant single-click freeze.
- **Secondary Action (Simulate / Test)**: Outlined tinted surface (`bg-white/5 hover:bg-white/10 text-white border border-white/10`, `rounded-full`).
- **Strategy Prompt Input**: Deep inset background (`#131313`), subtle border (`rgba(255,255,255,0.1)`), `rounded-xl`, focused with lime/magenta ring.

---

## 5. Iconography: Zero Universal Libraries
Following the anti-slop rules:
- **No Lucide / Heroicons blankets**: All main buttons are text-only.
- **Real vector marks only**: Solana logo gradient, Jupiter DEX mark, wallet provider marks.
- **Micro-structural SVGs**: Inline 1-path SVGs for chevrons and status dots.
- **Visual telemetry**: Native proportional progress bars for slippage ceilings and daily spend caps.
