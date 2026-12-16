// Deep-Water Rider entrypoint: hand the strategy to the kit's
// paper-trading runner. No real funds, keys, or orders are involved;
// the strategy is deterministic, so dev and final runs agree.
import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
