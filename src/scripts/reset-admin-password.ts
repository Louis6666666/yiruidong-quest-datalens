/**
 * reset-admin-password.ts — emergency password reset for an existing admin.
 *
 * Use case: the only admin forgot their password and is locked out of the
 * web UI. With shell access to the box you can run this script, supply
 * email + new password, and walk back into the dashboard. Keeps the same
 * user id so audit trail / FK references stay intact.
 *
 * Usage (interactive):
 *     npx ts-node -r tsconfig-paths/register src/scripts/reset-admin-password.ts
 *
 * Usage (env-var, scripted):
 *     RESET_EMAIL=foo@bar.com RESET_PASSWORD=newpw \
 *       npx ts-node -r tsconfig-paths/register src/scripts/reset-admin-password.ts
 *
 * The script also REVOKES every existing session for that user so the
 * forgotten cookie on the lost laptop becomes useless immediately.
 */

import * as readline from 'readline';
import { runMigrations } from '@config/migrate';
import { UserModel } from '@models/userModel';
import { UserSessionModel } from '@models/userSessionModel';
import { hashPassword, AuthError } from '@services/authUserService';
import { AuthEventsModel } from '@models/authEventsModel';

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}

function askSecret(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
    if (!stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question('', ans => { rl.close(); resolve(ans.trim()); });
      return;
    }
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\n' || ch === '\r' || ch === '') {
          stdin.removeListener('data', onData);
          if (!wasRaw) stdin.setRawMode(false);
          stdin.pause(); process.stdout.write('\n'); resolve(buf); return;
        }
        if (ch === '') {
          stdin.removeListener('data', onData);
          if (!wasRaw) stdin.setRawMode(false);
          stdin.pause(); process.stdout.write('\n'); reject(new Error('interrupted')); return;
        }
        if (ch === '' || ch === '\b') {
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

  const email = process.env.RESET_EMAIL || await ask('Email: ');
  const newPassword = process.env.RESET_PASSWORD || await askSecret('New password (8+ chars): ');

  const user = UserModel.findByEmail(email);
  if (!user) {
    console.error(`✗ no such user: ${email}`);
    return 2;
  }

  try {
    const hash = hashPassword(newPassword);
    UserModel.updatePasswordHash(user.id, hash);
    // If the user was deactivated, reactivate so they can log in.
    if (!user.is_active) {
      UserModel.setActive(user.id, true);
      console.log(`  (account was deactivated — reactivated)`);
    }
    // Revoke every old session to invalidate any leaked cookie.
    UserSessionModel.deleteAllForUser(user.id);
    AuthEventsModel.insert({
      event_type: 'password_change', actor_id: null, target_user_id: user.id,
      detail: 'CLI reset-admin-password',
    });
    console.log(`✓ password reset for ${user.email} (id=${user.id}, role=${user.role}). All previous sessions revoked.`);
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
