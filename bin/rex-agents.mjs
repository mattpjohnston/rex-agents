#!/usr/bin/env node
import { main } from "../src/cli.ts";
import { errorText } from "../src/types.ts";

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
