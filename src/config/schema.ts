import { z } from 'zod';

const publicOrigin = z.string().url().superRefine((value, context) => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    context.addIssue({ code: 'custom', message: 'Allowed origins must be HTTP(S) origins without credentials, path, query or fragment.' });
  }
});

const envBoolean = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const commandList = z.string().default('node,npm,pnpm,yarn,bun,python,python3,git,pytest').transform((value) =>
  [...new Set(value.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))],
);

const deniedCommandList = z.string().default('cmd,cmd.exe,powershell,powershell.exe,pwsh,pwsh.exe,bash,bash.exe,sh,sh.exe,zsh,zsh.exe').transform((value) =>
  [...new Set(value.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))],
);

export const environmentSchema = z.object({
  WORKSPACE_ROOT: z.string().trim().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  PUBLIC_URL: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  }, 'PUBLIC_URL must be an HTTPS origin without credentials, path, query or fragment.').optional(),
  READ_ONLY: envBoolean,
  ENABLE_EXEC: envBoolean,
  ALLOW_MUTATIONS_WITH_READ_SCOPE: envBoolean,
  ALLOWED_ORIGINS: z.string().default(''),
  ALLOWED_COMMANDS: commandList,
  DENIED_COMMANDS: deniedCommandList,
  COMMAND_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
});

export const cliConfigSchema = z.object({
  root: z.string().trim().min(1),
  port: z.number().int().min(1).max(65_535),
  publicUrl: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  }, 'PUBLIC_URL must be an HTTPS origin without credentials, path, query or fragment.').optional(),
  readOnly: z.boolean(),
  enableExec: z.boolean(),
  allowMutationsWithReadScope: z.boolean(),
  allowedOrigins: z.array(publicOrigin),
  allowedCommands: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]*$/)),
  deniedCommands: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]*$/)),
  commandTimeoutMs: z.number().int().min(1_000).max(120_000),
});

export type AppConfig = z.infer<typeof cliConfigSchema>;