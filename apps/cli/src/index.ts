import { parseArgs } from 'node:util';
import { ConfigError, findRepoRoot, loadEnvFiles } from '@aivoy/config';
import { dev } from './commands/dev';
import { doctor } from './commands/doctor';
import { init } from './commands/init';
import { migrate } from './commands/migrate';
import { secrets } from './commands/secrets';
import { users } from './commands/users';
import { createOutput } from './ui';

const HELP = `aivoy: set up, run and check an aivoy installation

Usage: aivoy <command> [options]

Commands:
  init        Create .env from .env.example with a new master key
                --force      overwrite an existing .env
  dev         Start Postgres, apply migrations, run the console and widget in watch mode
                --no-docker  use DATABASE_URL as is, without docker compose
  migrate     Apply pending database migrations
                --status     list pending migrations without applying them
  doctor      Check Node, configuration, database, pgvector, migrations and services
  secrets rewrap
              Rewrap the data keys of all stored secrets with the current
              AIVOY_MASTER_KEY, convert legacy v1 credentials and encrypt
              readable webhook secrets. Keep old keys in
              AIVOY_MASTER_KEYS_PREVIOUS until this has run.
                --dry-run    report what would change without writing
  secrets unseal-webhooks
              Make webhook secrets readable again, before going back to a
              release that cannot read encrypted ones. Stop the runtime first.
                --dry-run    report what would change without writing
  users reset-password <email>
              Give someone who forgot it a new password, shown once, and sign
              them out everywhere. For AIVOY_AUTH_PROVIDER=aivoy.

Options:
  -h, --help  Show this help

Configuration comes from the environment and the repo-root .env (see .env.example).
`;

export async function main(argv: string[]): Promise<number> {
  const out = createOutput();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      force: { type: 'boolean' },
      status: { type: 'boolean' },
      'no-docker': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    out.line(HELP);
    return command || values.help ? 0 : 64;
  }

  const root = findRepoRoot() ?? process.cwd();
  loadEnvFiles(root);

  try {
    switch (command) {
      case 'init':
        return init({ root, force: values.force, out });
      case 'dev':
        return await dev({ root, out, docker: !values['no-docker'] });
      case 'migrate':
        return await migrate({ out, statusOnly: values.status });
      case 'doctor':
        return await doctor({ root, out });
      case 'secrets':
        return await secrets({ out, sub: positionals[1], dryRun: values['dry-run'] });
      case 'users':
        return await users({ out, sub: positionals[1], email: positionals[2] });
      default:
        out.status('fail', `unknown command "${command}"`, 'run `aivoy --help`');
        return 64;
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      out.status('fail', 'configuration invalid');
      for (const issue of e.issues) out.line(`    ${issue}`);
      out.line('\n  Fix .env (see .env.example), then run `pnpm aivoy doctor`.');
      return 2;
    }
    throw e;
  }
}

const isEntry = process.argv[1] && /(index\.ts|aivoy\.mjs|aivoy)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : e);
      process.exit(1);
    },
  );
}
