import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { createMcpHandler, getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from '@modelcontextprotocol/server';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ServerType } from '@hono/node-server';
import type { AppConfig } from '../config/schema.js';
import type { Workspace } from '../core/workspace.js';
import type { ApprovalProvider } from '../core/approval.js';
import { AuditLog } from '../core/audit.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OAuthTokenStore } from '../auth/token-store.js';
import { createOAuthRouter } from '../auth/oauth-server.js';
import { createWorkspaceMcpServer } from './create-server.js';

export interface CreateHttpAppOptions {
  readonly config: AppConfig;
  readonly workspace: Workspace;
  readonly tokenStore?: OAuthTokenStore;
  readonly approvalProvider?: ApprovalProvider;
  readonly stateDirectory?: string;
}

export interface HttpAppResult {
  readonly app: Hono;
  readonly tokenStore: OAuthTokenStore;
  readonly auditLog: AuditLog;
  readonly resourceUrl: URL;
  readonly issuer: URL;
  close(): Promise<void>;
}

function hostnameOfOrigin(value: string): string {
  return new URL(value).hostname;
}

function resolvePublicUrls(publicUrl: string | undefined): { issuer: URL; resourceUrl: URL } {
  if (!publicUrl) {
    throw new Error('PUBLIC_URL is required before the HTTP server can start. Set it to the stable HTTPS URL provided by your tunnel.');
  }
  const base = new URL(publicUrl);
  if (
    base.protocol !== 'https:' ||
    base.username.length > 0 ||
    base.password.length > 0 ||
    base.search.length > 0 ||
    base.hash.length > 0
  ) {
    throw new Error('PUBLIC_URL must be a clean HTTPS URL without credentials, query or fragment.');
  }
  const issuer = new URL(base.origin);
  const resourceUrl = new URL('/mcp', issuer);
  return { issuer, resourceUrl };
}

function validateForwardedHeaders(request: Request, publicHostname: string): Response | undefined {
  const forwardedHost = request.headers.get('x-forwarded-host');
  if (forwardedHost !== null) {
    if (forwardedHost.includes(',') || forwardedHost.trim().toLowerCase() !== publicHostname.toLowerCase()) {
      return new Response('Invalid forwarded host.', { status: 400 });
    }
  }

  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (forwardedProto !== null) {
    if (forwardedProto.includes(',') || forwardedProto.trim().toLowerCase() !== 'https') {
      return new Response('Invalid forwarded protocol.', { status: 400 });
    }
  }

  const forwarded = request.headers.get('forwarded');
  if (forwarded !== null) {
    // Forwarded can carry multiple comma-separated proxy hops. Do not try to
    // infer which hop is trusted: this deployment accepts only one explicit
    // public host value and refuses ambiguous chains.
    if (forwarded.includes(',')) {
      return new Response('Invalid Forwarded header.', { status: 400 });
    }
    const forwardedValues: Record<string, string> = Object.fromEntries(forwarded.split(';').map((part) => {
      const [key, ...valueParts] = part.trim().split('=');
      return [(key ?? '').toLowerCase(), valueParts.join('=').replace(/^"|"$/g, '')];
    }).filter(([key]) => (key ?? '').length > 0));
    if (forwardedValues['host'] && forwardedValues['host'].toLowerCase() !== publicHostname.toLowerCase()) {
      return new Response('Invalid Forwarded host.', { status: 400 });
    }
    if (forwardedValues['proto'] && forwardedValues['proto'].toLowerCase() !== 'https') {
      return new Response('Invalid Forwarded protocol.', { status: 400 });
    }
  }
  return undefined;
}

export function createHttpApp(options: CreateHttpAppOptions): HttpAppResult {
  const { issuer, resourceUrl } = resolvePublicUrls(options.config.publicUrl);
  const publicHostname = issuer.hostname;
  const stateRoot = options.stateDirectory ?? join(homedir(), '.localbridge');
  const tokenStore = options.tokenStore ?? new OAuthTokenStore(
    join(stateRoot, 'oauth'),
  );
  const auditLog = new AuditLog(stateRoot);

  const oauth = createOAuthRouter({
    config: options.config,
    tokenStore,
    ...(options.approvalProvider ? { approvalProvider: options.approvalProvider } : {}),
    issuer,
    resourceUrl,
    auditLog,
  });

  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const authenticate = requireBearerAuth({
    verifier: tokenStore,
    expectedResource: resourceUrl,
    requiredScopes: ['workspace:read'],
    resourceMetadataUrl: metadataUrl,
  });

  const handler = createMcpHandler(({ authInfo }) => createWorkspaceMcpServer(options.workspace, {
    readOnly: options.config.readOnly || !(authInfo?.scopes.includes('workspace:write') ?? false),
    allowMutations: !options.config.readOnly && (authInfo?.scopes.includes('workspace:write') ?? false),
    allowExec: !options.config.readOnly && options.config.enableExec && (authInfo?.scopes.includes('workspace:exec') ?? false),
    commandAllowlist: options.config.allowedCommands,
    commandDenylist: options.config.deniedCommands,
    commandTimeoutMs: options.config.commandTimeoutMs,
    ...(options.approvalProvider ? { approvalProvider: options.approvalProvider } : {}),
    ...(options.stateDirectory ? { stateDirectory: `${options.stateDirectory}/journal` } : {}),
    auditLog,
  }), {
    legacy: 'stateless',
    onerror: (error) => {
      // Logs stay on the local process stream and never enter MCP responses.
      process.stderr.write(`[LocalBridge MCP] ${error.message}\n`);
    },
  });

  const configuredOrigins = options.config.allowedOrigins.map(hostnameOfOrigin);
  const exactAllowedOrigins = new Set(options.config.allowedOrigins.map((origin) => new URL(origin).origin));
  const app = createMcpHonoApp({
    host: '127.0.0.1',
    allowedHosts: [...new Set(['localhost', '127.0.0.1', '[::1]', publicHostname])],
    allowedOrigins: [...new Set(configuredOrigins)],
    maxRequestBodySize: 4 * 1024 * 1024,
  });

  app.route('/', oauth);

  app.use('/mcp', cors({
    origin: (origin) => exactAllowedOrigins.has(origin) ? origin : '',
    allowMethods: ['POST', 'GET', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type', 'Accept', 'MCP-Protocol-Version', 'Mcp-Method', 'MCP-Session-Id', 'Last-Event-ID'],
    exposeHeaders: ['WWW-Authenticate', 'MCP-Protocol-Version', 'MCP-Session-Id'],
    maxAge: 600,
  }));

  app.all('/mcp', async (context) => {
    const forwardedError = validateForwardedHeaders(context.req.raw, publicHostname);
    if (forwardedError) return forwardedError;
    const authInfo = await authenticate(context.req.raw);
    if (authInfo instanceof Response) {
      await auditLog.record({ category: 'auth', action: 'mcp_bearer_auth', outcome: 'denied' }).catch(() => undefined);
      return authInfo;
    }
    const parsedBody = (context as unknown as { get(key: 'parsedBody'): unknown }).get('parsedBody');
    return handler.fetch(context.req.raw, {
      authInfo,
      ...(parsedBody === undefined ? {} : { parsedBody }),
    });
  });

  return {
    app,
    tokenStore,
    auditLog,
    issuer,
    resourceUrl,
    close: () => handler.close(),
  };
}

export function startHttpServer(app: Hono, port: number): Promise<ServerType> {
  return new Promise((resolvePromise, reject) => {
    const server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port,
    });
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolvePromise(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
  });
}