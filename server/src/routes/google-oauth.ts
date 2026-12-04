import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/index.js';
import { encrypt } from '../lib/crypto.js';
import {
  oauthClientConfig,
  buildAuthorizeUrl,
  exchangeAuthCode,
  fetchAccountEmail,
  fetchCodeAssistProjectId,
  serializeOAuthCredential,
  type CodeAssistProviderId,
} from '../providers/google-code-assist.js';

/**
 * Connect flow for the Google account (OAuth) providers — gemini-cli
 * ("Gemini Account") and antigravity. Mounted at /api/keys/google-oauth
 * behind the same dashboard auth as the rest of /api/keys.
 *
 * FreeLLMAPI has no public callback guarantee, so — like 9Router — the user
 * pastes the result back: open the authorize URL, sign in, copy the full
 * loopback redirect URL (or just the code) from the browser's address bar,
 * and POST it to /connect. Tokens are stored encrypted in api_keys; the
 * plaintext tokens are never returned by any endpoint.
 *
 * Durability: on ephemeral-disk hosts the database is rebuilt from the
 * declarative seed on every restart, which wipes runtime-connected accounts.
 * The connect response therefore also returns the stored ciphertext triple
 * as `seedEntry`, and GET /:provider/seed re-exports it, so an operator can
 * pin it in the FREEAPI_GOOGLE_OAUTH_SEED env var — boot re-inserts it
 * whenever the provider has no key row (see db/seed-google-oauth.ts). The
 * triple is AES-256-GCM ciphertext under the server's ENCRYPTION_KEY and is
 * useless without it.
 */
export const googleOAuthRouter = Router();

const PROVIDERS = new Set<CodeAssistProviderId>(['gemini-cli', 'antigravity']);

function providerParam(req: Request, res: Response): CodeAssistProviderId | null {
  const provider = req.params.provider as CodeAssistProviderId;
  if (!PROVIDERS.has(provider)) {
    res.status(404).json({ error: { message: `Unknown OAuth provider: ${req.params.provider}` } });
    return null;
  }
  return provider;
}

googleOAuthRouter.get('/:provider/authorize-url', (req: Request, res: Response) => {
  const provider = providerParam(req, res);
  if (!provider) return;
  const client = oauthClientConfig(provider);
  if (!client) {
    res.status(503).json({
      error: {
        message: `OAuth client for ${provider} is not configured on this server (client id/secret env vars are unset)`,
      },
    });
    return;
  }
  res.json({ url: buildAuthorizeUrl(provider, client), redirectUri: client.redirectUri });
});

googleOAuthRouter.post('/:provider/connect', async (req: Request, res: Response) => {
  const provider = providerParam(req, res);
  if (!provider) return;
  const client = oauthClientConfig(provider);
  if (!client) {
    res.status(503).json({
      error: {
        message: `OAuth client for ${provider} is not configured on this server (client id/secret env vars are unset)`,
      },
    });
    return;
  }
  const codeOrUrl = typeof req.body?.codeOrUrl === 'string' ? req.body.codeOrUrl : '';
  if (!codeOrUrl.trim()) {
    res.status(400).json({ error: { message: 'codeOrUrl is required (the full redirect URL or just the code)' } });
    return;
  }
  const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 200) : '';

  try {
    const cred = await exchangeAuthCode(provider, client, codeOrUrl);
    cred.email = await fetchAccountEmail(cred.accessToken);
    cred.projectId = (await fetchCodeAssistProjectId(cred.accessToken, provider).catch(() => null)) ?? undefined;

    const { encrypted, iv, authTag } = encrypt(serializeOAuthCredential(cred));
    const result = getDb()
      .prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, ?, ?, ?, ?, 'unknown', 1)
      `)
      .run(provider, label || cred.email || '', encrypted, iv, authTag) as { lastInsertRowid: number | bigint };

    res.status(201).json({
      id: Number(result.lastInsertRowid),
      platform: provider,
      email: cred.email ?? null,
      projectId: cred.projectId ?? null,
      // Ciphertext triple for FREEAPI_GOOGLE_OAUTH_SEED (see header comment).
      seedEntry: { encrypted, iv, authTag },
    });
  } catch (err) {
    res.status(502).json({ error: { message: `Google sign-in failed: ${(err as Error).message}` } });
  }
});

googleOAuthRouter.get('/:provider/seed', (req: Request, res: Response) => {
  const provider = providerParam(req, res);
  if (!provider) return;
  const row = getDb()
    .prepare(`
      SELECT label, encrypted_key AS encrypted, iv, auth_tag AS authTag
        FROM api_keys
       WHERE platform = ?
       ORDER BY id DESC
       LIMIT 1
    `)
    .get(provider) as { label: string; encrypted: string; iv: string; authTag: string } | undefined;
  if (!row) {
    res.status(404).json({ error: { message: `No connected ${provider} account to export` } });
    return;
  }
  res.json({
    platform: provider,
    label: row.label,
    encrypted: row.encrypted,
    iv: row.iv,
    authTag: row.authTag,
  });
});
