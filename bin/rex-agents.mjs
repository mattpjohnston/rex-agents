#!/usr/bin/env node
import { main } from "../src/cli.ts";
import { errorText } from "../src/types.ts";

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${errorText(error)}\n`);
  process.exitCode = 1;
}
