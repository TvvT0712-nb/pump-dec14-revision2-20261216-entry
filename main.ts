// Entry: learned-selection strategy wired to the replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';
const strategy = makeStrategy(); // model v2 + robust params, grade-local +190.53
await runBot(strategy as any);
