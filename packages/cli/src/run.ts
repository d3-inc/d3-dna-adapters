import { classifyAnswer, failed, type CheckedOutcome, type CheckOutcome } from './answer';
import { callCheckApi, type FetchLike } from './api';
import { parseCliArgs, USAGE, type CheckCommand } from './args';
import { useColour } from './colour';
import { EXIT_COULD_NOT_JUDGE, EXIT_OK, exitCodeFor, minScoreMessage, type ExitCode } from './exit';
import { renderFixPrompt } from './fix-prompt';
import { renderReport } from './render';
import { apiKeyFrom, buildCheckRequest, type CheckRequest } from './request';
import { retryWaitSeconds } from './retry';
import { CLI_VERSION } from './version';

export interface Output {
  write(chunk: string | Uint8Array): unknown;
}

export interface CliDeps {
  fetch: FetchLike;
  env: Readonly<Record<string, string | undefined>>;
  stdout: Output & { isTTY?: boolean };
  stderr: Output;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

export const FRESH_NEEDS_KEY = '--fresh needs an API key: set D3_API_KEY';

async function askOnce(request: CheckRequest, fetchApi: FetchLike): Promise<CheckOutcome> {
  const call = await callCheckApi(request, fetchApi);
  return call.ok ? classifyAnswer(call.answer) : failed(call.message);
}

export async function fetchCheck(request: CheckRequest, deps: CliDeps): Promise<CheckOutcome> {
  const first = await askOnce(request, deps.fetch);
  if (first.kind !== 'rate_limited') return first;

  const waitSeconds = retryWaitSeconds(first.retryAfter, deps.now());
  if (waitSeconds === null) return failed(first.message);

  deps.stderr.write(`dna: ${first.message} Retrying in ${waitSeconds} s.\n`);
  await deps.sleep(waitSeconds * 1000);
  const second = await askOnce(request, deps.fetch);
  return second.kind === 'rate_limited' ? failed(second.message) : second;
}

export function checkOutput(
  command: CheckCommand,
  outcome: CheckedOutcome,
  options: { colour: boolean; hasApiKey: boolean }
): string | Uint8Array {
  if (command.json) return outcome.bytes;

  if (command.fix) return renderFixPrompt(outcome.body, { hasApiKey: options.hasApiKey });

  return renderReport(outcome.body, { colour: options.colour });
}

async function runCheck(command: CheckCommand, deps: CliDeps): Promise<ExitCode> {
  const apiKey = apiKeyFrom(deps.env);
  if (command.fresh && apiKey === null) {
    deps.stderr.write(`dna: ${FRESH_NEEDS_KEY}\n`);
    return EXIT_COULD_NOT_JUDGE;
  }

  const outcome = await fetchCheck(buildCheckRequest(command, apiKey, CLI_VERSION), deps);
  if (outcome.kind !== 'checked') {
    deps.stderr.write(`dna: ${outcome.message}\n`);
    return EXIT_COULD_NOT_JUDGE;
  }

  const colour = useColour(deps.stdout.isTTY === true, deps.env);
  deps.stdout.write(checkOutput(command, outcome, { colour, hasApiKey: apiKey !== null }));

  const { score } = outcome.body.readiness;
  const gateMessage = minScoreMessage(score, command.minScore);
  if (gateMessage !== null) deps.stderr.write(`dna: ${gateMessage}\n`);

  return exitCodeFor(score, command.minScore);
}

async function runCommand(argv: readonly string[], deps: CliDeps): Promise<ExitCode> {
  const command = parseCliArgs(argv);
  switch (command.kind) {
    case 'help':
      deps.stdout.write(USAGE);
      return EXIT_OK;
    case 'version':
      deps.stdout.write(`${CLI_VERSION}\n`);
      return EXIT_OK;
    case 'usage_error':
      deps.stderr.write(`dna: ${command.message}\n\n${USAGE}`);
      return EXIT_COULD_NOT_JUDGE;
    case 'check':
      return runCheck(command, deps);
  }
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<ExitCode> {
  try {
    return await runCommand(argv, deps);
  } catch (error) {
    deps.stderr.write(`dna: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_COULD_NOT_JUDGE;
  }
}
