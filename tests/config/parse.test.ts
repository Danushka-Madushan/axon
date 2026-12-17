import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/config/parse.js';

describe('configuration parsing', () => {
  it('uses safe defaults when no flags or environment values are provided', () => {
    const result = parseConfig({ argv: [], env: {}, cwd: 'C:\\workspace' });

    assert.equal(result.help, false);
    assert.equal(result.config.root, 'C:\\workspace');
    assert.equal(result.config.port, 3000);
    assert.equal(result.config.readOnly, false);
    assert.equal(result.config.enableExec, false);
    assert.equal(result.config.allowMutationsWithReadScope, false);
    assert.deepEqual(result.config.allowedOrigins, []);
  });

  it('applies CLI options over environment defaults', () => {
    const result = parseConfig({
      argv: ['--root', '.\\sample', '--port', '3200', '--read-only'],
      env: {
        PORT: '3100',
        ENABLE_EXEC: 'false',
        ALLOW_MUTATIONS_WITH_READ_SCOPE: 'true',
        PUBLIC_URL: 'https://public.example',
      },
      cwd: 'C:\\workspace',
    });

    assert.equal(result.config.root, '.\\sample');
    assert.equal(result.config.port, 3200);
    assert.equal(result.config.readOnly, true);
    assert.equal(result.config.allowMutationsWithReadScope, true);
    assert.equal(result.config.publicUrl, 'https://public.example');
  });

  it('rejects invalid ports, boolean values and non-HTTPS public URLs', () => {
    assert.throws(() => parseConfig({ argv: [], env: { PORT: '70000' } }));
    assert.throws(() => parseConfig({ argv: [], env: { READ_ONLY: 'yes' } }));
    assert.throws(() => parseConfig({ argv: [], env: { PUBLIC_URL: 'http://public.example' } }));
    assert.throws(() => parseConfig({ argv: [], env: { PUBLIC_URL: 'https://public.example/prefix' } }));
    assert.throws(() => parseConfig({ argv: [], env: { ALLOWED_ORIGINS: 'https://chat.example/unexpected-path' } }));
  });

  it('validates each configured allowed origin', () => {
    const result = parseConfig({
      argv: [],
      env: { ALLOWED_ORIGINS: 'https://chat.example, https://assistant.example' },
      cwd: 'C:\\workspace',
    });

    assert.deepEqual(result.config.allowedOrigins, ['https://chat.example', 'https://assistant.example']);
    assert.throws(() => parseConfig({ argv: [], env: { ALLOWED_ORIGINS: 'not-a-url' } }));
  });
});