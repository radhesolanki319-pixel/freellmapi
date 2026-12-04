import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
const ORIGINAL_OAUTH_SEED = process.env.FREEAPI_GOOGLE_OAUTH_SEED;

let tempDir: string | undefined;

function restoreEnv() {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;

  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;

  if (ORIGINAL_OAUTH_SEED === undefined) delete process.env.FREEAPI_GOOGLE_OAUTH_SEED;
  else process.env.FREEAPI_GOOGLE_OAUTH_SEED = ORIGINAL_OAUTH_SEED;
}

const FAKE_CREDENTIAL = {
  v: 1,
  accessToken: 'fake-access-token',
  refreshToken: 'fake-refresh-token',
  expiresAt: 0,
  projectId: 'fake-project',
  email: 'fake@example.com',
};

async function boot(dbPath: string) {
  vi.resetModules();
  const dbModule = await import('../../db/index.js');
  const cryptoModule = await import('../../lib/crypto.js');
  const db = dbModule.initDb(dbPath);
  return { db, cryptoModule };
}

describe('FREEAPI_GOOGLE_OAUTH_SEED restore', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-oauth-seed-'));
    process.env.NODE_ENV = 'test';
    process.env.ENCRYPTION_KEY = 'd'.repeat(64);
    delete process.env.FREEAPI_GOOGLE_OAUTH_SEED;
  });

  afterEach(() => {
    restoreEnv();
    vi.resetModules();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('restores OAuth keys after a database wipe and does not duplicate them on restart', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');

    // Boot 1: build a seed value the way the connect flow would — the
    // stored ciphertext triple of a serialized OAuth credential.
    const first = await boot(dbPath);
    const blob = first.cryptoModule.encrypt(JSON.stringify(FAKE_CREDENTIAL));
    first.db.close();
    process.env.FREEAPI_GOOGLE_OAUTH_SEED = JSON.stringify({
      'gemini-cli': { label: 'fake@example.com', ...blob },
      antigravity: { label: 'fake@example.com', ...blob },
    });

    // Boot 2: the database file is gone (ephemeral-disk restart). The seed
    // must re-create both provider keys, decryptable back to the credential.
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    const second = await boot(dbPath);
    for (const platform of ['gemini-cli', 'antigravity']) {
      const rows = second.db.prepare(
        'SELECT encrypted_key, iv, auth_tag FROM api_keys WHERE platform = ?',
      ).all(platform) as Array<{ encrypted_key: string; iv: string; auth_tag: string }>;
      expect(rows).toHaveLength(1);
      const parsed = JSON.parse(
        second.cryptoModule.decrypt(rows[0].encrypted_key, rows[0].iv, rows[0].auth_tag),
      ) as typeof FAKE_CREDENTIAL;
      expect(parsed.refreshToken).toBe(FAKE_CREDENTIAL.refreshToken);
    }

    // The OAuth model rows survive as source='user' (catalog-sync-proof).
    const modelRow = second.db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN source = 'user' THEN 1 ELSE 0 END) AS user_sourced
         FROM models WHERE platform IN ('gemini-cli', 'antigravity')`,
    ).get() as { total: number; user_sourced: number };
    expect(modelRow.total).toBe(19);
    expect(modelRow.user_sourced).toBe(19);
    second.db.close();

    // Boot 3: plain restart with the database intact — no duplicate rows.
    const third = await boot(dbPath);
    const counts = third.db.prepare(
      `SELECT platform, COUNT(*) AS c FROM api_keys
        WHERE platform IN ('gemini-cli', 'antigravity') GROUP BY platform`,
    ).all() as Array<{ platform: string; c: number }>;
    expect(counts).toHaveLength(2);
    for (const row of counts) expect(row.c).toBe(1);
    third.db.close();
  });

  it('skips a corrupt seed value without failing the boot', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');
    process.env.FREEAPI_GOOGLE_OAUTH_SEED = JSON.stringify({
      antigravity: { encrypted: 'zzzz', iv: '00', authTag: '00' },
    });
    const { db } = await boot(dbPath);
    const rows = db.prepare(
      "SELECT COUNT(*) AS c FROM api_keys WHERE platform = 'antigravity'",
    ).get() as { c: number };
    expect(rows.c).toBe(0);
    db.close();
  });
});
