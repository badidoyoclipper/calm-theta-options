// Calm Theta Options, sandbox entrypoint.
//
// The grader runs this file offline with no secrets and no network. Its only
// job is to hand over PREDICTED.json, the signed bind receipt that links this
// entry to the fresh predicted.gg agent racing the options window. All live
// trading happens outside the sandbox: node/bot.mjs runs on the entrant's own
// machine against the predicted.gg paper API, long options only, small
// premium budgets, drawdown halts, flatten before the deadline.
//
// Paths come from the harness environment, with the conventional defaults:
// the repository is mounted at /bot and output is collected from /output.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });

const source = join(repoDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');
try {
  copyFileSync(source, target);
  console.log(`PREDICTED.json copied to ${target}`);
} catch (err) {
  console.error(`could not copy ${source} to ${target}: ${(err as Error).message}`);
  process.exit(1);
}
