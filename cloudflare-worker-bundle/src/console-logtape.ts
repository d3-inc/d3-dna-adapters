// Stands in for @logtape/logtape in worker.js, and nowhere else: LogTape is 95 KB
// of a 150 KB bundle, and the adapter uses four of its functions to write a line
// to the console. scripts/generate-worker.ts aliases the package to this file;
// console-logtape.spec.ts holds it to the lines LogTape itself writes.
//
// One difference: LogTape reads `{name}` in a message as a property to
// substitute. This writes the message as it is.

const LEVELS = ['trace', 'debug', 'info', 'warning', 'error', 'fatal'] as const;

type LogLevel = (typeof LEVELS)[number];

const CONSOLE_METHOD = {
  trace: 'debug',
  debug: 'debug',
  info: 'info',
  warning: 'warn',
  error: 'error',
  fatal: 'error',
} as const satisfies Record<LogLevel, keyof Console>;

interface LogRecord {
  category: readonly string[];
  level: LogLevel;
  message: readonly unknown[];
  properties: Record<string, unknown>;
}

type Sink = (record: LogRecord) => void;

interface LoggerConfig {
  category: readonly string[];
  lowestLevel: LogLevel;
  sinks: readonly string[];
}

interface Route {
  category: readonly string[];
  lowestLevel: LogLevel;
  sinks: readonly Sink[];
}

// Empty until configureSync: an unconfigured logger writes nothing, as in LogTape.
let routes: Route[] = [];

export function configureSync(config: {
  sinks: Record<string, Sink>;
  loggers: readonly LoggerConfig[];
}): void {
  routes = config.loggers.map(({ category, lowestLevel, sinks }) => ({
    category,
    lowestLevel,
    sinks: sinks.map((name) => config.sinks[name]),
  }));
}

export function resetSync(): void {
  routes = [];
}

export function getConsoleSink(options: { formatter: (record: LogRecord) => readonly unknown[] }): Sink {
  return (record) => console[CONSOLE_METHOD[record.level]](...options.formatter(record));
}

type Log = (message: string, properties?: Record<string, unknown>) => void;

/** The three calls the bundle makes; `loggerCallProblem` refuses a build that makes another. */
export function getLogger(category: readonly string[]): { info: Log; warn: Log; error: Log } {
  const at =
    (level: LogLevel): Log =>
    (message, properties = {}) => {
      for (const route of routes) {
        if (!isUnder(category, route.category) || isBelow(level, route.lowestLevel)) continue;
        for (const sink of route.sinks) sink({ category, level, message: [message], properties });
      }
    };

  return { info: at('info'), warn: at('warning'), error: at('error') };
}

function isUnder(category: readonly string[], parent: readonly string[]): boolean {
  return parent.every((part, i) => category[i] === part);
}

function isBelow(level: LogLevel, lowest: LogLevel): boolean {
  return LEVELS.indexOf(level) < LEVELS.indexOf(lowest);
}
