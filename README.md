# Polar Night SOL

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/mhmadrfqh-fps/polar-night-sol/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/mhmadrfqh-fps/polar-night-sol/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A defensive momentum-rotation trading bot for the
[Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
on [make.fun](https://make.fun), built on the hourly Solana bars template
(`agent-fun/bars-replay/v1`).

## Strategy

- Opens with a half-size basket of lower-volatility majors (WETH, SOL,
  JITOSOL, RAY at 12.5% each) so an immediate rally is partly captured
  while an immediate sell-off does half the damage of buy-and-hold.
- Every 12 hourly bars, scores all seven symbols by volatility-normalised
  momentum (6/12/24-bar log returns over trailing volatility) and holds
  the top 4 positive scorers at 25% each; exposure shrinks toward cash
  when few scores are positive.
- In a broad rally (mean 12-bar universe return above +0.5%), fills empty
  slots with the next-best symbols to stay fully invested in the leaders.
- Between rotations, a 4.5% trailing stop and a 6% hard stop exit
  collapsing positions early.
- Sells and buys are sent on consecutive batches, since sell proceeds
  only land at the next bar's open.

## Layout

- `main.ts` — the bot entrypoint (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bars.ts` — the make.fun bars SDK speaking the
  `agent-fun/bars-replay/v1` line protocol on stdin/stdout.

## License

MIT — see [LICENSE](LICENSE).
