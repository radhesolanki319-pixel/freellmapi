// Migration: protect the Google OAuth provider models from catalog pruning
// Created: 2026-12-04
//
// 20261204_000001 seeded the gemini-cli / antigravity model rows without a
// `source`, so they took the column default 'catalog'. Catalog sync prunes
// source='catalog' rows that the published catalog does not carry — and the
// published catalog does not carry these two platforms (they exist only in
// this codebase), so the first sync after the seed deleted every row and
// both providers became unroutable ("Model is not in the catalog").
//
// This migration re-seeds any missing rows with source='user' (sync never
// prunes user rows), re-stamps survivors, and adds the fallback-chain and
// profile rows a routable model needs (mirrors ensureModelInProfiles,
// inlined — migrations do not import services).
//
// DOWN: re-stamps the rows back to 'catalog' (the pre-fix state; they will
// be pruned again by the next sync).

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

// Same rows as 20261204_000001_google_oauth_account_models.
const MODELS: ModelTuple[] = [
  ['gemini-cli', 'gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview (Account)', 1, 6, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-3-pro-preview', 'Gemini 3 Pro Preview (Account)', 2, 6, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-3-flash-preview', 'Gemini 3 Flash Preview (Account)', 4, 3, 'Large', 1048576, 1],
  ['gemini-cli', 'gemini-3.1-flash-lite-preview', 'Gemini 3.1 Flash Lite Preview (Account)', 7, 2, 'Medium', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-pro', 'Gemini 2.5 Pro (Account)', 3, 7, 'Frontier', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-flash', 'Gemini 2.5 Flash (Account)', 5, 4, 'Large', 1048576, 1],
  ['gemini-cli', 'gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite (Account)', 8, 2, 'Medium', 1048576, 1],
  ['antigravity', 'gemini-3.1-pro-high', 'Gemini 3.1 Pro High (Antigravity)', 1, 6, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-3.1-pro-low', 'Gemini 3.1 Pro Low (Antigravity)', 3, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-3.8-flash', 'Gemini 3.8 Flash (Antigravity)', 4, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-3.7-flash-medium', 'Gemini 3.7 Flash (Antigravity)', 5, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-3.6-flash-medium', 'Gemini 3.6 Flash (Antigravity)', 6, 3, 'Large', 1048576, 1],
  ['antigravity', 'gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Antigravity)', 2, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-carbon-medium', 'Gemini 4 Carbon (Antigravity)', 2, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-argon-medium', 'Gemini 4 Argon (Antigravity)', 3, 5, 'Frontier', 1048576, 1],
  ['antigravity', 'gemini-4-neon-medium', 'Gemini 4 Neon (Antigravity)', 3, 4, 'Large', 1048576, 1],
  ['antigravity', 'claude-sonnet-4-6', 'Claude Sonnet 4.6 (Antigravity)', 2, 5, 'Frontier', 200000, 1],
  ['antigravity', 'claude-opus-4-6-thinking', 'Claude Opus 4.6 Thinking (Antigravity)', 1, 7, 'Frontier', 200000, 1],
  ['antigravity', 'gpt-oss-120b-medium', 'GPT-OSS 120B (Antigravity)', 5, 4, 'Large', 131072, 0],
];

export function up(db: Db): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank,
      size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
      monthly_token_budget, context_window, enabled, supports_vision, source
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, '', ?, 1, ?, 'user')
  `);
  for (const [platform, modelId, displayName, iq, speed, size, ctx, vision] of MODELS) {
    insert.run(platform, modelId, displayName, iq, speed, size, ctx, vision);
  }
  db.prepare(`
    UPDATE models SET source = 'user'
     WHERE platform IN ('gemini-cli', 'antigravity') AND source = 'catalog'
  `).run();

  const modelRows = db.prepare(
    `SELECT id FROM models WHERE platform IN ('gemini-cli', 'antigravity') ORDER BY id`,
  ).all() as { id: number }[];

  // Fallback-chain rows (a model with no chain row is never a candidate).
  const inChain = db.prepare('SELECT 1 FROM fallback_config WHERE model_db_id = ?');
  const chainMax = db.prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM fallback_config')
    .get() as { m: number };
  let nextPriority = chainMax.m;
  const addToChain = db.prepare(
    'INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)',
  );
  for (const row of modelRows) {
    if (!inChain.get(row.id)) addToChain.run(row.id, ++nextPriority);
  }

  // Profile rows for profiles that auto-include new models.
  const profiles = db.prepare(
    'SELECT id FROM profiles WHERE auto_include_new_models = 1 ORDER BY id ASC',
  ).all() as { id: number }[];
  const inProfile = db.prepare(
    'SELECT 1 FROM profile_models WHERE profile_id = ? AND model_db_id = ?',
  );
  const profileMax = db.prepare(
    'SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?',
  );
  const addToProfile = db.prepare(
    'INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)',
  );
  for (const profile of profiles) {
    let pNext = (profileMax.get(profile.id) as { max_priority: number }).max_priority;
    for (const row of modelRows) {
      if (!inProfile.get(profile.id, row.id)) addToProfile.run(profile.id, row.id, ++pNext);
    }
  }
}

export function down(db: Db): void {
  // Remove the routability rows up() added first — 20261204_000001's down
  // deletes the model rows themselves and would hit their foreign keys.
  db.prepare(`
    DELETE FROM profile_models
     WHERE model_db_id IN (SELECT id FROM models WHERE platform IN ('gemini-cli', 'antigravity'))
  `).run();
  db.prepare(`
    DELETE FROM fallback_config
     WHERE model_db_id IN (SELECT id FROM models WHERE platform IN ('gemini-cli', 'antigravity'))
  `).run();
  db.prepare(`
    UPDATE models SET source = 'catalog'
     WHERE platform IN ('gemini-cli', 'antigravity') AND source = 'user'
  `).run();
}
