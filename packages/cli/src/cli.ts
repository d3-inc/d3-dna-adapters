#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { runCli } from './run';

process.exitCode = await runCli(process.argv.slice(2), {
  fetch: (url, init) => fetch(url, init),
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  sleep: async (ms) => {
    await sleep(ms);
  },
  now: () => new Date(),
});
