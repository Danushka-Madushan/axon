import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ApprovalProvider, ApprovalRequest } from '../../src/core/approval.js';
import { AuditLog } from '../../src/core/audit.js';
import { OAuthTokenStore } from '../../src/auth/token-store.js';
import { createOAuthRouter } from '../../src/auth/oauth-server.js';

const clientId = 'https://client.example/metadata.json';
const redirectUri = 'http://127.0.0.1:8765/callback';
const resource = 'https://bridge.example/mcp';

function createConfig(root: string) {
  return {
    root,
    port: 3000,
    publicUrl: 'https://bridge.example',
    readOnly: false,
    enableExec: false,
    allowMutationsWithReadScope: false,
    allowedOrigins: [],
    allowedCommands: ['node', 'npm'],
    deniedCommands: ['cmd', 'powershell'],
    commandTimeoutMs: 30_000,
  };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

describe('LocalBridge OAuth authorization server', () => {
  it('requires the complete authorization request and denies unknown parameters', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-request-'));
    try {
      const app = createOAuthRouter({ config: createConfig(temporaryRoot), tokenStore: new OAuthTokenStore(temporaryRoot) });
      const response = await app.request('/authorize?client_id=x');
      const body = await response.json() as { error: string };
      assert.equal(response.status, 400);
      assert.equal(body.error, 'invalid_request');
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('serves RFC 8414 authorization server metadata and RFC 9728 resource metadata', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-metadata-'));
    try {
      const app = createOAuthRouter({
        config: createConfig(temporaryRoot),
        tokenStore: new OAuthTokenStore(temporaryRoot),
        issuer: new URL('https://bridge.example'),
        resourceUrl: new URL(resource),
      });
      const asResponse = await app.request('/.well-known/oauth-authorization-server');
      const asMetadata = await asResponse.json() as Record<string, unknown>;
      assert.equal(asResponse.status, 200);
      assert.equal(asMetadata['issuer'], 'https://bridge.example');
      assert.equal(asMetadata['authorization_endpoint'], 'https://bridge.example/authorize');
      assert.equal(asMetadata['registration_endpoint'], 'https://bridge.example/register');
      assert.deepEqual(asMetadata['code_challenge_methods_supported'], ['S256']);
      assert.ok((asMetadata['scopes_supported'] as string[]).includes('offline_access'));

      const resourceResponse = await app.request('/.well-known/oauth-protected-resource/mcp');
      const resourceMetadata = await resourceResponse.json() as Record<string, unknown>;
      assert.equal(resourceResponse.status, 200);
      assert.equal(resourceMetadata['resource'], resource);
      assert.deepEqual(resourceMetadata['authorization_servers'], ['https://bridge.example']);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('completes an approved PKCE authorization-code flow, refreshes and revokes tokens', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-flow-'));
    const approvalRequests: ApprovalRequest[] = [];
    const approvalProvider: ApprovalProvider = {
      confirm: async (request) => {
        approvalRequests.push(request);
        return true;
      },
    };
    try {
      const store = new OAuthTokenStore(join(temporaryRoot, 'tokens'));
      const auditLog = new AuditLog(join(temporaryRoot, 'audit'));
      const app = createOAuthRouter({
        config: createConfig(temporaryRoot),
        tokenStore: store,
        auditLog,
        approvalProvider,
        issuer: new URL('https://bridge.example'),
        resourceUrl: new URL(resource),
        clientMetadataResolver: async (value) => ({
          client_id: value,
          client_name: 'Test AI client',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });

      const { verifier, challenge } = pkce();
      // Some OAuth clients, including Gemini, send long URL-safe state values.
      const state = randomBytes(768).toString('base64url');
      const authorizeUrl = new URL('/authorize', 'http://localhost');
      authorizeUrl.searchParams.set('client_id', clientId);
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('state', state);
      authorizeUrl.searchParams.set('resource', resource);
      authorizeUrl.searchParams.set('scope', 'workspace:read workspace:write offline_access');
      authorizeUrl.searchParams.set('code_challenge', challenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');

      const authorizeResponse = await app.request(authorizeUrl.toString());
      assert.equal(authorizeResponse.status, 302);
      const redirect = new URL(authorizeResponse.headers.get('location') ?? '');
      assert.equal(redirect.origin + redirect.pathname, redirectUri);
      assert.equal(redirect.searchParams.get('state'), state);
      assert.equal(approvalRequests.length, 1);
      const code = redirect.searchParams.get('code');
      assert.ok(code);

      const tokenResponse = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
        }).toString(),
      });
      assert.equal(tokenResponse.status, 200);
      const issued = await tokenResponse.json() as { access_token: string; refresh_token: string; scope: string };
      assert.equal(issued.scope, 'offline_access workspace:read workspace:write');
      assert.equal((await store.verifyAccessToken(issued.access_token)).scopes.includes('workspace:write'), true);

      const replay = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource,
        }).toString(),
      });
      assert.equal(replay.status, 400);

      const refreshResponse = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: clientId, resource,
        }).toString(),
      });
      assert.equal(refreshResponse.status, 200);
      const refreshed = await refreshResponse.json() as { access_token: string; refresh_token: string };
      assert.notEqual(refreshed.refresh_token, issued.refresh_token);

      const revokeResponse = await app.request('/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refreshed.access_token }).toString(),
      });
      assert.equal(revokeResponse.status, 200);
      await assert.rejects(store.verifyAccessToken(refreshed.access_token));

      const auditContent = await readFile(join(temporaryRoot, 'audit', 'audit.jsonl'), 'utf8');
      assert.match(auditContent, /oauth_authorize/);
      assert.match(auditContent, /oauth_token_issue/);
      assert.match(auditContent, /oauth_token_refresh/);
      assert.match(auditContent, /oauth_token_revoke/);
      assert.equal(auditContent.includes(issued.access_token), false);
      assert.equal(auditContent.includes(issued.refresh_token), false);
      assert.equal(auditContent.includes(refreshed.access_token), false);
      assert.equal(auditContent.includes(refreshed.refresh_token), false);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects PKCE verifier mismatch and redirect URI mismatch', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-invalid-'));
    try {
      const store = new OAuthTokenStore(join(temporaryRoot, 'tokens'));
      const app = createOAuthRouter({
        config: createConfig(temporaryRoot),
        tokenStore: store,
        approvalProvider: { confirm: async () => true },
        issuer: new URL('https://bridge.example'),
        resourceUrl: new URL(resource),
        clientMetadataResolver: async (value) => ({ client_id: value, client_name: 'Test', redirect_uris: [redirectUri] }),
      });
      const { challenge } = pkce();
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'state',
        resource,
        scope: 'workspace:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const redirectResponse = await app.request(`/authorize?${query}`);
      const code = new URL(redirectResponse.headers.get('location') ?? '').searchParams.get('code') ?? '';
      const badVerifier = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: 'a'.repeat(43), resource }).toString(),
      });
      assert.equal(badVerifier.status, 400);

      const secondChallenge = pkce();
      const secondQuery = new URLSearchParams(query);
      secondQuery.set('code_challenge', secondChallenge.challenge);
      const secondRedirect = await app.request(`/authorize?${secondQuery}`);
      const secondCode = new URL(secondRedirect.headers.get('location') ?? '').searchParams.get('code') ?? '';
      const mismatchedRedirect = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: secondCode, client_id: clientId, redirect_uri: 'http://127.0.0.1:8765/other', code_verifier: secondChallenge.verifier, resource }).toString(),
      });
      assert.equal(mismatchedRedirect.status, 400);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('supports persisted Dynamic Client Registration as a public-client fallback', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-dcr-'));
    const stateDirectory = join(temporaryRoot, 'state');
    const redirectUri = 'http://127.0.0.1:8765/oauth/callback';
    try {
      const firstStore = new OAuthTokenStore(stateDirectory);
      const registrationApp = createOAuthRouter({
        config: createConfig(temporaryRoot),
        tokenStore: firstStore,
        issuer: new URL('https://bridge.example'),
        resourceUrl: new URL(resource),
      });

      const invalidWebRedirect = await registrationApp.request('/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Native test client',
          redirect_uris: [redirectUri],
          application_type: 'web',
        }),
      });
      assert.equal(invalidWebRedirect.status, 400);

      const registration = await registrationApp.request('/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Native test client',
          redirect_uris: [redirectUri],
          application_type: 'native',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(registration.status, 201);
      const client = await registration.json() as { client_id: string; application_type: string; token_endpoint_auth_method: string };
      assert.match(client.client_id, /^lb_[A-Za-z0-9_-]{43}$/);
      assert.equal(client.application_type, 'native');
      assert.equal(client.token_endpoint_auth_method, 'none');

      // A new token-store instance represents a LocalBridge process restart.
      const reloadedStore = new OAuthTokenStore(stateDirectory);
      const app = createOAuthRouter({
        config: createConfig(temporaryRoot),
        tokenStore: reloadedStore,
        approvalProvider: { confirm: async () => true },
        issuer: new URL('https://bridge.example'),
        resourceUrl: new URL(resource),
      });
      const { verifier, challenge } = pkce();
      const authorizeUrl = new URL('/authorize', 'http://localhost');
      authorizeUrl.search = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'dcr-state',
        resource,
        scope: 'workspace:read offline_access',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();

      const authorization = await app.request(authorizeUrl.toString());
      assert.equal(authorization.status, 302);
      const redirect = new URL(authorization.headers.get('location') ?? '');
      assert.equal(redirect.searchParams.get('state'), 'dcr-state');
      assert.equal(redirect.searchParams.get('iss'), 'https://bridge.example');
      const code = redirect.searchParams.get('code');
      assert.ok(code);

      const tokenResponse = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
        }).toString(),
      });
      assert.equal(tokenResponse.status, 200);
      const issued = await tokenResponse.json() as { access_token: string; refresh_token: string; scope: string };
      assert.equal(issued.scope, 'offline_access workspace:read');
      assert.equal((await reloadedStore.verifyAccessToken(issued.access_token)).clientId, client.client_id);

      const refreshResponse = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refresh_token,
          client_id: client.client_id,
          resource,
        }).toString(),
      });
      assert.equal(refreshResponse.status, 200);

      const codeOnlyRegistration = await app.request('/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Authorization-code-only client',
          redirect_uris: [redirectUri],
          application_type: 'native',
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(codeOnlyRegistration.status, 201);
      const codeOnlyClient = await codeOnlyRegistration.json() as { client_id: string };
      const codeOnlyPkce = pkce();
      const codeOnlyAuthorize = new URL('/authorize', 'http://localhost');
      codeOnlyAuthorize.search = new URLSearchParams({
        client_id: codeOnlyClient.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'code-only-state',
        resource,
        scope: 'workspace:read offline_access',
        code_challenge: codeOnlyPkce.challenge,
        code_challenge_method: 'S256',
      }).toString();
      const codeOnlyAuthorization = await app.request(codeOnlyAuthorize.toString());
      assert.equal(codeOnlyAuthorization.status, 302);
      const codeOnlyCode = new URL(codeOnlyAuthorization.headers.get('location') ?? '').searchParams.get('code');
      assert.ok(codeOnlyCode);
      const codeOnlyTokenResponse = await app.request('/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: codeOnlyCode,
          client_id: codeOnlyClient.client_id,
          redirect_uri: redirectUri,
          code_verifier: codeOnlyPkce.verifier,
          resource,
        }).toString(),
      });
      assert.equal(codeOnlyTokenResponse.status, 200);
      const codeOnlyTokens = await codeOnlyTokenResponse.json() as Record<string, unknown>;
      assert.equal('refresh_token' in codeOnlyTokens, false);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});