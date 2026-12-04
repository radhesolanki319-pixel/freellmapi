// Migration: Google account (OAuth) provider models
// Created: 2026-12-04
//
// DOWN: reversible
//
// Seeds the model rows for the two Google account providers added in
// server/src/providers/google-code-assist.ts:
//   - 'gemini-cli'  ("Gemini Account" — Gemini CLI / Code Assist sign-in)
//   - 'antigravity' ("Antigravity" — Antigravity IDE sign-in)
// Model ids are the friendly ids clients ask for; the antigravity adapter
// maps them to upstream ids (thinking-level suffixes etc.) at request time.
// Limits mirror the Code Assist free tier's published shape (requests are
// quota'd per account per day; exact numbers vary by tier, so the rows stay
// permissive and let upstream 429s drive cooldowns).

import type { Db } from '../types.js';

type ModelTuple = [
  platform: string,
  modelId: string,
  displayName: string,
  intelligenceRank: number,
  speedRank: number,
  sizeLabel: string,
  contextWindow: number,
  supportsVision: number,
];

const MODELS: ModelTuple[] = [
  // Gemini CLI / Code Assist (upstream id = model id)
  ['gemini-cli', 'gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview (Account)', 1, 6, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-3-pro-preview', 'Gemini 3 Pro Preview (Account)', 2, 6, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-3-flash-preview', 'Gemini 3 Flash Preview (Account)', 4, 3, 'Large', 1048576, 1],
  ['gemini-cli', 'gemini-3.1-flash-lite-preview', 'Gemini 3.1 Flash Lite Preview (Account)', 7, 2, 'Medium', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-pro', 'Gemini 2.5 Pro (Account)', 3, 7, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-flash', 'Gemini 2.5 Flash (Account)', 5, 4, 'Large', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite (Account)', 8, 2, 'Medium', 1048576, 1],
  // Antigravity (adapter maps to upstream ids)
  ['antigravity', 'gemini-3.1-pro-high', 'Gemini 3.1 Pro High (Antigravity)', 1, 6, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-3.1-pro-low', 'Gemini 3.1 Pro Low (Antigravity)', 3, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-3.8-flash', 'Gemini 3.8 Flash (Antigravity)', 4, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-3.7-flash-medium', 'Gemini 3.7 Flash (Antigravity)', 5, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-3.6-flash-medium', 'Gemini 3.6 Flash (Antigravity)', 6, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Antigravity)', 2, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-carbon-medium', 'Gemini 4 Carbon (Antigravity)', 2, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-argon-medium', 'Gemini 4 Argon (Antigravity)', 3, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-neon-medium', 'Gemini 4 Neon (Antigravity)', 3, 4, 'Frontier', 1048576, 1],
  ['antigravity', 'claude-sonnet-4-6', 'Claude Sonnet 4.6 (Antigravity)', 2, 5, 'Frontier', 200000, 1],
  ['antigravity', 'claude-opus-4-6-thinking', 'Claude Opus 4.6 Thinking (Antigravity)', 1, 7, 'Frontier', 200000, 1],
  ['antigravity', 'gpt-oss-120b-medium', 'GPT-OSS 120B (Antigravity)', 5, 4, 'Large', 131072, 0],
];

export function up(db: Db): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank,
      size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
      monthly_token_budget, context_window, enabled, supports_vision
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, '', ?, 1, ?)
  `);
  for (const [platform, modelId, displayName, iq, speed, size, ctx, vision] of MODELS) {
    insert.run(platform, modelId, displayName, iq, speed, size, ctx, vision);
  }
}

export function down(db: Db): void {
  db.prepare(`DELETE FROM models WHERE platform IN ('gemini-cli', 'antigravity')`).run();
}
