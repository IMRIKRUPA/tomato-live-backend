import pino, { Logger, LoggerOptions } from 'pino';

const REDACTED_PATHS = [
  'password',
  'passwordHash',
  'token',
  'authorization',
  'req.headers.authorization',
  'req.headers["x-signature"]',
  'secret',
  'jwtSecret',
  'webhookSecret',
  'apiKey',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.secret',
  '*.apiKey',
];

export function createLogger(service: string, level?: string): Logger {
  const options: LoggerOptions = {
    name: service,
    level: level ?? process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  return pino(options);
}
