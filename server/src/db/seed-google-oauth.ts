import type { Db } from "./types.js";
import { decrypt } from "../lib/crypto.js";

/**
 * Durable restore for the Google account (OAuth) provider keys.
 *
 * Why this exists: on hosts with an ephemeral filesystem (Render free tier)
 * the SQLite file does not survive a restart/redeploy. Boot then rebuilds
 * the declarative state — migrations plus the SEED_BUNDLE in
 * seed-providers.ts — and every row that only ever existed at runtime is
 * gone. The OAuth credentials created by POST /api/keys/google-oauth/:provider/connect
 * are exactly such rows, so a connected Google account silently vanished on
 * every restart.
 *
 * The fix keeps the credential where the rest of the server's durable config
 * already lives: the environment. FREEAPI_GOOGLE_OAUTH_SEED holds a JSON
 * object keyed by provider, whose values are the exact AES-256-GCM triples
 * (encrypted / iv / authTag, hex) that the connect flow stored in api_keys —
 * the connect response returns the triple as `seedEntry`, and
 * GET /api/keys/google-oauth/:provider/seed re-exports the stored one, so an
 * operator can copy it into the env var verbatim. The blob is ciphertext
 * under this install's ENCRYPTION_KEY; without that key it is useless, and
 * the plaintext tokens are never exposed.
 *
 * Boot semantics: a provider that already has a row in api_keys is left
 * alone (a runtime connect or a refresh write-back is fresher than the env
 * copy); a provider with no row gets the env blob inserted. A malformed or
 * undecryptable entry is skipped with a log line — a bad env value must
 * never take the server down.
 */

const OAUTH_PLATFORMS = ["gemini-cli", "antigravity"] as const;

interface GoogleOAuthSeedEntry {
  label?: unknown;
  encrypted?: unknown;
  iv?: unknown;
  authTag?: unknown;
}

function isHex(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && /^[0-9a-fA-F]+$/.test(value);
}

/** Structural check on the decrypted credential. Mirrors parseOAuthCredential
 *  in providers/google-code-assist.ts without importing the provider layer
 *  into db/ — providers import getDb from here, so that import would cycle. */
function looksLikeOAuthCredential(plaintext: string): boolean {
  try {
    const parsed = JSON.parse(plaintext) as Record<string, unknown> | null;
    return (
      !!parsed &&
      typeof parsed.accessToken === "string" && parsed.accessToken.length > 0 &&
      typeof parsed.refreshToken === "string" && parsed.refreshToken.length > 0
    );
  } catch {
    return false;
  }
}

export function seedGoogleOAuthCredentials(db: Db): void {
  const raw = process.env.FREEAPI_GOOGLE_OAUTH_SEED;
  if (!raw || !raw.trim()) return;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    console.error("[db] FREEAPI_GOOGLE_OAUTH_SEED is not valid JSON — skipping Google OAuth key restore.");
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    console.error("[db] FREEAPI_GOOGLE_OAUTH_SEED is not a JSON object — skipping Google OAuth key restore.");
    return;
  }

  const countFor = db.prepare("SELECT COUNT(*) AS c FROM api_keys WHERE platform = ?");
  const insert = db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'unknown', 1)
  `);

  for (const platform of OAUTH_PLATFORMS) {
    const entry = parsed[platform] as GoogleOAuthSeedEntry | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (!isHex(entry.encrypted) || !isHex(entry.iv) || !isHex(entry.authTag)) {
      console.error(`[db] FREEAPI_GOOGLE_OAUTH_SEED entry for ${platform} is malformed (expected hex encrypted/iv/authTag) — skipping.`);
      continue;
    }

    // Verify before trusting: the blob must open under this install's
    // encryption key and hold an OAuth credential. A copied-from-another-
    // install value fails GCM authentication here instead of poisoning the
    // key store with a row that errors on every request.
    let plaintext: string;
    try {
      plaintext = decrypt(entry.encrypted, entry.iv, entry.authTag);
    } catch {
      console.error(`[db] FREEAPI_GOOGLE_OAUTH_SEED entry for ${platform} does not decrypt with this server's ENCRYPTION_KEY — skipping.`);
      continue;
    }
    if (!looksLikeOAuthCredential(plaintext)) {
      console.error(`[db] FREEAPI_GOOGLE_OAUTH_SEED entry for ${platform} did not decrypt to an OAuth credential — skipping.`);
      continue;
    }

    const count = (countFor.get(platform) as { c: number }).c;
    if (count > 0) continue;

    const label = typeof entry.label === "string" ? entry.label.slice(0, 200) : "";
    insert.run(platform, label, entry.encrypted, entry.iv, entry.authTag);
    console.log(`[db] Restored Google OAuth key for ${platform} from FREEAPI_GOOGLE_OAUTH_SEED.`);
  }
}
