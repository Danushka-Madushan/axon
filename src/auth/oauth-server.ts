import { createHash, randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { Hono } from 'hono';
import { oauthMetadataResponse, type OAuthMetadata } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ApprovalProvider } from '../core/approval.js';
import type { AuditLog } from '../core/audit.js';
import { TerminalApprovalProvider } from '../core/approval.js';
import type { AppConfig } from '../config/schema.js';
import { resolveClientMetadata, type ClientMetadata } from './client-metadata.js';
import { OAuthTokenStore } from './token-store.js';
import { emitRuntimeLog, type RuntimeLogger } from '../core/runtime-log.js';

const ALLOWED_SCOPES = new Set(['workspace:read', 'workspace:write', 'workspace:exec', 'offline_access']);
const AUTH_CODE_LIFETIME_MS = 5 * 60 * 1000;
const MAX_OAUTH_STATE_LENGTH = 4_096;
const MAX_FORM_BYTES = 8 * 1024;
const MAX_REGISTRATION_BYTES = 8 * 1024;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

const registrationRequestSchema = z.object({
  client_name: z.string().trim().min(1).max(160).optional(),
  redirect_uris: z.array(z.string().url()).min(1).max(20),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).default(['authorization_code', 'refresh_token']),
  response_types: z.array(z.literal('code')).default(['code']),
  token_endpoint_auth_method: z.literal('none').default('none'),
  application_type: z.enum(['web', 'native']).default('web'),
});

interface AuthorizationCode {
  readonly codeHash: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly scopes: string[];
  readonly refreshTokenAllowed: boolean;
  readonly resource: string;
  readonly expiresAt: number;
  readonly createdAt: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

interface PendingAuth {
  status: 'pending' | 'approved' | 'denied';
  redirectUrl: string | null;
  readonly expiresAt: number;
}

const PENDING_AUTH_LIFETIME_MS = 2 * 60 * 1000;

function formatClientDisplayName(clientName: string, redirectHost: string): string {
  const combined = `${clientName} ${redirectHost}`.toLowerCase();
  if (combined.includes('googleusercontent') || combined.includes('google') || combined.includes('gemini')) {
    return 'Google';
  }
  if (combined.includes('chatgpt') || combined.includes('openai')) {
    return 'ChatGPT';
  }
  if (combined.includes('claude') || combined.includes('anthropic')) {
    return 'Claude';
  }
  const trimmed = clientName.trim();
  if (trimmed && !trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return trimmed;
  }
  return redirectHost || 'MCP client';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderApprovalPendingPage(clientDisplayName: string, workspaceName: string, pendingId: string): string {
  const safeClient = escapeHtml(clientDisplayName);
  const safeWorkspace = escapeHtml(workspaceName);
  const safeId = escapeHtml(pendingId);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize · MCP-IO</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b0c0e;
      --surface: #121417;
      --surface-subtle: #181b20;
      --border: rgba(255, 255, 255, 0.09);
      --border-strong: rgba(255, 255, 255, 0.14);
      --text: #ededef;
      --text-muted: #8a8f98;
      --text-subtle: #666b74;
      --accent: #e5e7eb;
      --ok: #34d399;
      --bad: #f87171;
      --shadow: 0 24px 60px -16px rgba(0, 0, 0, 0.55);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --surface: #ffffff;
        --surface-subtle: #f3f4f6;
        --border: rgba(15, 23, 42, 0.08);
        --border-strong: rgba(15, 23, 42, 0.14);
        --text: #111318;
        --text-muted: #5c6270;
        --text-subtle: #8b919e;
        --accent: #111318;
        --ok: #059669;
        --bad: #dc2626;
        --shadow: 0 20px 48px -18px rgba(15, 23, 42, 0.12);
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .shell {
      width: 100%;
      max-width: 392px;
    }
    .brand {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      margin-bottom: 20px;
      color: var(--text-muted);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.14em;
      text-transform: uppercase;
    }
    .brand-mark {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-muted);
    }
    .card {
      padding: 32px 28px 24px;
      border: 1px solid var(--border);
      border-radius: 16px;
      background: var(--surface);
      box-shadow: var(--shadow);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.3;
    }
    .lead {
      margin: 0 0 22px;
      color: var(--text-muted);
      font-size: 13.5px;
      line-height: 1.6;
    }
    .lead strong {
      color: var(--text);
      font-weight: 500;
    }
    .meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 13px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface-subtle);
      font-size: 12.5px;
    }
    .meta-label {
      color: var(--text-subtle);
    }
    .meta code {
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .track {
      position: relative;
      height: 1px;
      margin: 22px 0 16px;
      background: var(--border);
      overflow: hidden;
    }
    .track::after {
      content: '';
      position: absolute;
      inset: 0 auto 0 0;
      width: 34%;
      background: var(--accent);
      opacity: 0.7;
      animation: slide 1.6s ease-in-out infinite;
    }
    .track.done::after {
      width: 100%;
      animation: none;
      opacity: 0.85;
    }
    .track.ok::after { background: var(--ok); }
    .track.bad::after { background: var(--bad); }
    @keyframes slide {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(320%); }
    }
    .status-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 12.5px;
      color: var(--text-muted);
    }
    .status-indicator {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-muted);
      animation: pulse 1.6s ease-in-out infinite;
    }
    .dot.ok { background: var(--ok); animation: none; }
    .dot.bad { background: var(--bad); animation: none; }
    @keyframes pulse {
      0%, 100% { opacity: 0.35; }
      50% { opacity: 1; }
    }
    .hint {
      color: var(--text-subtle);
      font-size: 11.5px;
    }
    @media (prefers-reduced-motion: reduce) {
      .track::after, .dot { animation: none; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="brand"><span class="brand-mark" aria-hidden="true"></span><span>MCP-IO</span></div>
    <main class="card">
      <h1 id="title">Authorize in VS Code</h1>
      <p id="lead" class="lead"><strong>${safeClient}</strong> is requesting access. Review and confirm in the MCP-IO sidebar.</p>
      <div class="meta">
        <span class="meta-label">Workspace</span>
        <code>${safeWorkspace}</code>
      </div>
      <div id="track" class="track" aria-hidden="true"></div>
      <div class="status-row">
        <span class="status-indicator" role="status" aria-live="polite">
          <span id="dot" class="dot" aria-hidden="true"></span>
          <span id="status">Waiting for approval</span>
        </span>
        <span class="hint">Safe to close if canceled</span>
      </div>
    </main>
  </div>
  <script>
    (() => {
      const id = ${JSON.stringify(safeId)};
      const titleEl = document.getElementById('title');
      const leadEl = document.getElementById('lead');
      const statusEl = document.getElementById('status');
      const dotEl = document.getElementById('dot');
      const trackEl = document.getElementById('track');
      let done = false;

      function finish(state, title, lead, status) {
        done = true;
        titleEl.textContent = title;
        leadEl.textContent = lead;
        statusEl.textContent = status;
        dotEl.className = 'dot ' + state;
        trackEl.className = 'track done ' + state;
      }

      async function poll() {
        if (done) return;
        try {
          const res = await fetch('/authorize/status?id=' + encodeURIComponent(id), { cache: 'no-store' });
          if (res.status === 404) {
            finish('bad', 'Request expired', 'This authorization session is no longer active. Start again from your client.', 'Expired');
            return;
          }
          const data = await res.json();
          if (data.status === 'approved' && data.redirectUrl) {
            finish('ok', 'Access granted', 'Returning you to your client now.', 'Redirecting');
            window.location.replace(data.redirectUrl);
            return;
          }
          if (data.status === 'denied' && data.redirectUrl) {
            finish('bad', 'Access denied', 'The request was declined in VS Code.', 'Redirecting');
            window.location.replace(data.redirectUrl);
            return;
          }
        } catch {
          // Retry on transient tunnel blip.
        }
        setTimeout(poll, 1000);
      }
      poll();
    })();
  </script>
</body>
</html>`;
}

export interface OAuthServerOptions {
  readonly config: AppConfig;
  readonly tokenStore: OAuthTokenStore;
  readonly approvalProvider?: ApprovalProvider;
  readonly issuer?: URL;
  readonly resourceUrl?: URL;
  readonly clientMetadataResolver?: (clientId: string) => Promise<ClientMetadata>;
  readonly auditLog?: AuditLog;
  readonly runtimeLogger?: RuntimeLogger;
}

async function auditAuth(
  audit: AuditLog | undefined,
  action: string,
  outcome: 'success' | 'denied' | 'error',
  clientId?: string,
): Promise<void> {
  const clientHost = clientId ? (() => {
    try { return new URL(clientId).hostname; } catch { return 'invalid-client-id'; }
  })() : undefined;
  if (!audit) return;
  await audit.record({
    category: 'auth',
    action,
    outcome,
    ...(clientHost ? { clientHost } : {}),
  }).catch(() => undefined);
}

function opaque(): string {
  return randomBytes(32).toString('base64url');
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function errorResponse(error: string, description: string, status = 400): Response {
  return Response.json({ error, error_description: description }, {
    status,
    headers: { 'cache-control': 'no-store', pragma: 'no-cache' },
  });
}

function one(query: URLSearchParams, name: string): string | null {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] ?? null : null;
}

function parseScopes(scope: string): string[] {
  const scopes = [...new Set(scope.split(/\s+/).filter(Boolean))];
  if (!scopes.includes('workspace:read')) throw new Error('workspace:read is required.');
  const unknown = scopes.filter((item) => !ALLOWED_SCOPES.has(item));
  if (unknown.length > 0) throw new Error(`Unknown scope requested: ${unknown.join(', ')}.`);
  return scopes.sort();
}

function normalizeResource(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new Error('resource must be an HTTPS resource URL without credentials, query or fragment.');
  }
  return url.toString().replace(/\/$/, '');
}

async function parseForm(request: Request): Promise<URLSearchParams> {
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    throw new Error('Token and revocation endpoints require application/x-www-form-urlencoded.');
  }
  const declaredLength = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FORM_BYTES) throw new Error('Request body exceeds the 8 KiB limit.');
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_FORM_BYTES) throw new Error('Request body exceeds the 8 KiB limit.');
  return new URLSearchParams(text);
}

function makeMetadata(issuer: URL): OAuthMetadata & { registration_endpoint: string } {
  return {
    issuer: issuer.toString().replace(/\/$/, ''),
    authorization_endpoint: new URL('/authorize', issuer).toString(),
    token_endpoint: new URL('/token', issuer).toString(),
    revocation_endpoint: new URL('/revoke', issuer).toString(),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['workspace:read', 'workspace:write', 'workspace:exec', 'offline_access'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    registration_endpoint: new URL('/register', issuer).toString(),
  };
}

function validateDynamicRedirectUri(value: string, applicationType: 'web' | 'native'): void {
  const uri = new URL(value);
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(uri.hostname.toLowerCase());
  if (uri.protocol !== 'https:' && !(applicationType === 'native' && uri.protocol === 'http:' && loopback)) {
    throw new Error('Web client redirect URIs must use HTTPS; native clients may use HTTP only on loopback.');
  }
  if (uri.username || uri.password || uri.hash) {
    throw new Error('Client redirect URIs cannot include credentials or fragments.');
  }
}

export function createOAuthRouter(options: OAuthServerOptions): Hono {
  const app = new Hono();
  const issuer = options.issuer ?? new URL(options.config.publicUrl ?? 'https://localhost');
  const resourceUrl = options.resourceUrl ?? new URL('/mcp', issuer);
  const issuerString = issuer.toString().replace(/\/$/, '');
  const resourceString = normalizeResource(resourceUrl.toString());
  const oauthMetadata = makeMetadata(issuer);
  const approval = options.approvalProvider ?? new TerminalApprovalProvider();
  const codes = new Map<string, AuthorizationCode>();
  const rateBuckets = new Map<string, RateBucket>();
  const pendingAuths = new Map<string, PendingAuth>();

  function rateLimit(key: string, maximum: number, windowMs: number): boolean {
    const now = Date.now();
    const current = rateBuckets.get(key);
    if (!current || current.resetAt <= now) {
      if (!current && rateBuckets.size >= 10_000) return false;
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    current.count += 1;
    return current.count <= maximum;
  }

  function prune(): void {
    const now = Date.now();
    for (const [code, item] of codes) if (item.expiresAt <= now) codes.delete(code);
    for (const [key, item] of rateBuckets) if (item.resetAt <= now) rateBuckets.delete(key);
    for (const [id, item] of pendingAuths) if (item.expiresAt <= now) pendingAuths.delete(id);
  }

  async function resolveOAuthClient(clientId: string): Promise<ClientMetadata> {
    const registered = await options.tokenStore.findRegisteredClient(clientId);
    if (registered) {
      return {
        client_id: registered.clientId,
        client_name: registered.clientName,
        redirect_uris: [...registered.redirectUris],
        grant_types: [...registered.grantTypes],
        response_types: [...registered.responseTypes],
        token_endpoint_auth_method: registered.tokenEndpointAuthMethod,
      };
    }
    return (options.clientMetadataResolver ?? resolveClientMetadata)(clientId);
  }

  app.post('/register', async (context) => {
    prune();
    if (!rateLimit('register:global', 30, 5 * 60 * 1000)) {
      return errorResponse('temporarily_unavailable', 'Too many client registrations. Try again later.', 429);
    }
    const contentType = context.req.header('content-type') ?? '';
    if (contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return errorResponse('invalid_client_metadata', 'Client registration requires an application/json request body.');
    }
    const declaredLength = Number(context.req.header('content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REGISTRATION_BYTES) {
      return errorResponse('invalid_client_metadata', 'The registration request exceeds the 8 KiB limit.');
    }
    let body: unknown;
    try {
      const raw = await context.req.text();
      if (Buffer.byteLength(raw) > MAX_REGISTRATION_BYTES) {
        return errorResponse('invalid_client_metadata', 'The registration request exceeds the 8 KiB limit.');
      }
      body = JSON.parse(raw) as unknown;
    } catch {
      return errorResponse('invalid_client_metadata', 'The registration request must contain valid JSON.');
    }

    const parsed = registrationRequestSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse('invalid_client_metadata', 'Only public clients using authorization_code, response_type=code and token_endpoint_auth_method=none are supported.');
    }
    if (!parsed.data.grant_types.includes('authorization_code') || parsed.data.response_types.length !== 1) {
      return errorResponse('invalid_client_metadata', 'The client must register authorization_code and response_type=code.');
    }
    try {
      for (const redirectUri of parsed.data.redirect_uris) {
        validateDynamicRedirectUri(redirectUri, parsed.data.application_type);
      }
    } catch (error) {
      return errorResponse('invalid_redirect_uri', error instanceof Error ? error.message : 'Invalid redirect URI.');
    }

    try {
      const registered = await options.tokenStore.registerClient({
        clientName: parsed.data.client_name ?? 'MCP client',
        redirectUris: parsed.data.redirect_uris,
        grantTypes: parsed.data.grant_types,
        responseTypes: ['code'],
        tokenEndpointAuthMethod: 'none',
        applicationType: parsed.data.application_type,
      });
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'auth',
        message: `OAuth client registered: ${registered.clientName}`,
      });
      await auditAuth(options.auditLog, 'oauth_client_register', 'success');
      return context.json({
        client_id: registered.clientId,
        client_id_issued_at: registered.createdAt,
        client_name: registered.clientName,
        redirect_uris: registered.redirectUris,
        grant_types: registered.grantTypes,
        response_types: registered.responseTypes,
        token_endpoint_auth_method: registered.tokenEndpointAuthMethod,
        application_type: registered.applicationType,
      }, 201, { 'cache-control': 'no-store', pragma: 'no-cache' });
    } catch {
      return errorResponse('temporarily_unavailable', 'Client registration is temporarily unavailable.', 503);
    }
  });

  app.all('/register', () => errorResponse('invalid_request', 'Only POST is supported.', 405));

  app.get('/authorize', async (context) => {
    prune();
    const query = new URL(context.req.url).searchParams;
    const clientId = one(query, 'client_id');
    const redirectUri = one(query, 'redirect_uri');
    const responseType = one(query, 'response_type');
    const state = one(query, 'state');
    const challenge = one(query, 'code_challenge');
    const challengeMethod = one(query, 'code_challenge_method');
    const resourceValue = one(query, 'resource');
    const scopeValue = one(query, 'scope');

    if (!clientId || !redirectUri || !state || !challenge || !challengeMethod || !resourceValue || !scopeValue || responseType !== 'code') {
      return errorResponse('invalid_request', 'Authorization requests require client_id, redirect_uri, response_type=code, state, resource, scope and S256 PKCE.');
    }
    const responseMode = one(query, 'response_mode');
    if (responseMode !== null && responseMode !== 'query') return errorResponse('unsupported_response_mode', 'Only the query response mode is supported.');
    if (state.length > MAX_OAUTH_STATE_LENGTH || !/^[A-Za-z0-9\-._~]+$/.test(state)) {
      return errorResponse('invalid_request', 'state is invalid or too long.');
    }
    if (challengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return errorResponse('invalid_request', 'code_challenge_method must be S256 with a valid base64url challenge.');
    if (!rateLimit('authorize:global', 60, 5 * 60 * 1000) ||
      !rateLimit(`authorize:${hash(clientId)}`, 12, 5 * 60 * 1000)) {
      return errorResponse('temporarily_unavailable', 'Too many authorization attempts. Try again later.', 429);
    }

    let metadata;
    let scopes: string[];
    let normalizedResource: string;
    try {
      metadata = await resolveOAuthClient(clientId);
      if (!metadata.redirect_uris.includes(redirectUri)) return errorResponse('invalid_request', 'redirect_uri must exactly match a URI registered in the client metadata document.');
      scopes = parseScopes(scopeValue);
      if (options.config.readOnly && scopes.includes('workspace:write')) {
        return errorResponse('invalid_scope', 'This MCP-IO server is configured in read-only mode.');
      }
      if (!options.config.enableExec && scopes.includes('workspace:exec')) {
        return errorResponse('invalid_scope', 'This MCP-IO server has command execution disabled.');
      }
      normalizedResource = normalizeResource(resourceValue);
      if (normalizedResource !== resourceString) return errorResponse('invalid_target', 'The requested resource does not match this MCP server.');
    } catch (error) {
      return errorResponse('invalid_client', error instanceof Error ? error.message : 'Client metadata could not be validated.');
    }

    const redirectHost = new URL(redirectUri).hostname;
    const clientDisplayName = formatClientDisplayName(metadata.client_name, redirectHost);
    const workspaceName = basename(options.config.root) || options.config.root;
    const scopeSummary = scopes.join(', ');
    const approvalRequest = {
      action: 'oauth_authorize',
      summary: `${clientDisplayName} wants to connect to ${workspaceName}.`,
      paths: [redirectHost],
      undoable: true,
      warning: `Scopes: ${scopeSummary}`,
    };

    const finalizeAuthorization = async (accepted: boolean): Promise<string> => {
      if (!accepted) {
        emitRuntimeLog(options.runtimeLogger, {
          level: 'warn',
          source: 'auth',
          message: `OAuth authorization denied for ${clientDisplayName}`,
        });
        await auditAuth(options.auditLog, 'oauth_authorize', 'denied', clientId);
        const deniedUrl = new URL(redirectUri);
        deniedUrl.searchParams.set('error', 'access_denied');
        deniedUrl.searchParams.set('state', state);
        deniedUrl.searchParams.set('iss', issuerString);
        return deniedUrl.toString();
      }
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'auth',
        message: `OAuth authorization approved for ${clientDisplayName}`,
      });
      await auditAuth(options.auditLog, 'oauth_authorize', 'success', clientId);

      const rawCode = opaque();
      const record: AuthorizationCode = {
        codeHash: hash(rawCode),
        clientId,
        redirectUri,
        codeChallenge: challenge,
        scopes,
        resource: normalizedResource,
        refreshTokenAllowed: metadata.grant_types?.includes('refresh_token') === true && scopes.includes('offline_access'),
        expiresAt: Date.now() + AUTH_CODE_LIFETIME_MS,
        createdAt: Date.now(),
      };
      if (codes.size >= 2_000) prune();
      if (codes.size >= 2_000) throw new Error('The authorization server is busy. Try again later.');
      codes.set(hash(rawCode), record);
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'auth',
        message: `OAuth authorization code issued for ${clientDisplayName}`,
      });
      const approvedUrl = new URL(redirectUri);
      approvedUrl.searchParams.set('code', rawCode);
      approvedUrl.searchParams.set('state', state);
      approvedUrl.searchParams.set('iss', issuerString);
      return approvedUrl.toString();
    };

    const wantsHtml = (context.req.header('accept') ?? '').includes('text/html');
    if (wantsHtml) {
      if (pendingAuths.size >= 200) prune();
      if (pendingAuths.size >= 200) {
        return errorResponse('temporarily_unavailable', 'The authorization server is busy. Try again later.', 503);
      }
      const pendingId = opaque();
      const pending: PendingAuth = {
        status: 'pending',
        redirectUrl: null,
        expiresAt: Date.now() + PENDING_AUTH_LIFETIME_MS,
      };
      pendingAuths.set(pendingId, pending);
      void approval.confirm(approvalRequest)
        .then(async (accepted) => {
          const redirectUrl = await finalizeAuthorization(accepted);
          pending.status = accepted ? 'approved' : 'denied';
          pending.redirectUrl = redirectUrl;
        })
        .catch(() => {
          pending.status = 'denied';
          const deniedUrl = new URL(redirectUri);
          deniedUrl.searchParams.set('error', 'server_error');
          deniedUrl.searchParams.set('state', state);
          deniedUrl.searchParams.set('iss', issuerString);
          pending.redirectUrl = deniedUrl.toString();
        });
      return context.html(renderApprovalPendingPage(clientDisplayName, workspaceName, pendingId), 200, {
        'cache-control': 'no-store',
        pragma: 'no-cache',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
    }

    const accepted = await approval.confirm(approvalRequest);
    let targetUrl: string;
    try {
      targetUrl = await finalizeAuthorization(accepted);
    } catch (error) {
      return errorResponse('temporarily_unavailable', error instanceof Error ? error.message : 'The authorization server is busy.', 503);
    }
    return new Response(null, { status: 302, headers: { location: targetUrl, 'cache-control': 'no-store' } });
  });

  app.get('/authorize/status', (context) => {
    prune();
    const id = one(new URL(context.req.url).searchParams, 'id');
    if (!id) return errorResponse('invalid_request', 'Missing authorization id.');
    const pending = pendingAuths.get(id);
    if (!pending) return context.json({ status: 'expired' }, 404, { 'cache-control': 'no-store' });
    if (pending.status !== 'pending') {
      const payload = { status: pending.status, redirectUrl: pending.redirectUrl };
      pendingAuths.delete(id);
      return context.json(payload, 200, { 'cache-control': 'no-store' });
    }
    return context.json({ status: 'pending' }, 200, { 'cache-control': 'no-store' });
  });

  app.post('/token', async (context) => {
    prune();
    let form: URLSearchParams;
    try {
      form = await parseForm(context.req.raw);
    } catch (error) {
      return errorResponse('invalid_request', error instanceof Error ? error.message : 'Invalid form body.');
    }

    const grantType = one(form, 'grant_type');
    const clientId = one(form, 'client_id');
    const resourceValue = one(form, 'resource');
    if (!clientId || !resourceValue) return errorResponse('invalid_request', 'client_id and resource are required.');
    if (!rateLimit('token:global', 120, 60_000) ||
      !rateLimit(`token:${hash(clientId)}`, 20, 60_000)) {
      return errorResponse('temporarily_unavailable', 'Too many token requests. Try again later.', 429);
    }

    let resource: string;
    try {
      resource = normalizeResource(resourceValue);
    } catch (error) {
      return errorResponse('invalid_target', error instanceof Error ? error.message : 'Invalid resource.');
    }
    if (resource !== resourceString) return errorResponse('invalid_target', 'The token resource does not match this MCP server.');

    if (grantType === 'authorization_code') {
      const code = one(form, 'code');
      const redirectUri = one(form, 'redirect_uri');
      const verifier = one(form, 'code_verifier');
      if (!code || !redirectUri || !verifier || !CODE_VERIFIER_PATTERN.test(verifier)) {
        return errorResponse('invalid_request', 'code, redirect_uri and a valid PKCE code_verifier are required.');
      }
      const codeHash = hash(code);
      const record = codes.get(codeHash);
      codes.delete(codeHash);
      if (!record || record.expiresAt <= Date.now() || record.clientId !== clientId || record.redirectUri !== redirectUri || record.resource !== resource) {
        return errorResponse('invalid_grant', 'The authorization code is expired, already used or does not match this client, redirect or resource.');
      }
      if (pkceChallenge(verifier) !== record.codeChallenge) return errorResponse('invalid_grant', 'The PKCE code_verifier does not match the authorization request.');

      try {
        const tokens = await options.tokenStore.issue(clientId, resource, record.scopes, record.refreshTokenAllowed);
        emitRuntimeLog(options.runtimeLogger, {
          level: 'info',
          source: 'auth',
          message: 'OAuth access token issued',
        });
        await auditAuth(options.auditLog, 'oauth_token_issue', 'success', clientId);
        return context.json(tokens, 200, {
          'cache-control': 'no-store',
          pragma: 'no-cache',
        });
      } catch (error) {
        return errorResponse('server_error', error instanceof Error ? error.message : 'Could not issue a token.', 500);
      }
    }

    if (grantType === 'refresh_token') {
      const refreshToken = one(form, 'refresh_token');
      if (!refreshToken) return errorResponse('invalid_request', 'refresh_token is required.');
      const tokens = await options.tokenStore.rotateRefreshToken(refreshToken, clientId, resource);
      if (!tokens) return errorResponse('invalid_grant', 'The refresh token is expired, already rotated or does not match this client/resource.');
      emitRuntimeLog(options.runtimeLogger, {
        level: 'info',
        source: 'auth',
        message: 'OAuth access token refreshed',
      });
      await auditAuth(options.auditLog, 'oauth_token_refresh', 'success', clientId);
      return context.json(tokens, 200, { 'cache-control': 'no-store', pragma: 'no-cache' });
    }

    return errorResponse('unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');
  });

  app.post('/revoke', async (context) => {
    if (!rateLimit('revoke:global', 120, 60_000)) return errorResponse('temporarily_unavailable', 'Too many revocation requests. Try again later.', 429);
    let form: URLSearchParams;
    try {
      form = await parseForm(context.req.raw);
    } catch (error) {
      return errorResponse('invalid_request', error instanceof Error ? error.message : 'Invalid form body.');
    }
    const token = one(form, 'token');
    if (!token) return errorResponse('invalid_request', 'token is required.');
    await options.tokenStore.revoke(token);
    emitRuntimeLog(options.runtimeLogger, {
      level: 'info',
      source: 'auth',
      message: 'OAuth token revoked',
    });
    await auditAuth(options.auditLog, 'oauth_token_revoke', 'success');
    return new Response(null, { status: 200, headers: { 'cache-control': 'no-store', pragma: 'no-cache' } });
  });

  app.all('/revoke', () => errorResponse('invalid_request', 'Only POST is supported.', 405));
  app.all('/token', () => errorResponse('invalid_request', 'Only POST is supported.', 405));

  app.use('*', async (context, next) => {
    const response = oauthMetadataResponse(context.req.raw, {
      oauthMetadata,
      resourceServerUrl: resourceUrl,
      scopesSupported: ['workspace:read', 'workspace:write', 'workspace:exec', 'offline_access'],
      resourceName: 'MCP-IO workspace',
    });
    if (response) return response;
    return next();
  });

  return app;
}