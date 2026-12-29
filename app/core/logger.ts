import fs from 'node:fs';
import path from 'node:path';
import winston from 'winston';

const SECRET_PATTERNS = [
  /ada_[A-Za-z0-9_-]{20,}/g,
  /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/gi,
  /mongodb(?:\+srv)?:\/\/[^\s"']+/gi,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /\bv1:(?:raw:|[A-Za-z0-9+/=_-]{12,}:)[A-Za-z0-9+/=_-]{12,}:[A-Za-z0-9+/=_-]{12,}:[A-Za-z0-9+/=_-]+/g,
  /("(?:access_?token|refresh_?token|id_?token|xsts_?token|client_?secret|password|msa_?token|uhs)"\s*:\s*")[^"]+(")/gi,
  /(\b(?:access_?token|refresh_?token|client_?secret|password|ADA_VAULT_KEY)\s*[=:]\s*["']?)[^\s"',;]+/gi,
];

/**
 * Scrub likely tokens, webhook URLs, encrypted envelopes, and connection strings from log messages.
 * Intentionally leaves Microsoft device-code `user_code` values untouched so login works interactively.
 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args: unknown[]) => {
      // Preserve key/field prefix & closing quote for capture-group patterns
      if (args.length >= 4 && typeof args[1] === 'string' && typeof args[2] === 'string') {
        return `${args[1]}[REDACTED]${args[2]}`;
      }
      if (args.length >= 3 && typeof args[1] === 'string') {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

const redactFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    info.message = redactSecrets(info.message);
  }
  return info;
});

export interface LoggerOptions {
  level?: 'debug' | 'info' | 'warn' | 'error';
  file?: string;
  prettyConsole?: boolean;
}

export function createLogger(options: LoggerOptions = {}): winston.Logger {
  const level = options.level ?? 'info';
  const transports: winston.transport[] = [
    new winston.transports.Console({
      format:
        options.prettyConsole === false
          ? winston.format.json()
          : winston.format.combine(
              winston.format.colorize(),
              winston.format.timestamp({ format: 'HH:mm:ss' }),
              winston.format.printf(({ timestamp, level: lvl, message, ...meta }) => {
                const extra = Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
                return `${String(timestamp)} [${lvl}] ${String(message)}${extra}`;
              }),
            ),
    }),
  ];

  if (options.file) {
    fs.mkdirSync(path.dirname(options.file), { recursive: true });
    transports.push(
      new winston.transports.File({
        filename: options.file,
        format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
        maxsize: 5 * 1024 * 1024,
        maxFiles: 3,
      }),
    );
  }

  return winston.createLogger({
    level,
    format: winston.format.combine(redactFormat(), winston.format.errors({ stack: true })),
    transports,
  });
}
