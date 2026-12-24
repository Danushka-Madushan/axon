import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { createMcpHandler, getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from '@modelcontextprotocol/server';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ServerType } from '@hono/node-server';
import type { AppConfig } from '../config/schema.js';
import type { Workspace } from '../core/workspace.js';
import { ApprovalService, LocalApprovalBroker, type ApprovalProvider } from '../core/approval.js';
import { AuditLog } from '../core/audit.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OAuthTokenStore } from '../auth/token-store.js';
import { createOAuthRouter } from '../auth/oauth-server.js';
import { createWorkspaceMcpServer } from './create-server.js';
import type { EditorToolRegistrar } from './create-server.js';
import { ProcessManager } from '../tools/processes.js';
import { ProjectContextStore } from '../core/project-context.js';
import { emitRuntimeLog, type RuntimeLogger } from '../core/runtime-log.js';

export interface CreateHttpAppOptions {
  readonly config: AppConfig;
  readonly workspace: Workspace;
  readonly tokenStore?: OAuthTokenStore;
  readonly approvalProvider?: ApprovalProvider;
  readonly editorToolRegistrar?: EditorToolRegistrar;
  readonly stateDirectory?: string;
  readonly runtimeLogger?: RuntimeLogger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getMcpRequestInfo(body: unknown, methodHeader: string | undefined): {
  readonly method?: string;
  readonly clientName?: string;
} {
  if (!isRecord(body)) return methodHeader ? { method: methodHeader } : {};
  const method = typeof body['method'] === 'string' ? body['method'] : methodHeader;
  const params = isRecord(body['params']) ? body['params'] : undefined;
  const metadata = params && isRecord(params['_meta']) ? params['_meta'] : undefined;
  const clientInfo = params && isRecord(params['clientInfo'])
    ? params['clientInfo']
    : metadata && isRecord(metadata['io.modelcontextprotocol/clientInfo'])
      ? metadata['io.modelcontextprotocol/clientInfo']
      : undefined;
  const clientName = clientInfo && typeof clientInfo['name'] === 'string'
    ? clientInfo['name'].slice(0, 100)
    : undefined;
  return {
    ...(method ? { method } : {}),
    ...(clientName ? { clientName } : {}),
  };
}

export interface HttpAppResult {
  readonly app: Hono;
  readonly tokenStore: OAuthTokenStore;
  readonly auditLog: AuditLog;
  readonly resourceUrl: URL;
  readonly issuer: URL;
  readonly approvalBroker?: LocalApprovalBroker;
  close(): Promise<void>;
}

function hostnameOfOrigin(value: string): string {
  return new URL(value).hostname;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}

function isLoopbackApprovalRequest(request: Request, requireSameOrigin: boolean): boolean {
  const host = request.headers.get('host')?.toLowerCase() ?? '';
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) return false;
  if (request.headers.has('x-forwarded-host') || request.headers.has('x-forwarded-proto') || request.headers.has('forwarded') || request.headers.has('cf-connecting-ip')) {
    return false;
  }
  const origin = request.headers.get('origin');
  if (requireSameOrigin && origin !== `http://${host}`) return false;
  if (origin !== null && origin !== `http://${host}`) return false;
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

function renderApprovalPage(broker: LocalApprovalBroker): Response {
  const pending = broker.listPending();
  const csrf = escapeHtml(broker.getCsrfToken());
  const cards = pending.map((item) => {
    const paths = item.request.paths.map((path) => `<li>${escapeHtml(path)}</li>`).join('');
    const warning = item.request.warning ? `<p class="warning">${escapeHtml(item.request.warning)}</p>` : '';
    return `<article><h2>${escapeHtml(item.request.action)}</h2><p>${escapeHtml(item.request.summary)}</p>${warning}<p>Paths:</p><ul>${paths || '<li>(none)</li>'}</ul><p>${item.request.undoable ? 'An undo snapshot is available.' : 'No undo snapshot is available.'}</p><form method="post" action="/__local/approvals/${encodeURIComponent(item.id)}"><input type="hidden" name="csrf" value="${csrf}"><button class="approve" name="decision" value="approve">Approve this request</button><button class="deny" name="decision" value="deny">Deny</button></form></article>`;
  }).join('');
  const content = cards || '<p class="empty">There are no pending approvals.</p>';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>Axon approvals</title><style>body{font:16px system-ui,sans-serif;max-width:760px;margin:3rem auto;padding:0 1rem;background:#f6f7f9;color:#20242a}h1{font-size:1.6rem}article{background:#fff;border:1px solid #d8dde4;border-radius:12px;padding:1.25rem;margin:1rem 0}p{line-height:1.5}.warning{color:#8a2d1b;font-weight:600}button{border:0;border-radius:8px;padding:.7rem 1rem;margin-right:.5rem;font-weight:600;cursor:pointer}.approve{background:#155eef;color:white}.deny{background:#e8ebef;color:#252a31}.empty{padding:1rem;background:#fff;border:1px solid #d8dde4;border-radius:12px}</style></head><body><h1>Axon owner approval</h1><p>Review each request carefully. Only approve access or changes you recognize. This page is available from this computer only.</p>${content}</body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    },
  });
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
  const stateRoot = options.stateDirectory ?? join(homedir(), '.axon');
  const tokenStore = options.tokenStore ?? new OAuthTokenStore(
    join(stateRoot, 'oauth'),
  );
  const auditLog = new AuditLog(stateRoot);
  const approvalProvider = options.approvalProvider ?? new LocalApprovalBroker(
    `http://127.0.0.1:${options.config.port}/__local/approvals`,
  );
  const approvalBroker = approvalProvider instanceof LocalApprovalBroker ? approvalProvider : undefined;
  const projectContextStore = new ProjectContextStore(
    join(stateRoot, 'project-context'),
    options.workspace.root,
    new ApprovalService({
      readOnly: options.config.readOnly,
      ...(approvalProvider ? { provider: approvalProvider } : {}),
    }),
  );
  const processManager = new ProcessManager({
    workspace: options.workspace,
    approval: new ApprovalService({
      readOnly: options.config.readOnly,
      ...(approvalProvider ? { provider: approvalProvider } : {}),
    }),
    enabled: !options.config.readOnly && options.config.enableExec,
    allowlist: options.config.allowedCommands,
    denylist: options.config.deniedCommands,
    maximumTimeoutMs: options.config.commandTimeoutMs,
    serverPort: options.config.port,
  });

  const oauth = createOAuthRouter({
    config: options.config,
    tokenStore,
    approvalProvider,
    issuer,
    resourceUrl,
    auditLog,
    ...(options.runtimeLogger ? { runtimeLogger: options.runtimeLogger } : {}),
  });

  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const authenticate = requireBearerAuth({
    verifier: tokenStore,
    expectedResource: resourceUrl,
    requiredScopes: ['workspace:read'],
    resourceMetadataUrl: metadataUrl,
  });

  const handler = createMcpHandler(({ authInfo }) => {
    const hasWriteScope = authInfo?.scopes.includes('workspace:write') ?? false;
    // Some MCP clients (including Gemini) only request workspace:read. In
    // compatibility mode, expose mutation tools to those clients while still
    // requiring a fresh local owner approval for every mutation operation.
    const allowMutations = !options.config.readOnly && (
      hasWriteScope || options.config.allowMutationsWithReadScope
    );
    return createWorkspaceMcpServer(options.workspace, {
      readOnly: options.config.readOnly || !allowMutations,
      allowMutations,
      // Command availability follows the owner's server setting, not optional
      // OAuth scopes that some MCP clients do not request. Execution itself
      // remains allowlisted and requires fresh local owner approval.
      allowExec: !options.config.readOnly && options.config.enableExec,
      commandAllowlist: options.config.allowedCommands,
      commandDenylist: options.config.deniedCommands,
      commandTimeoutMs: options.config.commandTimeoutMs,
      processManager,
      projectContextStore,
      ...(options.editorToolRegistrar ? { editorToolRegistrar: options.editorToolRegistrar } : {}),
      approvalProvider,
      ...(options.runtimeLogger ? { runtimeLogger: options.runtimeLogger } : {}),
      ...(options.stateDirectory ? { stateDirectory: `${options.stateDirectory}/journal` } : {}),
      auditLog,
    });
  }, {
    legacy: 'stateless',
    onerror: (error) => {
      // Logs stay on the local process stream and never enter MCP responses.
      process.stderr.write(`[axon MCP] ${error.message}\n`);
      emitRuntimeLog(options.runtimeLogger, {
        level: 'error',
        source: 'mcp',
        message: `MCP transport error: ${error.message}`,
      });
    },
  });

  const configuredOrigins = options.config.allowedOrigins.map(hostnameOfOrigin);
  const exactAllowedOrigins = new Set(options.config.allowedOrigins.map((origin) => new URL(origin).origin));
  const app = createMcpHonoApp({
    host: '127.0.0.1',
    allowedHosts: [...new Set(['localhost', '127.0.0.1', '[::1]', publicHostname])],
    allowedOrigins: [...new Set([...configuredOrigins, 'localhost', '127.0.0.1', '[::1]'])],
    maxRequestBodySize: 4 * 1024 * 1024,
  });

  if (approvalBroker) {
    app.get('/__local/approvals', (context) => {
      if (!isLoopbackApprovalRequest(context.req.raw, false)) return new Response('Not found.', { status: 404 });
      return renderApprovalPage(approvalBroker);
    });
    app.post('/__local/approvals/:id', async (context) => {
      if (!isLoopbackApprovalRequest(context.req.raw, true)) return new Response('Not found.', { status: 404 });
      const contentType = context.req.header('content-type') ?? '';
      if (contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
        return new Response('Invalid form submission.', { status: 400 });
      }
      const body = await context.req.text();
      if (Buffer.byteLength(body) > 2_048) return new Response('Invalid form submission.', { status: 400 });
      const form = new URLSearchParams(body);
      const decision = form.get('decision');
      if ((decision !== 'approve' && decision !== 'deny') || !form.get('csrf')) {
        return new Response('Invalid form submission.', { status: 400 });
      }
      const resolved = approvalBroker.resolvePending(context.req.param('id'), decision === 'approve', form.get('csrf') ?? '');
      if (!resolved) return new Response('This approval has expired or the request token is invalid.', { status: 409 });
      return new Response(null, { status: 303, headers: { location: '/__local/approvals', 'cache-control': 'no-store' } });
    });
  }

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
    if (forwardedError) {
      emitRuntimeLog(options.runtimeLogger, {
        level: 'warn',
        source: 'http',
        message: 'Rejected MCP request because forwarded host/protocol headers were invalid',
      });
      return forwardedError;
    }
    const authInfo = await authenticate(context.req.raw);
    if (authInfo instanceof Response) {
      emitRuntimeLog(options.runtimeLogger, {
        level: 'warn',
        source: 'auth',
        message: 'MCP authentication failed',
      });
      await auditLog.record({ category: 'auth', action: 'mcp_bearer_auth', outcome: 'denied' }).catch(() => undefined);
      return authInfo;
    }
    const parsedBody = (context as unknown as { get(key: 'parsedBody'): unknown }).get('parsedBody');
    const requestInfo = getMcpRequestInfo(parsedBody, context.req.header('mcp-method'));
    emitRuntimeLog(options.runtimeLogger, {
      level: 'info',
      source: 'auth',
      message: 'MCP authentication succeeded',
    });
    if (requestInfo.clientName && (requestInfo.method === 'initialize' || requestInfo.method === 'server/discover')) {
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'mcp',
        message: `MCP client connected: ${requestInfo.clientName}`,
      });
    }
    if (requestInfo.method) {
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'mcp',
        message: `MCP request: ${requestInfo.method}`,
      });
    }
    try {
      return await handler.fetch(context.req.raw, {
        authInfo,
        ...(parsedBody === undefined ? {} : { parsedBody }),
      });
    } catch (error) {
      emitRuntimeLog(options.runtimeLogger, {
        level: 'error',
        source: 'mcp',
        message: `MCP request failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      });
      throw error;
    }
  });

  return {
    app,
    tokenStore,
    auditLog,
    issuer,
    resourceUrl,
    ...(approvalBroker ? { approvalBroker } : {}),
    close: async () => {
      approvalBroker?.close();
      projectContextStore.close();
      await processManager.close();
      await handler.close();
    },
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
