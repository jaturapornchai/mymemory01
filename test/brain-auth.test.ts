import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brainAuth } from '../src/brain-auth.ts';

test('owner sign-in is off unless both the client ID and the owner hash are set, and neither is in the code', () => {
  const saved = [process.env.MEMHUB_GOOGLE_CLIENT_ID, process.env.MEMHUB_OWNER_EMAIL_SHA256];
  const enabled = (client: string, owner: string) => {
    process.env.MEMHUB_GOOGLE_CLIENT_ID = client;
    process.env.MEMHUB_OWNER_EMAIL_SHA256 = owner;
    return brainAuth().enabled;
  };
  try {
    const client = '1-example.apps.googleusercontent.com', owner = 'a'.repeat(64);
    assert.equal(enabled(client, owner), true);
    assert.equal(enabled(client, ''), false);
    assert.equal(enabled(client, 'owner@example.com'), false, 'an address instead of its hash');
    assert.equal(enabled('', owner), false);
  } finally {
    for (const [i, k] of ['MEMHUB_GOOGLE_CLIENT_ID', 'MEMHUB_OWNER_EMAIL_SHA256'].entries()) {
      if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i];
    }
  }
  assert.doesNotMatch(readFileSync(new URL('../src/brain-auth.ts', import.meta.url), 'utf8'), /['"][0-9a-f]{64}['"]/);
});
