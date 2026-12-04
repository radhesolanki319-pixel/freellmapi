import { describe, it, expect, afterEach } from 'vitest';
import {
  parseOAuthCredential,
  serializeOAuthCredential,
  extractAuthCode,
  buildAuthorizeUrl,
  oauthClientConfig,
  antigravityUpstreamModelId,
  GeminiCliAccountProvider,
  AntigravityAccountProvider,
} from '../../providers/google-code-assist.js';

describe('google-code-assist credential blob', () => {
  it('round-trips a valid credential', () => {
    const cred = {
      v: 1 as const,
      accessToken: 'ya29.test-access',
      refreshToken: 'test-refresh',
      expiresAt: 1765000000000,
      projectId: 'proj-123',
      email: 'user@example.com',
    };
    expect(parseOAuthCredential(serializeOAuthCredential(cred))).toEqual(cred);
  });

  it('rejects plain API keys and malformed blobs', () => {
    expect(parseOAuthCredential('sk-plain-api-key')).toBeNull();
    expect(parseOAuthCredential('{"accessToken":"x"}')).toBeNull();
    expect(parseOAuthCredential('not json')).toBeNull();
  });
});

describe('extractAuthCode', () => {
  it('passes a bare code through', () => {
    expect(extractAuthCode('4/0AbCdEf')).toBe('4/0AbCdEf');
  });

  it('pulls the code out of a full loopback redirect URL', () => {
    expect(
      extractAuthCode('http://localhost:8085/oauth2callback?state=xyz&code=4/0AbCdEf&scope=email'),
    ).toBe('4/0AbCdEf');
  });
});

describe('buildAuthorizeUrl / oauthClientConfig', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('returns null when the client env is unset', () => {
    delete process.env.GEMINI_CLI_OAUTH_CLIENT_ID;
    delete process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET;
    expect(oauthClientConfig('gemini-cli')).toBeNull();
  });

  it('builds a consent URL with offline access from env config', () => {
    process.env.GEMINI_CLI_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET = 'test-client-secret';
    delete process.env.GOOGLE_OAUTH_REDIRECT_URI;
    const client = oauthClientConfig('gemini-cli');
    expect(client).not.toBeNull();
    const url = new URL(buildAuthorizeUrl('gemini-cli', client!));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:8085/oauth2callback');
    expect(url.searchParams.get('scope')).toContain('cloud-platform');
  });

  it('antigravity asks for the extra cclog scope', () => {
    const client = { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost:8085/oauth2callback' };
    const url = new URL(buildAuthorizeUrl('antigravity', client));
    expect(url.searchParams.get('scope')).toContain('cclog');
  });
});

describe('antigravityUpstreamModelId', () => {
  it('maps friendly ids to upstream ids', () => {
    expect(antigravityUpstreamModelId('gemini-3.1-pro-high')).toBe('gemini-pro-agent');
    expect(antigravityUpstreamModelId('gemini-3.8-flash')).toBe('gemini-3.8-flash-medium(medium)');
  });

  it('passes unknown ids through unchanged', () => {
    expect(antigravityUpstreamModelId('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });
});

describe('provider registration shape', () => {
  it('exposes the two platforms', () => {
    expect(new GeminiCliAccountProvider().platform).toBe('gemini-cli');
    expect(new AntigravityAccountProvider().platform).toBe('antigravity');
  });

  it('validateKey rejects a non-OAuth key without any network call', async () => {
    const result = await new GeminiCliAccountProvider().validateKey('sk-plain-api-key');
    expect(result).toMatchObject({ valid: false });
  });
});
