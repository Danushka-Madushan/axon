import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OAuthError } from '@modelcontextprotocol/server';
import { OAuthTokenStore } from '../../src/auth/token-store.js';

describe('OAuth token store', () => {
  it('issues resource-bound bearer tokens and persists only token hashes', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-token-'));
    try {
      const store = new OAuthTokenStore(temporaryRoot);
      const resource = 'https://bridge.example/mcp';
      const issued = await store.issue('https://client.example/metadata.json', resource, ['workspace:read']);
      const authInfo = await store.verifyAccessToken(issued.access_token);
      const persisted = await readFile(join(temporaryRoot, 'tokens.json'), 'utf8');
      assert.ok(issued.refresh_token);

      assert.equal(issued.token_type, 'Bearer');
      assert.equal(authInfo.clientId, 'https://client.example/metadata.json');
      assert.deepEqual(authInfo.scopes, ['workspace:read']);
      assert.equal(authInfo.resource?.toString(), resource);
      assert.equal(persisted.includes(issued.access_token), false);
      assert.equal(persisted.includes(issued.refresh_token), false);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rotates refresh tokens exactly once and preserves the granted scopes', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-refresh-'));
    try {
      const store = new OAuthTokenStore(temporaryRoot);
      const initial = await store.issue('https://client.example/meta', 'https://bridge.example/mcp', ['workspace:read', 'workspace:write']);
      assert.ok(initial.refresh_token);
      const rotated = await store.rotateRefreshToken(initial.refresh_token, 'https://client.example/meta', 'https://bridge.example/mcp');

      assert.ok(rotated);
      assert.notEqual(rotated.refresh_token, initial.refresh_token);
      assert.equal(rotated.scope, 'workspace:read workspace:write');
      assert.equal(await store.rotateRefreshToken(initial.refresh_token, 'https://client.example/meta', 'https://bridge.example/mcp'), null);
      await assert.rejects(store.verifyAccessToken(initial.access_token), OAuthError);
      assert.equal((await store.verifyAccessToken(rotated.access_token)).scopes.includes('workspace:write'), true);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('does not accept a token for another client or resource', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-binding-'));
    try {
      const store = new OAuthTokenStore(temporaryRoot);
      const issued = await store.issue('https://client.example/meta', 'https://bridge.example/mcp', ['workspace:read']);
      assert.ok(issued.refresh_token);
      assert.equal(await store.rotateRefreshToken(issued.refresh_token, 'https://other.example/meta', 'https://bridge.example/mcp'), null);
      assert.equal(await store.rotateRefreshToken(issued.refresh_token, 'https://client.example/meta', 'https://other.example/mcp'), null);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('revokes both access and refresh token use', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-revoke-'));
    try {
      const store = new OAuthTokenStore(temporaryRoot);
      const issued = await store.issue('https://client.example/meta', 'https://bridge.example/mcp', ['workspace:read']);
      assert.ok(issued.refresh_token);
      await store.revoke(issued.access_token);

      await assert.rejects(store.verifyAccessToken(issued.access_token), OAuthError);
      assert.equal(await store.rotateRefreshToken(issued.refresh_token, 'https://client.example/meta', 'https://bridge.example/mcp'), null);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('does not issue refresh tokens when the registered client grant does not allow them', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-no-refresh-'));
    try {
      const store = new OAuthTokenStore(temporaryRoot);
      const issued = await store.issue('client-without-refresh', 'https://bridge.example/mcp', ['workspace:read', 'offline_access'], false);
      assert.equal('refresh_token' in issued, false);
      assert.equal(await store.rotateRefreshToken('not-issued', 'client-without-refresh', 'https://bridge.example/mcp'), null);
      assert.equal((await store.verifyAccessToken(issued.access_token)).clientId, 'client-without-refresh');
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('can reload tokens from the persistent store after a new process instance', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-reload-'));
    try {
      const issued = await new OAuthTokenStore(temporaryRoot).issue('https://client.example/meta', 'https://bridge.example/mcp', ['workspace:read']);
      const reloaded = new OAuthTokenStore(temporaryRoot);
      assert.equal((await reloaded.verifyAccessToken(issued.access_token)).clientId, 'https://client.example/meta');
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('migrates the previous token database format without losing issued tokens', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-oauth-migrate-'));
    try {
      const initialStore = new OAuthTokenStore(temporaryRoot);
      const issued = await initialStore.issue('https://client.example/meta', 'https://bridge.example/mcp', ['workspace:read']);
      const previousDocument = JSON.parse(await readFile(join(temporaryRoot, 'tokens.json'), 'utf8')) as Record<string, unknown>;
      previousDocument['version'] = 1;
      delete previousDocument['clients'];
      await writeFile(join(temporaryRoot, 'tokens.json'), JSON.stringify(previousDocument), 'utf8');

      const migratedStore = new OAuthTokenStore(temporaryRoot);
      assert.equal((await migratedStore.verifyAccessToken(issued.access_token)).clientId, 'https://client.example/meta');
      const client = await migratedStore.registerClient({
        clientName: 'Migrated test client',
        redirectUris: ['https://client.example/callback'],
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        tokenEndpointAuthMethod: 'none',
        applicationType: 'web',
      });
      const document = JSON.parse(await readFile(join(temporaryRoot, 'tokens.json'), 'utf8')) as { version: number; clients: Array<{ clientId: string }> };
      assert.equal(document.version, 2);
      assert.equal(document.clients[0]?.clientId, client.clientId);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});