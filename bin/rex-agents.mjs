#!/usr/bin/env node
import { existsSync } from "node:fs";

// Linked checkouts use the source. npm packages omit cli.ts because Node
// won't strip types under node_modules.
const source = existsSync(new URL("../src/cli.ts", import.meta.url));
const { main } = source ? await import("../src/cli.ts") : await import("../dist/cli.js");
const { errorText } = source ? await import("../src/types.ts") : await import("../dist/types.js");

const BUGS_URL = "https://github.com/mattpjohnston/rex-agents/issues";

function isInternalCrash(error) {
  return (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${errorText(error)}\n`);
  if (isInternalCrash(error)) {
    process.stderr.write(`Bugs: ${BUGS_URL}\n`);
  }
  process.exitCode = 1;
}
