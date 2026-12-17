const ignoredDirectoryNames = new Set([
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  '.nx',
  '.cache',
  '.vite',
  '.venv',
  '__pycache__',
  'node_modules',
  'bower_components',
  'jspm_packages',
  'vendor',
  'dist',
  'build',
  'coverage',
  'out',
  'target',
]);

const protectedDirectoryNames = new Set([
  '.git',
  '.mcp-io',
  '.localbridge',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.docker',
  '.kube',
  '.terraform',
  '.secrets',
  'secrets',
  'secret',
  'credentials',
  'credential',
]);

const protectedFileNames = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'service-account.json',
  'token.json',
  'access_token',
  'refresh_token',
]);

export function shouldIgnoreDirectory(name: string): boolean {
  return ignoredDirectoryNames.has(name.toLowerCase());
}

export function isSensitiveRelativePath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);

  return parts.some((part) => {
    const name = part.toLowerCase();
    if (protectedDirectoryNames.has(name) || protectedFileNames.has(name)) {
      return true;
    }

    if (name.startsWith('.env') && !(parts.length === 1 && name === '.env.example')) {
      return true;
    }

    return /\.(?:pem|key|p12|pfx|jks|keystore|tfstate)$/i.test(name);
  });
}

export function isProtectedWritePath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((part) => ['.git', '.mcp-io', '.localbridge'].includes(part.toLowerCase()));
}