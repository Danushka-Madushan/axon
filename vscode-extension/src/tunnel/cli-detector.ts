import { access, constants } from 'node:fs/promises';
import { delimiter, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const execFileAsync = promisify(execFile);
export interface CliDetectionOptions { readonly executable: string; readonly customPath?: string; readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform; readonly versionArgs?: readonly string[]; }
export interface CliDetectionResult { readonly installed: boolean; readonly executablePath: string | null; readonly version: string | null; readonly error: string | null; }
export const CLOUDFLARED_INSTALL_GUIDE_URL = 'https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/';
export function detectCloudflaredCli(options: Omit<CliDetectionOptions, 'executable' | 'versionArgs'> = {}): Promise<CliDetectionResult> {
  return detectCli({ ...options, executable: 'cloudflared', versionArgs: ['--version'] });
}

export async function detectCli(options: CliDetectionOptions): Promise<CliDetectionResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathApi = platform === 'win32' ? win32 : posix;
  const pathValue = env['PATH'] ?? '';
  const pathDelimiter = platform === 'win32' ? ';' : delimiter;
  const executableName = platform === 'win32' && !/\.exe$/i.test(options.executable) ? `${options.executable}.exe` : options.executable;
  const home = env['USERPROFILE'] ?? env['HOME'] ?? '';
  const common = platform === 'win32'
    ? [home && pathApi.join(home, 'scoop', 'shims', executableName), env['ProgramFiles'] && pathApi.join(env['ProgramFiles'], options.executable, executableName)]
    : platform === 'darwin'
      ? ['/opt/homebrew/bin', '/usr/local/bin', home && pathApi.join(home, '.local', 'bin')].filter(Boolean).map(directory => pathApi.join(directory, executableName))
      : ['/usr/local/bin', '/usr/bin', '/snap/bin', home && pathApi.join(home, '.local', 'bin')].filter(Boolean).map(directory => pathApi.join(directory, executableName));
  const candidates = options.customPath
    ? [options.customPath]
    : [...new Set([...pathValue.split(pathDelimiter).filter(Boolean).map(directory => pathApi.join(directory, executableName)), ...common])];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (options.customPath && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(candidate)) return { installed: false, executablePath: null, version: null, error: 'The configured executable path must be absolute.' };
    try {
      await access(candidate, constants.X_OK);
      const result = await execFileAsync(candidate, [...(options.versionArgs ?? ['version'])], { timeout: 5_000, windowsHide: true, env, maxBuffer: 32 * 1024 });
      const version = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/)[0]?.trim() ?? null;
      return { installed: true, executablePath: candidate, version, error: null };
    } catch (error) {
      if (options.customPath) return { installed: false, executablePath: candidate, version: null, error: (error instanceof Error ? error.message : 'The executable could not be started.').slice(0, 300) };
    }
  }
  return { installed: false, executablePath: null, version: null, error: null };
}
