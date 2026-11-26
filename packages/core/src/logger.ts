import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

/**
 * Paths whose values must never reach the logs, as a safety net.
 * The primary rule is still: do not log secrets, API keys or payload bodies at all.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.authorization',
  '*.apiKey',
  '*.secret',
  '*.signingSecret',
  '*.password',
  '*.payload',
] as const;

export interface LoggerOptions {
  /** Process name, added to every line, e.g. "api" or "worker". */
  service: string;
  level: string;
}

/**
 * JSON logger used by every process. One line per event, machine-parsable, with ISO timestamps.
 * `destination` is injectable so tests can capture output.
 */
export function createLogger(options: LoggerOptions, destination?: DestinationStream): Logger {
  return pino(
    {
      level: options.level,
      base: { service: options.service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' },
    },
    destination,
  );
}
