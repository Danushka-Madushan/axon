import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from '@modelcontextprotocol/server';

const accessLifetimeSeconds = 60 * 60;
const refreshLifetimeSeconds = 30 * 24 * 60 * 60;
const maxStoredTokens = 2_000;
const maxRegisteredClients = 2_000;

const tokenRecordSchema = z.object({
  accessHash: z.string().length(64),
  refreshHash: z.string().length(64).optional(),
  clientId: z.string().min(1).max(512),
  resource: z.string().url(),
  scopes: z.array(z.string()),
  expiresAt: z.number().int().positive(),
  refreshExpiresAt: z.number().int().positive().optional(),
  createdAt: z.number().int().positive(),
});

const tokenDocumentSchema = z.object({
  version: z.literal(2),
  tokens: z.array(tokenRecordSchema).max(maxStoredTokens),
  clients: z.array(z.object({
    clientId: z.string().min(1).max(512),
    clientName: z.string().min(1).max(160),
    redirectUris: z.array(z.string().url()).min(1).max(20),
    grantTypes: z.array(z.enum(['authorization_code', 'refresh_token'])),
    responseTypes: z.array(z.literal('code')),
    tokenEndpointAuthMethod: z.literal('none'),
    applicationType: z.enum(['web', 'native']),
    createdAt: z.number().int().positive(),
  })).max(maxRegisteredClients),
});

const legacyTokenDocumentSchema = z.object({
  version: z.literal(1),
  tokens: z.array(tokenRecordSchema.extend({
    refreshHash: z.string().length(64),
    refreshExpiresAt: z.number().int().positive(),
  })).max(maxStoredTokens),
});

type TokenRecord = z.infer<typeof tokenRecordSchema>;
type TokenDocument = z.infer<typeof tokenDocumentSchema>;

export interface RegisteredOAuthClient {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly grantTypes: readonly ('authorization_code' | 'refresh_token')[];
  readonly responseTypes: readonly ['code'];
  readonly tokenEndpointAuthMethod: 'none';
  readonly applicationType: 'web' | 'native';
  readonly createdAt: number;
}

export interface IssuedTokens {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly scope: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function createOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

export class OAuthTokenStore implements OAuthTokenVerifier {
  private readonly directory: string;
  private readonly filePath: string;
  private document: TokenDocument | undefined;
  private queue: Promise<void> = Promise.resolve();

  public constructor(stateDirectory = join(homedir(), '.localbridge', 'oauth')) {
    this.directory = stateDirectory;
    this.filePath = join(stateDirectory, 'tokens.json');
  }

  public async registerClient(input: Omit<RegisteredOAuthClient, 'clientId' | 'createdAt'>): Promise<RegisteredOAuthClient> {
    return this.serialized(async () => {
      const document = await this.load();
      if (document.clients.length >= maxRegisteredClients) {
        throw new Error('LocalBridge has reached its registered-client capacity.');
      }
      const client: RegisteredOAuthClient = {
        ...input,
        clientId: `lb_${createOpaqueToken()}`,
        createdAt: Math.floor(Date.now() / 1000),
      };
      document.clients.push({
        ...client,
        redirectUris: [...client.redirectUris],
        grantTypes: [...client.grantTypes],
        responseTypes: [...client.responseTypes],
      });
      await this.save(document);
      return client;
    });
  }

  public async findRegisteredClient(clientId: string): Promise<RegisteredOAuthClient | null> {
    const document = await this.load();
    const client = document.clients.find((item) => item.clientId === clientId);
    return client ? {
      ...client,
      redirectUris: [...client.redirectUris],
      grantTypes: [...client.grantTypes],
      responseTypes: ['code'],
    } : null;
  }

  public async issue(
    clientId: string,
    resource: string,
    scopes: readonly string[],
    allowRefreshToken = true,
  ): Promise<IssuedTokens> {
    return this.serialized(async () => {
      const document = await this.load();
      const now = Math.floor(Date.now() / 1000);
      const accessToken = createOpaqueToken();
      const refreshToken = allowRefreshToken ? createOpaqueToken() : undefined;
      const record: TokenRecord = {
        accessHash: hashToken(accessToken),
        clientId,
        resource,
        scopes: [...new Set(scopes)].sort(),
        expiresAt: now + accessLifetimeSeconds,
        createdAt: now,
        ...(refreshToken ? {
          refreshHash: hashToken(refreshToken),
          refreshExpiresAt: now + refreshLifetimeSeconds,
        } : {}),
      };

      document.tokens = document.tokens.filter((item) => (item.refreshExpiresAt ?? item.expiresAt) > now);
      if (document.tokens.length >= maxStoredTokens) {
        throw new Error('LocalBridge has reached its active token capacity. Revoke unused tokens and retry.');
      }
      document.tokens.push(record);
      await this.save(document);
      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: accessLifetimeSeconds,
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
        scope: record.scopes.join(' '),
      };
    });
  }

  public async rotateRefreshToken(refreshToken: string, clientId: string, resource: string): Promise<IssuedTokens | null> {
    return this.serialized(async () => {
      const document = await this.load();
      const now = Math.floor(Date.now() / 1000);
      const refreshHash = hashToken(refreshToken);
      const index = document.tokens.findIndex((item) =>
        item.refreshHash === refreshHash && item.refreshExpiresAt !== undefined &&
        item.clientId === clientId &&
        item.resource === resource &&
        item.refreshExpiresAt > now,
      );
      if (index < 0) return null;

      const previous = document.tokens[index];
      if (!previous) return null;
      const accessToken = createOpaqueToken();
      const nextRefreshToken = createOpaqueToken();
      const nextRecord: TokenRecord = {
        accessHash: hashToken(accessToken),
        refreshHash: hashToken(nextRefreshToken),
        clientId: previous.clientId,
        resource: previous.resource,
        scopes: previous.scopes,
        expiresAt: now + accessLifetimeSeconds,
        refreshExpiresAt: previous.refreshExpiresAt,
        createdAt: now,
      };
      document.tokens[index] = nextRecord;
      await this.save(document);
      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: accessLifetimeSeconds,
        refresh_token: nextRefreshToken,
        scope: nextRecord.scopes.join(' '),
      };
    });
  }

  public async revoke(token: string): Promise<void> {
    await this.serialized(async () => {
      const document = await this.load();
      const hash = hashToken(token);
      document.tokens = document.tokens.filter((item) => item.accessHash !== hash && item.refreshHash !== hash);
      await this.save(document);
    });
  }

  public async verifyAccessToken(token: string): Promise<AuthInfo> {
    const document = await this.load();
    const now = Math.floor(Date.now() / 1000);
    const hash = hashToken(token);
    const record = document.tokens.find((item) => item.accessHash === hash && item.expiresAt > now);
    if (!record) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'The bearer token is invalid, expired or revoked.');
    }
    return {
      token,
      clientId: record.clientId,
      scopes: [...record.scopes],
      expiresAt: record.expiresAt,
      resource: new URL(record.resource),
    };
  }

  private async serialized<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async load(): Promise<TokenDocument> {
    if (this.document) return this.document;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      const result = tokenDocumentSchema.safeParse(parsed);
      if (result.success) {
        this.document = result.data;
      } else {
        const legacy = legacyTokenDocumentSchema.safeParse(parsed);
        if (!legacy.success) throw new Error('Invalid token database schema.');
        this.document = { version: 2, tokens: legacy.data.tokens, clients: [] };
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        this.document = { version: 2, tokens: [], clients: [] };
      } else {
        throw new Error('The OAuth token database is corrupt or inaccessible. It was not reset.', { cause: error });
      }
    }
    return this.document;
  }

  private async save(document: TokenDocument): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(this.directory, 0o700);
    const temporaryPath = join(this.directory, `.tokens-${createOpaqueToken()}.tmp`);
    await writeFile(temporaryPath, JSON.stringify(document), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') await chmod(temporaryPath, 0o600);
    try {
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      const { rm } = await import('node:fs/promises');
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
    this.document = document;
  }
}