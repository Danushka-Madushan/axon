import { parseArgs } from 'node:util';
import { environmentSchema, cliConfigSchema, type AppConfig } from './schema.js';

export interface ParseConfigOptions {
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface ParsedCli {
  readonly help: boolean;
  readonly config: AppConfig;
}

const helpText = `LocalBridge\n\nUsage: localbridge [options]\n\nOptions:\n  --root <path>          Workspace directory (default: current directory)\n  --port <port>          Loopback HTTP port (default: 3000)\n  --public-url <url>     Stable public HTTPS URL for OAuth binding\n  --read-only            Disable workspace mutations\n  --enable-exec          Explicitly enable command execution (unsafe)\n  --allow-commands <csv> Comma-separated executable allowlist\n  --deny-commands <csv>  Comma-separated executable denylist\n  --command-timeout <ms> Maximum command runtime (1000-120000)\n  --help                 Show this help\n`;

export function getHelpText(): string {
  return helpText;
}

export function parseConfig(options: ParseConfigOptions = {}): ParsedCli {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      root: { type: 'string' },
      port: { type: 'string' },
      'public-url': { type: 'string' },
      'read-only': { type: 'boolean' },
      'enable-exec': { type: 'boolean' },
      'allow-commands': { type: 'string' },
      'deny-commands': { type: 'string' },
      'command-timeout': { type: 'string' },
      help: { type: 'boolean' },
    },
  });

  const environment = environmentSchema.parse({
    WORKSPACE_ROOT: env['WORKSPACE_ROOT'],
    PORT: env['PORT'],
    PUBLIC_URL: env['PUBLIC_URL'],
    READ_ONLY: env['READ_ONLY'] ?? 'false',
    ENABLE_EXEC: env['ENABLE_EXEC'] ?? 'false',
    ALLOW_MUTATIONS_WITH_READ_SCOPE: env['ALLOW_MUTATIONS_WITH_READ_SCOPE'] ?? 'false',
    ALLOWED_ORIGINS: env['ALLOWED_ORIGINS'] ?? '',
    ALLOWED_COMMANDS: env['ALLOWED_COMMANDS'],
    DENIED_COMMANDS: env['DENIED_COMMANDS'],
    COMMAND_TIMEOUT_MS: env['COMMAND_TIMEOUT_MS'],
  });

  const allowedOrigins = environment.ALLOWED_ORIGINS
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  const allowedCommands = parsed.values['allow-commands'] === undefined
    ? environment.ALLOWED_COMMANDS
    : parsed.values['allow-commands'].split(',').map((command) => command.trim().toLowerCase()).filter(Boolean);
  const deniedCommands = parsed.values['deny-commands'] === undefined
    ? environment.DENIED_COMMANDS
    : parsed.values['deny-commands'].split(',').map((command) => command.trim().toLowerCase()).filter(Boolean);

  const config = cliConfigSchema.parse({
    root: parsed.values.root ?? environment.WORKSPACE_ROOT ?? cwd,
    port: parsed.values.port === undefined ? environment.PORT : Number(parsed.values.port),
    publicUrl: parsed.values['public-url'] ?? environment.PUBLIC_URL,
    readOnly: parsed.values['read-only'] ?? environment.READ_ONLY,
    enableExec: parsed.values['enable-exec'] ?? environment.ENABLE_EXEC,
    allowMutationsWithReadScope: environment.ALLOW_MUTATIONS_WITH_READ_SCOPE,
    allowedOrigins,
    allowedCommands,
    deniedCommands,
    commandTimeoutMs: parsed.values['command-timeout'] === undefined ? environment.COMMAND_TIMEOUT_MS : Number(parsed.values['command-timeout']),
  });

  return { help: parsed.values.help ?? false, config };
}