// Clean Sniper — a Sharpe-first paper bot for the pump.fun replay harness.
//
// The whole program is this file plus strategy.ts; the wire protocol lives in the vendored
// shim under vendor/ (a byte-identical copy of the kit SDK, not my code). Everything the
// strategy decides is a pure function of the batches it has been fed: no clock reads, no
// randomness, no file or network access, so the grader's two executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { buildStrategy, TUNING } from './strategy.ts';

const strategy = buildStrategy(TUNING);

await runBot({
  onBatch: (state, batch) => strategy.handleBatch(state, batch),
});
