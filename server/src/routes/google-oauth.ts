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
 * and POST it to /connect. Tokens are stored encrypted in api_keys and are
 * never returned by any endpoint.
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
    const userAgent = provider === 'antigravity'
      ? 'Antigravity/1.5.5 (linux; x64)'
      : 'GeminiCLI/0.34.0/validation (linux; x64; terminal)';
    cred.projectId = (await fetchCodeAssistProjectId(cred.accessToken, userAgent).catch(() => null)) ?? undefined;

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
    });
  } catch (err) {
    res.status(502).json({ error: { message: `Google sign-in failed: ${(err as Error).message}` } });
  }
});
