import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { waitForPublicOrigin } from '../src/tunnel/public-health.js';

describe('public tunnel health check', () => {
  it('accepts a reachable endpoint even when its root route returns 404', async () => {
    const status = await waitForPublicOrigin('https://mcp.example.com', {
      fetcher: async () => new Response('not found', { status: 404 }),
    });
    assert.equal(status, 404);
  });

  it('retries transient gateway errors until the public endpoint responds', async () => {
    let calls = 0;
    const status = await waitForPublicOrigin('https://mcp.example.com', {
      timeoutMs: 1000,
      retryIntervalMs: 1,
      fetcher: async () => {
        calls += 1;
        return new Response('', { status: calls < 3 ? 502 : 200 });
      },
    });
    assert.equal(status, 200);
    assert.equal(calls, 3);
  });

  it('rejects invalid public origins and times out on unreachable endpoints', async () => {
    await assert.rejects(waitForPublicOrigin('http://mcp.example.com'), /HTTPS/);
    await assert.rejects(waitForPublicOrigin('https://mcp.example.com', {
      timeoutMs: 10,
      retryIntervalMs: 1,
      fetcher: async () => { throw new Error('network unavailable'); },
    }), /timed out/);
  });
});
