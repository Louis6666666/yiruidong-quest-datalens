/**
 * create-admin.ts — bootstrap CLI for the very first admin account.
 *
 * Why a CLI rather than a one-shot HTTP endpoint: registration is admin-only
 * by design, so there's no public sign-up route. The chicken-and-egg is
 * solved out-of-band: the operator (with shell access to the box) runs this
 * script once, then logs in via the web UI to create more users.
 *
 * Usage (interactive, password masked):
 *     npx ts-node -r tsconfig-paths/register src/scripts/create-admin.ts
 *
 * Usage (env-var, scripted):
 *     ADMIN_EMAIL=foo@bar.com ADMIN_PASSWORD=somepw \
 *       npx ts-node -r tsconfig-paths/register src/scripts/create-admin.ts
 *
 * Re-running: if `users` already has at least one admin, the script refuses
 * to bootstrap again (use the web UI). Pass `--force-additional` to allow
 * adding extra admins via CLI.
 */

import * as readline from 'readline';
import { runMigrations } from '@config/migrate';
import { UserModel } from '@models/userModel';
import { createUser, AuthError } from '@services/authUserService';

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}

/** Read a line with TTY echo disabled, so the password doesn't end up in
 * shoulder-surf range or the terminal scrollback. */
function askSecret(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
    if (!stdin.isTTY) {
      // Fallback: not a real TTY (CI / pipe), just read a line normally.
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question('', ans => { rl.close(); resolve(ans.trim()); });
      return;
    }
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\n' || ch === '\r' || ch === '') {
          stdin.removeListener('data', onData);
          if (!wasRaw) stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '') { // ctrl-C
          stdin.removeListener('data', onData);
          if (!wasRaw) stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          reject(new Error('interrupted'));
          return;
        }
        if (ch === '' || ch === '\b') {       // backspace
          if (buf.length) { buf = buf.slice(0, -1); process.stdout.write('\b \b'); }
          continue;
        }
        buf += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<number> {
  runMigrations();

  const args = new Set(process.argv.slice(2));
  const force = args.has('--force-additional');

  const existingAdmins = UserModel.list().filter(u => u.role === 'admin' && u.is_active);
  if (existingAdmins.length > 0 && !force) {
    console.error(`refused: ${existingAdmins.length} active admin(s) already exist. Use the web UI to add more, or pass --force-additional.`);
    return 2;
  }

  const email = process.env.ADMIN_EMAIL || await ask('Email: ');
  const password = process.env.ADMIN_PASSWORD || await askSecret('Password (8+ chars): ');
  const display = process.env.ADMIN_DISPLAY_NAME || await ask('Display name (optional, press Enter to skip): ');

  try {
    const user = createUser({
      email,
      password,
      role: 'admin',
      display_name: display || null,
    });
    console.log(`✓ admin created: id=${user.id} email=${user.email}`);
    return 0;
  } catch (err) {
    if (err instanceof AuthError) {
      console.error(`✗ failed (${err.code}): ${err.message}`);
    } else {
      console.error('✗ failed:', err);
    }
    return 1;
  }
}

main().then(code => process.exit(code)).catch(err => {
  console.error(err);
  process.exit(1);
});
