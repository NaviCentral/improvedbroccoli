# improvedbroccoli

A private, single-user Kalshi workstation for Windows 11 x64, built with Electron, TypeScript and React, aiming at TradingView
parity for Kalshi's perpetual contracts first (orders on perps are its primary use) and its event contracts: a chart for each instrument, technical analysis on it, and orders
placed and closed from the chart. It talks only to Kalshi's production API; tests and CI use a simulated Kalshi. It is a fork of
fluffyfiesta (`NaviCentral/fluffyfiesta`), whose tree it imported once on 2026-11-29 and which goes on beside it; it carries
fluffyfiesta's money path, which came from Kenning, KaDesk and KVoo before it.

- **Working notes for Claude Code, and where things stand:** [CLAUDE.md](CLAUDE.md).
- **The plan:** [docs/plan.md](docs/plan.md).
- **The decisions:** [docs/decisions.md](docs/decisions.md).
- **Setting up and running:** [workstation setup](docs/workstation-setup.md).
- **The money path's rules:** [placing an order](docs/order-entry.md), [positions and closes](docs/positions.md),
  [stopping trading](docs/stopping.md) and [the ledger](docs/ledger.md).
- **The rest:** [Kalshi's facts](docs/kalshi-facts.md), [pricing and value](docs/pricing.md), [the screen](docs/screen.md),
  [the main process](docs/desktop.md), [market data](docs/market-data.md), [the raw feed](docs/raw-feed.md),
  [the track record](docs/track-record.md), [open items](docs/open-items.md), [the import](docs/import.md) and
  [checkpoints](docs/checkpoints.md) (the last two, and the run sheets, are fluffyfiesta's history).
