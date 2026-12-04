import { createHash } from 'node:crypto';
import type {
  ChatMessage,
  ChatCompletionResponse,
  ChatCompletionChunk,
  TokenUsage,
} from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type CompletionOptions, type KeyValidationResult } from './base.js';
import {
  toGeminiContents,
  toGeminiExtendedConfig,
  toGeminiTools,
  toGeminiToolConfig,
  hasFunctionDeclarations,
  toGeminiStopSequences,
  extractText,
  extractReasoningContent,
  extractToolCalls,
  toGeminiFinishReason,
  type GeminiResponse,
} from './google.js';
import { resolveMaxTokens } from '../lib/sampling-params.js';
import { providerTimeoutMs, streamStallTimeoutMs } from '../lib/provider-timeout.js';
import { getDb } from '../db/index.js';
import { encrypt } from '../lib/crypto.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

/**
 * Google account (OAuth2) providers — ported from the working logic in the
 * user's 9Router source (open-sse registry + executors for `gemini-cli` and
 * `antigravity`, services/projectId.js), reshaped onto FreeLLMAPI's
 * BaseProvider architecture.
 *
 * Both providers talk to Google's Code Assist internal API
 * (`{base}/v1internal:generateContent`) with an OAuth access token instead of
 * an API key. The account credential is stored in the existing encrypted
 * api_keys store as a JSON blob (see DESIGN.md in
 * ~/workspace/freellmapi-gemini-account):
 *
 *   { v: 1, accessToken, refreshToken, expiresAt, projectId, email }
 *
 * The OAuth client id/secret are read from the environment ONLY — never
 * hard-coded:
 *   gemini-cli:  GEMINI_CLI_OAUTH_CLIENT_ID / GEMINI_CLI_OAUTH_CLIENT_SECRET
 *   antigravity: ANTIGRAVITY_OAUTH_CLIENT_ID / ANTIGRAVITY_OAUTH_CLIENT_SECRET
 *   shared:      GOOGLE_OAUTH_REDIRECT_URI (loopback default below)
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v1/userinfo';
const CODE_ASSIST_PROD = 'https://cloudcode-pa.googleapis.com';
const LOAD_CODE_ASSIST_URL = `${CODE_ASSIST_PROD}/v1internal:loadCodeAssist`;
const ONBOARD_USER_URL = `${CODE_ASSIST_PROD}/v1internal:onboardUser`;
const DEFAULT_REDIRECT_URI = 'http://localhost:8085/oauth2callback';
/** Refresh this long before the access token actually expires (9Router: 300s). */
const REFRESH_LEAD_MS = 300_000;

export interface OAuthCredential {
  v: 1;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when accessToken expires. 0 = unknown (refresh eagerly). */
  expiresAt: number;
  projectId?: string;
  email?: string;
}

export function parseOAuthCredential(raw: string): OAuthCredential | null {
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OAuthCredential>;
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    if (typeof parsed.refreshToken !== 'string' || !parsed.refreshToken) return null;
    return {
      v: 1,
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : undefined,
      email: typeof parsed.email === 'string' ? parsed.email : undefined,
    };
  } catch {
    return null;
  }
}

export function serializeOAuthCredential(cred: OAuthCredential): string {
  return JSON.stringify(cred);
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export type CodeAssistProviderId = 'gemini-cli' | 'antigravity';

const CLIENT_ENV: Record<CodeAssistProviderId, { id: string; secret: string }> = {
  'gemini-cli': { id: 'GEMINI_CLI_OAUTH_CLIENT_ID', secret: 'GEMINI_CLI_OAUTH_CLIENT_SECRET' },
  'antigravity': { id: 'ANTIGRAVITY_OAUTH_CLIENT_ID', secret: 'ANTIGRAVITY_OAUTH_CLIENT_SECRET' },
};

export function oauthClientConfig(provider: CodeAssistProviderId): OAuthClientConfig | null {
  const env = CLIENT_ENV[provider];
  const clientId = process.env[env.id];
  const clientSecret = process.env[env.secret];
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI || DEFAULT_REDIRECT_URI,
  };
}

const SCOPES: Record<CodeAssistProviderId, string[]> = {
  'gemini-cli': [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
  ],
  'antigravity': [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/experimentsandconfigs',
  ],
};

export function buildAuthorizeUrl(provider: CodeAssistProviderId, client: OAuthClientConfig): string {
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: 'code',
    scope: SCOPES[provider].join(' '),
    access_type: 'offline',
    prompt: 'consent',
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

/** Accept either a bare authorization code or the full loopback redirect URL
 * the user copied from their browser (9Router's paste-the-URL flow). */
export function extractAuthCode(codeOrUrl: string): string {
  const trimmed = codeOrUrl.trim();
  if (!trimmed.startsWith('http')) return trimmed;
  try {
    const url = new URL(trimmed);
    return url.searchParams.get('code') ?? trimmed;
  } catch {
    return trimmed;
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function postTokenForm(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new Error(`Google token endpoint error ${res.status}: ${data.error_description ?? data.error ?? res.statusText}`);
  }
  return data;
}

export async function exchangeAuthCode(
  provider: CodeAssistProviderId,
  client: OAuthClientConfig,
  codeOrUrl: string,
): Promise<OAuthCredential> {
  const data = await postTokenForm({
    grant_type: 'authorization_code',
    code: extractAuthCode(codeOrUrl),
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: client.redirectUri,
  });
  if (!data.access_token || !data.refresh_token) {
    throw new Error('Google did not return an access+refresh token pair (was "offline" access granted?)');
  }
  return {
    v: 1,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

export async function refreshOAuthCredential(
  client: OAuthClientConfig,
  cred: OAuthCredential,
): Promise<OAuthCredential> {
  const data = await postTokenForm({
    grant_type: 'refresh_token',
    refresh_token: cred.refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  });
  if (!data.access_token) throw new Error('Google refresh did not return an access token');
  return {
    ...cred,
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? cred.refreshToken,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

export async function fetchAccountEmail(accessToken: string): Promise<string | undefined> {
  try {
    const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { email?: string };
    return typeof data.email === 'string' ? data.email : undefined;
  } catch {
    return undefined;
  }
}

// Wire values match 9Router's LOAD_CODE_ASSIST_METADATA: numeric proto
// enums (ideType ANTIGRAVITY=9, pluginType GEMINI=2) and the host platform
// enum (DARWIN_AMD64=1, DARWIN_ARM64=2, LINUX_AMD64=3, LINUX_ARM64=4,
// WINDOWS_AMD64=5, UNSPECIFIED=0).
function codeAssistPlatformEnum(): number {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 2 : 1;
  if (process.platform === 'linux') return process.arch === 'arm64' ? 4 : 3;
  if (process.platform === 'win32') return 5;
  return 0;
}

const LOAD_CODE_ASSIST_METADATA = {
  ideType: 9,
  platform: codeAssistPlatformEnum(),
  pluginType: 2,
};

/** Discovery headers per provider, mirroring 9Router's appConstants. The
 *  split matters: the real Antigravity IDE sends ONLY the IDE user-agent on
 *  loadCodeAssist/onboardUser — Google fingerprints X-Goog-Api-Client /
 *  Client-Metadata there and silently refuses to provision a project — while
 *  the Gemini CLI client sends the full google-api-nodejs-client set. */
function codeAssistDiscoveryHeaders(provider: CodeAssistProviderId, accessToken: string): Record<string, string> {
  if (provider === 'antigravity') {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': ANTIGRAVITY_USER_AGENT,
    };
  }
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'google-api-nodejs-client/9.15.1',
    'X-Goog-Api-Client': 'google-cloud-sdk vscode_cloudshelleditor/0.1',
    'Client-Metadata': JSON.stringify(LOAD_CODE_ASSIST_METADATA),
  };
}

function extractProjectId(data: unknown): string | null {
  const project = (data as { cloudaicompanionProject?: unknown })?.cloudaicompanionProject;
  if (typeof project === 'string' && project.trim()) return project.trim();
  if (project && typeof project === 'object') {
    const id = (project as { id?: unknown }).id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  const nested = (data as { response?: unknown })?.response;
  if (nested && typeof nested === 'object') return extractProjectId(nested);
  return null;
}

/** Discover the Code Assist project for an account (ported from 9Router's
 * projectId.js): loadCodeAssist first, onboardUser with the default tier
 * when the account has no project yet. Returns null when undiscoverable —
 * callers may still chat with an undefined project for some tiers. */
export async function fetchCodeAssistProjectId(accessToken: string, provider: CodeAssistProviderId): Promise<string | null> {
  const headers = codeAssistDiscoveryHeaders(provider, accessToken);
  const loadRes = await fetch(LOAD_CODE_ASSIST_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ metadata: LOAD_CODE_ASSIST_METADATA }),
  });
  if (!loadRes.ok) {
    throw new Error(`loadCodeAssist failed: HTTP ${loadRes.status}`);
  }
  const loadData = (await loadRes.json().catch(() => ({}))) as Record<string, unknown>;
  const existing = extractProjectId(loadData);
  if (existing) return existing;

  let tierId = 'legacy-tier';
  const tiers = loadData.allowedTiers;
  if (Array.isArray(tiers)) {
    for (const tier of tiers) {
      const t = tier as { isDefault?: unknown; id?: unknown };
      if (t?.isDefault === true && typeof t.id === 'string' && t.id.trim()) {
        tierId = t.id.trim();
        break;
      }
    }
  }

  // onboardUser is a long-running operation: poll a few times, bounded.
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(ONBOARD_USER_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tierId, metadata: LOAD_CODE_ASSIST_METADATA }),
    });
    if (!res.ok) throw new Error(`onboardUser failed: HTTP ${res.status}`);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const projectId = extractProjectId(data);
    if (projectId) return projectId;
    if (data.done === true) return null;
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  return null;
}

/** Write a refreshed credential blob back into its api_keys row (encrypted
 * with the existing store). Best-effort: a failed write-back must not fail
 * the request the refresh was for. */
function persistCredential(keyId: number | undefined, cred: OAuthCredential): void {
  if (!keyId) return;
  try {
    const { encrypted, iv, authTag } = encrypt(serializeOAuthCredential(cred));
    getDb()
      .prepare('UPDATE api_keys SET encrypted_key = ?, iv = ?, auth_tag = ? WHERE id = ?')
      .run(encrypted, iv, authTag, keyId);
  } catch (err) {
    console.warn('[google-code-assist] credential write-back failed:', (err as Error).message);
  }
}

// One in-flight refresh per refresh token, so parallel requests on the same
// account don't race Google (or each other's write-back).
const inflightRefreshes = new Map<string, Promise<OAuthCredential>>();

function refreshDeduped(
  provider: CodeAssistProviderId,
  client: OAuthClientConfig,
  cred: OAuthCredential,
  keyId: number | undefined,
): Promise<OAuthCredential> {
  const key = createHash('sha256').update(cred.refreshToken).digest('hex');
  const existing = inflightRefreshes.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const refreshed = await refreshOAuthCredential(client, cred);
    persistCredential(keyId, refreshed);
    return refreshed;
  })().finally(() => {
    inflightRefreshes.delete(key);
  });
  inflightRefreshes.set(key, promise);
  return promise;
}

/** Antigravity friendly id → upstream model id (9Router registry). Unknown
 * ids pass through unchanged. */
export const ANTIGRAVITY_MODEL_MAP: Record<string, string> = {
  'gemini-3.1-pro-high': 'gemini-pro-agent',
  'gemini-3.1-pro-low': 'gemini-3.1-pro-low(low)',
  'gemini-3.8-flash': 'gemini-3.8-flash-medium(medium)',
  'gemini-3.7-flash-medium': 'gemini-3.7-flash-tiered(medium)',
  'gemini-3.6-flash-medium': 'gemini-3.6-flash-tiered(medium)',
  'gemini-4-hydrogen-medium': 'gemini-4-hydrogen-medium(medium)',
  'gemini-4-carbon-medium': 'gemini-4-carbon-medium(medium)',
  'gemini-4-argon-medium': 'gemini-4-argon-medium(medium)',
  'gemini-4-neon-medium': 'gemini-4-neon-medium(medium)',
};

export function antigravityUpstreamModelId(modelId: string): string {
  return ANTIGRAVITY_MODEL_MAP[modelId] ?? modelId;
}

const GEMINI_CLI_VERSION = '0.34.0';
const GEMINI_CLI_API_CLIENT = 'google-genai-sdk/1.41.0 gl-node/v22.19.0';
/** The Antigravity Hub desktop fingerprint 9Router sends
 *  (ANTIGRAVITY_IDE_USER_AGENT, version pinned in its
 *  src/mitm/antigravityIdeVersion.js). The AG 2.x backend gates its model
 *  catalog on this client identity: the previous made-up
 *  'Antigravity/1.5.5 (linux; x64)' string got a blanket upstream 404
 *  "Requested entity was not found" for every model, while the account
 *  itself authenticated fine. The profile intentionally matches the Hub
 *  client (macOS arm64), not the server host. */
const ANTIGRAVITY_USER_AGENT = 'antigravity/hub/2.33.0 darwin/arm64';

/** 9Router's ANTIGRAVITY_DEFAULT_SYSTEM: the real client always opens the
 *  system prompt with this identity text. */
const ANTIGRAVITY_DEFAULT_SYSTEM = 'You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.';

/** Deterministic UUID from a seed (9Router's uuidFromSeed: sha256, version
 *  nibble forced to 5, variant bits set). */
function uuidFromSeed(seed: string): string {
  const bytes = createHash('sha256').update(String(seed || 'antigravity')).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 9Router's toNumericSessionId: numeric strings pass through, anything
 *  else hashes to a NEGATIVE decimal string (the form the real client's
 *  session ids take). */
function toNumericSessionId(sessionId: string): string {
  if (/^-?\d+$/.test(sessionId)) return sessionId;
  const hash = createHash('sha256').update(sessionId).digest();
  const n = hash.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${n.toString()}`;
}

interface CodeAssistProviderConfig {
  provider: CodeAssistProviderId;
  name: string;
  baseUrl: string;
  antigravity: boolean;
}

const PROVIDER_CONFIGS: Record<CodeAssistProviderId, CodeAssistProviderConfig> = {
  'gemini-cli': {
    provider: 'gemini-cli',
    name: 'Gemini Account',
    baseUrl: CODE_ASSIST_PROD,
    antigravity: false,
  },
  'antigravity': {
    provider: 'antigravity',
    name: 'Antigravity',
    // Chat traffic uses the daily host; project discovery stays on prod
    // (9Router: the daily host rejects loadCodeAssist/onboardUser).
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    antigravity: true,
  },
};

class CodeAssistProvider extends BaseProvider {
  readonly platform: CodeAssistProviderId;
  readonly name: string;
  private readonly cfg: CodeAssistProviderConfig;
  private readonly timeoutMs: number;

  constructor(cfg: CodeAssistProviderConfig) {
    super();
    this.cfg = cfg;
    this.platform = cfg.provider;
    this.name = cfg.name;
    this.timeoutMs = providerTimeoutMs(cfg.provider, 60_000);
  }

  private userAgent(modelId: string): string {
    if (this.cfg.antigravity) return ANTIGRAVITY_USER_AGENT;
    return `GeminiCLI/${GEMINI_CLI_VERSION}/${modelId} (linux; x64; terminal)`;
  }

  private requireClient(): OAuthClientConfig {
    const client = oauthClientConfig(this.cfg.provider);
    if (!client) {
      const env = CLIENT_ENV[this.cfg.provider];
      throw new Error(
        `${this.name}: OAuth client not configured — set ${env.id} and ${env.secret} in the server environment`,
      );
    }
    return client;
  }

  private parseCredential(apiKey: string): OAuthCredential {
    const cred = parseOAuthCredential(apiKey);
    if (!cred) {
      throw new Error(
        `${this.name}: this key is not a connected Google account — connect the account first (the stored key must be the OAuth credential issued by the connect flow)`,
      );
    }
    return cred;
  }

  /** Return a credential whose access token is fresh, refreshing (and
   * persisting) when inside the refresh lead window. Also heals a missing
   * projectId: connect-time discovery can come back empty while Google is
   * still provisioning the account's Code Assist project, and without a
   * project the API refuses every call with a 403 "valid license" error.
   * Discovery is retried here with the live token and persisted on success,
   * so the credential heals once instead of failing forever. */
  private async ensureFreshCredential(
    apiKey: string,
    keyId: number | undefined,
  ): Promise<OAuthCredential> {
    let cred = this.parseCredential(apiKey);
    if (!cred.expiresAt || cred.expiresAt - Date.now() <= REFRESH_LEAD_MS) {
      const client = this.requireClient();
      cred = await refreshDeduped(this.cfg.provider, client, cred, keyId);
    }
    if (!cred.projectId) {
      try {
        const projectId = await fetchCodeAssistProjectId(cred.accessToken, this.cfg.provider);
        if (projectId) {
          cred = { ...cred, projectId };
          persistCredential(keyId, cred);
        }
      } catch { /* best-effort: the chat proceeds and surfaces the upstream error */ }
    }
    return cred;
  }

  private async buildEnvelope(
    messages: ChatMessage[],
    modelId: string,
    options: CompletionOptions | undefined,
    cred: OAuthCredential,
  ): Promise<Record<string, unknown>> {
    const translated = await toGeminiContents(messages);
    const tools = toGeminiTools(options?.tools);
    const request: Record<string, unknown> = {
      contents: translated.contents,
      generationConfig: {
        temperature: options?.temperature,
        maxOutputTokens: resolveMaxTokens(this.platform, options?.max_tokens, options?.contextBudget),
        topP: options?.top_p,
        stopSequences: toGeminiStopSequences(options?.stop),
        ...toGeminiExtendedConfig(options),
      },
      tools,
      toolConfig: hasFunctionDeclarations(tools) ? toGeminiToolConfig(options?.tool_choice) : undefined,
    };
    if (translated.systemInstruction) request.systemInstruction = translated.systemInstruction;

    const upstreamModel = this.cfg.antigravity ? antigravityUpstreamModelId(modelId) : modelId;
    const envelope: Record<string, unknown> = {
      project: cred.projectId,
      model: upstreamModel,
      request,
    };

    if (this.cfg.antigravity) {
      // The real client always opens the system prompt with the Antigravity
      // identity (9Router injects ANTIGRAVITY_DEFAULT_SYSTEM the same way).
      const existing = request.systemInstruction as { parts?: Array<{ text: string }> } | undefined;
      const parts = existing?.parts ?? [];
      if (!parts.some(p => typeof p.text === 'string' && p.text.includes('You are Antigravity'))) {
        request.systemInstruction = { parts: [{ text: ANTIGRAVITY_DEFAULT_SYSTEM }, ...parts] };
      }
      // 9Router caps Antigravity output at 64000 tokens.
      const generationConfig = request.generationConfig as { maxOutputTokens?: unknown };
      if (typeof generationConfig.maxOutputTokens === 'number' && generationConfig.maxOutputTokens > 64_000) {
        generationConfig.maxOutputTokens = 64_000;
      }
      // With tools present the IDE sends VALIDATED function calling, not
      // the client's tool_choice mapping.
      if (hasFunctionDeclarations(tools)) {
        request.toolConfig = { functionCallingConfig: { mode: 'VALIDATED' } };
      }
      const sessionSeed = cred.email ?? String(cred.projectId ?? 'account');
      const sessionId = toNumericSessionId(sessionSeed);
      request.sessionId = sessionId;
      envelope.userAgent = 'antigravity';
      // No requestType on the chat path: the official client omits it, and
      // 9Router found that sending requestType:'agent' makes Google bucket
      // the request separately (detail-free RESOURCE_EXHAUSTED refusals).
      const conversationId = uuidFromSeed(`antigravity:conversation:${sessionId}`);
      const trajectoryId = uuidFromSeed(`antigravity:trajectory:${sessionId}:${upstreamModel}:agent`);
      const step = Math.max(1, translated.contents.length * 2 - 1);
      envelope.requestId = `agent/${conversationId}/${Date.now()}/${trajectoryId}/${step}`;
    }
    return envelope;
  }

  private headers(cred: OAuthCredential, modelId: string, stream: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cred.accessToken}`,
      'User-Agent': this.userAgent(modelId),
      Accept: stream ? 'text/event-stream' : 'application/json',
    };
    if (!this.cfg.antigravity) headers['X-Goog-Api-Client'] = GEMINI_CLI_API_CLIENT;
    return headers;
  }

  private static unwrap(data: unknown): GeminiResponse {
    const wrapped = data as { response?: GeminiResponse };
    return (wrapped?.response ?? data) as GeminiResponse;
  }

  private upstreamError(res: Response, body: unknown): Error {
    const message = (body as { error?: { message?: string } })?.error?.message;
    return providerHttpError(res, `${this.name} API error ${res.status}: ${message ?? res.statusText}`, body);
  }

  async chatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    const cred = await this.ensureFreshCredential(apiKey, quotaContext?.keyId);
    const envelope = await this.buildEnvelope(messages, modelId, options, cred);
    const res = await this.fetchWithTimeout(
      `${this.cfg.baseUrl}/v1internal:generateContent`,
      {
        method: 'POST',
        headers: this.headers(cred, modelId, false),
        body: JSON.stringify(envelope),
      },
      options?.timeoutMs ?? this.timeoutMs,
      { signal: options?.signal, timeoutBounds: 'request' },
    );
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw this.upstreamError(res, errBody);
    }
    const data = CodeAssistProvider.unwrap(await res.json());
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts;
    const toolCalls = extractToolCalls(parts);
    const text = extractText(parts);
    const reasoningContent = extractReasoningContent(parts);
    const usage: TokenUsage = {
      prompt_tokens: data.usageMetadata?.promptTokenCount ?? 0,
      completion_tokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      total_tokens: data.usageMetadata?.totalTokenCount ?? 0,
    };
    return {
      id: this.makeId(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : toGeminiFinishReason(candidate?.finishReason),
      }],
      usage,
      _routed_via: { platform: this.platform, model: modelId },
    };
  }

  async *streamChatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    const cred = await this.ensureFreshCredential(apiKey, quotaContext?.keyId);
    const envelope = await this.buildEnvelope(messages, modelId, options, cred);
    const res = await this.fetchWithTimeout(
      `${this.cfg.baseUrl}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: this.headers(cred, modelId, true),
        body: JSON.stringify(envelope),
      },
      options?.timeoutMs ?? this.timeoutMs,
      { signal: options?.signal },
    );
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw this.upstreamError(res, errBody);
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error('No response body');

    const decoder = new TextDecoder();
    const id = this.makeId();
    let buffer = '';
    let emittedFinish = false;
    let sawToolCalls = false;
    const seenToolCallKeys = new Set<string>();
    let nextToolIndex = 0;
    const inactivityTimeoutMs = streamStallTimeoutMs(this.platform);
    const firstByteMs = this.firstByteBudgetMs(options?.timeoutMs ?? this.timeoutMs, inactivityTimeoutMs);
    let awaitingFirstByte = true;

    try {
      while (true) {
        const { done, value } = awaitingFirstByte
          ? await this.readWithStallTimeout(() => reader.read(), firstByteMs, this.firstByteTimeoutMessage(firstByteMs))
          : await this.readWithStallTimeout(() => reader.read(), inactivityTimeoutMs);
        awaitingFirstByte = false;
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const raw = trimmed.slice(5).replace(/^ /, '');
          if (raw === '[DONE]') {
            if (!emittedFinish) {
              emittedFinish = true;
              yield {
                id,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: modelId,
                choices: [{ index: 0, delta: {}, finish_reason: sawToolCalls ? 'tool_calls' : 'stop' }],
              };
            }
            return;
          }
          let chunk: GeminiResponse;
          try {
            chunk = CodeAssistProvider.unwrap(JSON.parse(raw));
          } catch {
            continue;
          }
          const candidate = chunk.candidates?.[0];
          const parts = candidate?.content?.parts ?? [];
          const text = extractText(parts);
          const reasoningContent = extractReasoningContent(parts);
          const toolCalls = extractToolCalls(parts, nextToolIndex).filter(call => {
            const key = `${call.id}:${call.function.name}:${call.function.arguments}`;
            if (seenToolCallKeys.has(key)) return false;
            seenToolCallKeys.add(key);
            return true;
          }).map(call => ({ ...call, index: nextToolIndex++ }));

          if ((text && text.length > 0) || (reasoningContent && reasoningContent.length > 0) || toolCalls.length > 0) {
            sawToolCalls = sawToolCalls || toolCalls.length > 0;
            yield {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelId,
              choices: [{
                index: 0,
                delta: {
                  ...(text ? { content: text } : {}),
                  ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
                  ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: null,
              }],
            };
          }

          if (candidate?.finishReason && !emittedFinish) {
            emittedFinish = true;
            yield {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelId,
              choices: [{
                index: 0,
                delta: {},
                finish_reason: sawToolCalls ? 'tool_calls' : toGeminiFinishReason(candidate.finishReason),
              }],
            };
            return;
          }
        }
      }
    } finally {
      reader.cancel().catch(() => { /* upstream already gone */ });
    }

    if (!emittedFinish) {
      throw new Error(`${this.name} stream ended unexpectedly (no [DONE], no finish_reason) — connection reset or truncated upstream`);
    }
  }

  async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    const cred = parseOAuthCredential(apiKey);
    if (!cred) {
      return {
        valid: false,
        error: `${this.name}: stored key is not a connected Google account credential`,
      };
    }
    const client = oauthClientConfig(this.cfg.provider);
    if (!client) {
      // Without the OAuth client env we cannot refresh, but a still-valid
      // access token can be checked directly; an expired one is inconclusive.
      if (!cred.expiresAt || cred.expiresAt <= Date.now()) {
        throw new Error(`${this.name}: OAuth client env not configured and the stored access token is expired — cannot validate`);
      }
    }
    let fresh = cred;
    if (client && (!cred.expiresAt || cred.expiresAt - Date.now() <= REFRESH_LEAD_MS)) {
      try {
        fresh = await refreshDeduped(this.cfg.provider, client, cred, quotaContext?.keyId);
      } catch (err) {
        return {
          valid: false,
          error: `${this.name}: Google token refresh failed — reconnect the account (${(err as Error).message})`,
        };
      }
    }
    const res = await fetch(LOAD_CODE_ASSIST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fresh.accessToken}`,
        'User-Agent': this.userAgent('validation'),
      },
      body: JSON.stringify({ metadata: LOAD_CODE_ASSIST_METADATA }),
    });
    if (res.ok) return true;
    if (res.status === 401) {
      return { valid: false, error: `${this.name}: Google rejected the access token (HTTP 401) — reconnect the account` };
    }
    // Region/permission failures (e.g. FAILED_PRECONDITION "User location is
    // not supported") say nothing about the credential itself — surface as an
    // inconclusive error, not an auto-disabling invalid verdict (same policy
    // as GoogleProvider.validateKey).
    throw new Error(`${this.name} key validation inconclusive (HTTP ${res.status})`);
  }
}

export class GeminiCliAccountProvider extends CodeAssistProvider {
  constructor() {
    super(PROVIDER_CONFIGS['gemini-cli']);
  }
}

export class AntigravityAccountProvider extends CodeAssistProvider {
  constructor() {
    super(PROVIDER_CONFIGS['antigravity']);
  }
}
