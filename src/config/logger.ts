import fs from 'fs';
import path from 'path';
import winston from 'winston';
import { env } from './env';

const LOG_DIR = process.env.LOG_DIR ?? path.resolve(process.cwd(), 'data/logs');
try {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
} catch {
  // logger startup must not throw — fall back to console-only if mkdir fails
}

const dateTag = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
const LOG_FILE = path.join(LOG_DIR, `server-${dateTag}.log`);

const fileFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} [${level}] ${message}${metaStr}`;
  }),
);

const consoleFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.colorize(),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} [${level}] ${message}${metaStr}`;
  }),
);

const transports: winston.transport[] = [
  new winston.transports.Console({ format: consoleFormat }),
];

// File transport gives us a persisted log alongside the colorized console
// output — useful for grepping through long backfill runs after the fact.
// Filename includes the local date at startup (`server-YYYY-MM-DD.log`).
// Within a single backend run, winston rotates within that filename when
// 10MB is reached (.log → .log.1 → .log.2 ... up to 5 files), so a
// long-running process stays bounded at ~50MB regardless of how chatty
// it gets. Past days' files (different dateTag) are not auto-deleted —
// rely on the SQLite-style daily backup retention plus manual cleanup
// for those (or pair with logrotate / a tmpfiles.d entry in prod).
try {
  transports.push(
    new winston.transports.File({
      filename: LOG_FILE,
      format: fileFormat,
      maxsize: 10 * 1024 * 1024, // 10 MB rotation threshold
      maxFiles: 5,
      tailable: true,
    }),
  );
} catch {
  // If file transport setup fails (read-only fs etc.), keep going with console
}

export const logger = winston.createLogger({
  level: env.NODE_ENV === 'production' ? 'info' : 'debug',
  transports,
});
