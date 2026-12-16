// Entry point: wire the learned-selection strategy to the replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy() as any);
