// Pump.fun 6H Paper Bot Sprint entry: the cross-and-ride bot.
//
// The harness speaks agent-fun/replay/v2: a hello line, then one batch per slot carrying events,
// marks, fills and the account, answered by one reply of orders per batch. All trading logic
// lives in strategy.ts; this file only wires it to the vendored protocol shim. The bot is paper
// only: it never touches a chain, a wallet, or real funds.

import { runBot } from './vendor/makefun-bot.ts';
import { createRider } from './strategy.ts';

await runBot(createRider());
