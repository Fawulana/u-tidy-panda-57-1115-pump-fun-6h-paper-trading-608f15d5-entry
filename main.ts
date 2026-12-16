// Pump.fun 6H paper-trading sprint entry: whale-accumulation follower, tuned round
// (distinct-wallet and net-flow entry filters, every-batch pyramiding with overlapping
// adds, cash reserve and chunked exit sells; see strategy.ts).
// The grader runs `node /bot/main.ts`; the wire shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte under vendor/. Deterministic and offline: no clock, no randomness,
// no environment, no network.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
