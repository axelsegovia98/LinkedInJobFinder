#!/usr/bin/env node
/**
 * scripts/job-radar.js — Portable LinkedIn Job & Recruiter Post Radar
 *
 * Self-contained (0 external npm dependencies; Node.js 18+ stdlib only).
 * 100% profile-driven via Schema v2 config (../config/profile.json).
 * Persists Schema v2 state in ../data/seen_jobs.json.
 * Delivers a rich mail-style Markdown report directly in chat (default),
 * via official Antigravity `gmail` CLI when configured, or locally to disk.
 *
 * CLI usage:
 *   node scripts/job-radar.js                          # Scan Jobs + deliver per profile mode (default: chat)
 *   node scripts/job-radar.js --posts-file <path.json> # Include LinkedIn Posts (fail-open)
 *   node scripts/job-radar.js --print-post-queries     # Print compact LinkedIn Posts URLs (--json optional)
 *   node scripts/job-radar.js --validate-profile       # Validate profile.json & environment (alias: --doctor)
 *   node scripts/job-radar.js --chat                   # Force mail-style Markdown report in stdout/chat
 *   node scripts/job-radar.js --dry-run                # Simulate without sending email or updating state
 *   node scripts/job-radar.js --days <N>               # Explicit lookback window in days
 *   node scripts/job-radar.js --no-email               # Skip Gmail and save local reports
 *   node scripts/job-radar.js --output-html <path>     # Write HTML copy to explicit path
 *   node scripts/job-radar.js --output-md <path>       # Write Markdown copy to explicit path
 *   node scripts/job-radar.js --config <path.json>     # Alternate profile config path
 *   node scripts/job-radar.js --state-file <path.json> # Alternate seen_jobs state path
 *   node scripts/job-radar.js --to <email> --cc <email>
 *   node scripts/job-radar.js --help                   # Show CLI help (-h)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// Portable skill-relative paths
const SKILL_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_FILE = path.join(SKILL_DIR, 'config', 'profile.json');
const DEFAULT_EXAMPLE_FILE = path.join(SKILL_DIR, 'config', 'profile.example.json');
const DEFAULT_STATE_FILE = path.join(SKILL_DIR, 'data', 'seen_jobs.json');
const DEFAULT_LATEST_HTML = path.join(SKILL_DIR, 'data', 'latest_report.html');
const DEFAULT_LATEST_MD = path.join(SKILL_DIR, 'data', 'latest_report.md');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DEFAULT_LOOKBACK_HOURS = 36;
const REJECTED_CACHE_TTL_MS = 72 * 3600 * 1000;
const SEEN_SIGNATURE_TTL_MS = 30 * 86400 * 1000;
const SEEN_POST_DEDUP_TTL_MS = 14 * 86400 * 1000;

const VALID_ENGLISH_POLICIES = ['any', 'reject_advanced', 'reject_intermediate_and_above', 'required_only'];
const VALID_MODALITIES = ['remote', 'hybrid', 'onsite', 'unspecified'];
const VALID_DELIVERY_MODES = ['chat', 'gmail', 'local'];

const DEFAULT_CLUSTER_STYLE = {
  emoji: '🔹',
  accentColor: '#2563eb',
  headingColor: '#1e40af',
  badgeBg: '#dbeafe',
  badgeColor: '#1e40af'
};

// ═══════════════════════════════════════════════════════════════════════════════
// SAFE PATTERN COMPILER
// ═══════════════════════════════════════════════════════════════════════════════

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isRegexLike(raw) {
  return /\\|\(\?:|[()[\]|?^${}]/.test(raw);
}

/**
 * Compiles a string (regex or plain keyword) or RegExp into a RegExp with the given flags.
 * Throws a descriptive Error with `code = 'INVALID_REGEX'` when a regex pattern is invalid.
 */
function compilePattern(pattern, flags = 'i') {
  if (pattern instanceof RegExp) {
    return new RegExp(pattern.source, flags);
  }
  if (typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  if (isRegexLike(trimmed)) {
    try {
      return new RegExp(trimmed, flags);
    } catch (err) {
      const wrapped = new Error(`Invalid regex pattern "${trimmed}": ${err.message}`);
      wrapped.code = 'INVALID_REGEX';
      wrapped.pattern = trimmed;
      throw wrapped;
    }
  }
  const escaped = escapeRegex(trimmed);
  const startBoundary = /^[a-z0-9_]/i.test(trimmed) ? '(?:^|[^a-z0-9_])' : '';
  const endBoundary = /[a-z0-9_]$/i.test(trimmed) ? '(?:$|[^a-z0-9_])' : '';
  return new RegExp(`${startBoundary}${escaped}${endBoundary}`, flags);
}

function compilePatterns(patterns, flags = 'i') {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const p of patterns) {
    const compiled = compilePattern(p, flags);
    if (compiled) out.push(compiled);
  }
  return out;
}

function compileTermAlternation(terms) {
  if (!Array.isArray(terms) || terms.length === 0) return '';
  const parts = [];
  for (const raw of terms) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t) continue;
    if (isRegexLike(t)) {
      compilePattern(t, 'i'); // Validate syntax
      parts.push(`(?:${t})`);
    } else {
      parts.push(escapeRegex(t));
    }
  }
  return parts.join('|');
}

function matchesAny(regexList, text) {
  if (!regexList || regexList.length === 0) return false;
  const s = String(text ?? '');
  for (const re of regexList) {
    if (re.test(s)) return true;
  }
  return false;
}

function normalizeToken(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeCompatibility(str) {
  return String(str || '').normalize('NFKC');
}

function printHelpMessage() {
  console.log([
    'LinkedIn Job Finder — Portable Job & Recruiter Post Radar (Node.js 18+, 0 deps)',
    '',
    'Usage:',
    '  node skills/linkedin-search-job/scripts/job-radar.js [flags]',
    '',
    'Flags:',
    '  -h, --help                 Show this help message and exit (code 0)',
    '  --validate-profile         Validate profile.json, regex, limits, Node & Gmail CLI',
    '  --doctor                   Alias for --validate-profile',
    '  --print-post-queries       Print compact LinkedIn Posts search URLs (--json optional)',
    '  --posts-file <path>        Inject collected LinkedIn Posts JSON (fail-open)',
    '  --chat                     Force mail-style Markdown report in chat/stdout',
    '  --no-email                 Skip Gmail delivery and save local HTML/Markdown reports',
    '  --dry-run                  Simulate full pipeline without sending or updating state',
    '  --days <N>                 Override lookback window in days',
    '  --output-html <path>       Write HTML report copy to a custom path',
    '  --output-md <path>         Write Markdown report copy to a custom path',
    '  --to <email>               Temporarily override delivery.targetEmail',
    '  --cc <email>               Temporarily override delivery.ccEmail',
    '  --config <path>            Use an alternate Schema v2 profile JSON',
    '  --state-file <path>        Use an alternate seen_jobs state JSON'
  ].join('\n'));
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIG LOADER & VALIDATOR (SCHEMA V2)
// ═══════════════════════════════════════════════════════════════════════════════

function printMissingProfileMessage(configPath) {
  console.error('══════════════════════════════════════════════════════════════════');
  console.error('⚠️  PROFILE CONFIG NOT FOUND');
  console.error(`   Missing: ${configPath}`);
  console.error('');
  console.error('To configure your personalized job radar, either:');
  console.error('  1. Run the interactive /grill-me profile interview:');
  console.error(`     ${path.join(SKILL_DIR, 'references', 'profile-interview.md')}`);
  console.error('  2. Or copy the example template and customize it:');
  console.error(`     cp "${DEFAULT_EXAMPLE_FILE}" "${DEFAULT_CONFIG_FILE}"`);
  console.error('  3. Then validate with:');
  console.error('     node scripts/job-radar.js --validate-profile');
  console.error('══════════════════════════════════════════════════════════════════');
}

/**
 * Loads Schema v2 profile JSON from `configPath`.
 * Contract:
 *   - Throws Error with `code = 'PROFILE_MISSING'` if `configPath` does not exist.
 *   - Throws Error with `code = 'PROFILE_INVALID_JSON'` if JSON parsing fails.
 */
function loadProfileConfig(configPath = DEFAULT_CONFIG_FILE) {
  if (!configPath || !fs.existsSync(configPath)) {
    const err = new Error(
      `Profile config not found at "${configPath}". Run the /grill-me interview (references/profile-interview.md) or copy config/profile.example.json to config/profile.json.`
    );
    err.code = 'PROFILE_MISSING';
    err.configPath = configPath;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (parseErr) {
    const err = new Error(`Invalid JSON in profile config "${configPath}": ${parseErr.message}`);
    err.code = 'PROFILE_INVALID_JSON';
    err.configPath = configPath;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error(`Profile config "${configPath}" must be a JSON object.`);
    err.code = 'PROFILE_INVALID_JSON';
    err.configPath = configPath;
    throw err;
  }
  return parsed;
}

function isPlaceholderEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!s) return true;
  if (/(?:^|@)(?:example\.(?:com|org|net)|your-domain\.com|domain\.com)$/i.test(s)) return true;
  if (/^(?:you|your[-_.]?email|tu[-_.]?correo|tu[-_.]?email|placeholder|changeme|user|name)@/i.test(s)) return true;
  if (/test@test\./i.test(s)) return true;
  return false;
}

function countBooleanOperators(query) {
  const matches = String(query || '').match(/\b(AND|OR|NOT)\b/g);
  return matches ? matches.length : 0;
}

function validatePatternList(list, fieldPath, errors) {
  if (list === undefined || list === null) return;
  if (!Array.isArray(list)) {
    errors.push(`${fieldPath} must be an array of patterns.`);
    return;
  }
  list.forEach((pat, idx) => {
    if (typeof pat !== 'string' || !pat.trim()) {
      errors.push(`${fieldPath}[${idx}] must be a non-empty string.`);
      return;
    }
    try {
      compilePattern(pat, 'i');
    } catch (err) {
      errors.push(`${fieldPath}[${idx}] invalid regex: ${err.message}`);
    }
  });
}

/**
 * Validates a Schema v2 profile config object without throwing.
 * Returns `{ valid: boolean, errors: string[], warnings: string[] }`.
 */
function validateProfileConfig(config) {
  const errors = [];
  const warnings = [];

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, errors: ['Config must be a valid JSON object.'], warnings };
  }

  // schemaVersion
  if (config.schemaVersion !== 2) {
    errors.push(`schemaVersion must be 2 (got ${JSON.stringify(config.schemaVersion)}).`);
  }

  // candidate
  const cand = config.candidate || {};
  if (typeof cand.name !== 'string' || !cand.name.trim()) {
    errors.push('candidate.name is required and must be a non-empty string.');
  }
  if (typeof cand.role !== 'string' || !cand.role.trim()) {
    errors.push('candidate.role is required and must be a non-empty string.');
  }

  // delivery
  const delivery = config.delivery || {};
  const deliveryMode = String(delivery.mode || 'chat').toLowerCase();
  if (!VALID_DELIVERY_MODES.includes(deliveryMode)) {
    errors.push(`delivery.mode must be one of ${VALID_DELIVERY_MODES.join(', ')} (got "${delivery.mode}").`);
  }
  if (deliveryMode === 'gmail') {
    const target = String(delivery.targetEmail || '').trim();
    if (!target) {
      errors.push('delivery.targetEmail is required when delivery.mode is "gmail".');
    } else if (!sanitizeMailto(target)) {
      errors.push(`delivery.targetEmail is not a valid email address: "${target}".`);
    } else if (isPlaceholderEmail(target)) {
      errors.push(`delivery.targetEmail looks like a placeholder ("${target}"). Set a real recipient email.`);
    }
  } else if (delivery.targetEmail && String(delivery.targetEmail).trim()) {
    const target = String(delivery.targetEmail).trim();
    if (!isPlaceholderEmail(target) && !sanitizeMailto(target)) {
      errors.push(`delivery.targetEmail is not a valid email address: "${target}".`);
    }
  }
  if (delivery.ccEmail && !sanitizeMailto(delivery.ccEmail)) {
    errors.push(`delivery.ccEmail is not a valid email address: "${delivery.ccEmail}".`);
  }

  // search.jobQueries
  const search = config.search || {};
  const jobQueries = search.jobQueries;
  if (!Array.isArray(jobQueries) || jobQueries.length === 0) {
    errors.push('search.jobQueries must be a non-empty array.');
  } else {
    if (jobQueries.length > 12) {
      warnings.push(`search.jobQueries has ${jobQueries.length} queries (> 12 may trigger HTTP 429 rate limits).`);
    }
    jobQueries.forEach((jq, idx) => {
      if (!jq || typeof jq !== 'object') {
        errors.push(`search.jobQueries[${idx}] must be an object.`);
        return;
      }
      if (typeof jq.q !== 'string' || !jq.q.trim()) {
        errors.push(`search.jobQueries[${idx}].q must be a non-empty string.`);
      }
      if (typeof jq.loc !== 'string' || !jq.loc.trim()) {
        errors.push(`search.jobQueries[${idx}].loc must be a non-empty string.`);
      }
    });
  }

  // search.postQueries
  const postQueries = search.postQueries;
  if (postQueries !== undefined) {
    if (!Array.isArray(postQueries)) {
      errors.push('search.postQueries must be an array.');
    } else {
      if (postQueries.length > 3) {
        warnings.push(`search.postQueries has ${postQueries.length} queries (> 3 increases account/rate-limit risk in browser search).`);
      }
      postQueries.forEach((pq, idx) => {
        if (!pq || typeof pq !== 'object') {
          errors.push(`search.postQueries[${idx}] must be an object.`);
          return;
        }
        if (typeof pq.id !== 'string' || !pq.id.trim()) {
          errors.push(`search.postQueries[${idx}].id must be a non-empty string.`);
        }
        if (typeof pq.query !== 'string' || !pq.query.trim()) {
          errors.push(`search.postQueries[${idx}].query must be a non-empty string.`);
          return;
        }
        const opCount = countBooleanOperators(pq.query);
        if (opCount > 5) {
          errors.push(`search.postQueries[${idx}] ("${pq.id}") has ${opCount} boolean operators (max 5; LinkedIn Content Search drops complex nested queries).`);
        }
        if (pq.query.length > 120) {
          errors.push(`search.postQueries[${idx}] ("${pq.id}") is ${pq.query.length} chars (max 120; keep post queries compact).`);
        }
      });
    }
  }

  // filters.role
  const filters = config.filters || {};
  const roleCfg = filters.role || {};
  validatePatternList(roleCfg.includeTitlePatterns, 'filters.role.includeTitlePatterns', errors);
  validatePatternList(roleCfg.excludeTitlePatterns, 'filters.role.excludeTitlePatterns', errors);
  validatePatternList(roleCfg.postRolePatterns, 'filters.role.postRolePatterns', errors);
  validatePatternList(roleCfg.postExcludePatterns, 'filters.role.postExcludePatterns', errors);
  validatePatternList(roleCfg.postMultidisciplineStripPatterns, 'filters.role.postMultidisciplineStripPatterns', errors);
  validatePatternList(roleCfg.postTitleLinePatterns, 'filters.role.postTitleLinePatterns', errors);
  if (roleCfg.postTitleFallbackRegex) {
    try {
      compilePattern(roleCfg.postTitleFallbackRegex, 'i');
    } catch (err) {
      errors.push(`filters.role.postTitleFallbackRegex invalid regex: ${err.message}`);
    }
  }
  if (Array.isArray(roleCfg.includeTitleContextPairs)) {
    roleCfg.includeTitleContextPairs.forEach((pair, idx) => {
      if (!pair || typeof pair !== 'object') {
        errors.push(`filters.role.includeTitleContextPairs[${idx}] must be an object.`);
        return;
      }
      try {
        compilePattern(pair.primary, 'i');
      } catch (err) {
        errors.push(`filters.role.includeTitleContextPairs[${idx}].primary invalid regex: ${err.message}`);
      }
      try {
        compilePattern(pair.context, 'i');
      } catch (err) {
        errors.push(`filters.role.includeTitleContextPairs[${idx}].context invalid regex: ${err.message}`);
      }
    });
  } else if (roleCfg.includeTitleContextPairs !== undefined) {
    errors.push('filters.role.includeTitleContextPairs must be an array.');
  }

  // filters.seniority
  const senCfg = filters.seniority || {};
  if (!Array.isArray(senCfg.clusters) || senCfg.clusters.length === 0) {
    errors.push('filters.seniority.clusters must be a non-empty array.');
  } else {
    const ids = new Set();
    senCfg.clusters.forEach((cl, idx) => {
      if (!cl || typeof cl !== 'object') {
        errors.push(`filters.seniority.clusters[${idx}] must be an object.`);
        return;
      }
      if (typeof cl.id !== 'string' || !cl.id.trim()) {
        errors.push(`filters.seniority.clusters[${idx}].id must be a non-empty string.`);
      } else if (ids.has(cl.id)) {
        errors.push(`Duplicate cluster id "${cl.id}" in filters.seniority.clusters.`);
      } else {
        ids.add(cl.id);
      }
      validatePatternList(cl.titlePatterns, `filters.seniority.clusters[${idx}].titlePatterns`, errors);
      validatePatternList(cl.seniorityFieldPatterns, `filters.seniority.clusters[${idx}].seniorityFieldPatterns`, errors);
    });
    if (senCfg.defaultCluster && !ids.has(senCfg.defaultCluster)) {
      warnings.push(`filters.seniority.defaultCluster "${senCfg.defaultCluster}" does not match any cluster id.`);
    }
  }

  // filters.modality
  const modCfg = filters.modality || {};
  if (modCfg.allowed !== undefined) {
    if (!Array.isArray(modCfg.allowed) || modCfg.allowed.length === 0) {
      errors.push('filters.modality.allowed must be a non-empty array.');
    } else {
      for (const m of modCfg.allowed) {
        if (!VALID_MODALITIES.includes(String(m).toLowerCase())) {
          errors.push(`Invalid modality "${m}" in filters.modality.allowed (valid: ${VALID_MODALITIES.join(', ')}).`);
        }
      }
    }
  }

  // filters.location
  const locCfg = filters.location || {};
  validatePatternList(locCfg.countryPatterns, 'filters.location.countryPatterns', errors);
  validatePatternList(locCfg.localRegionPatterns, 'filters.location.localRegionPatterns', errors);
  validatePatternList(locCfg.localTeamIndicators, 'filters.location.localTeamIndicators', errors);
  validatePatternList(locCfg.excludedLocationTerms, 'filters.location.excludedLocationTerms', errors);
  validatePatternList(locCfg.foreignRestrictionPatterns, 'filters.location.foreignRestrictionPatterns', errors);
  if (Array.isArray(locCfg.remoteAllowedRegions)) {
    locCfg.remoteAllowedRegions.forEach((reg, idx) => {
      if (!reg || typeof reg !== 'object') {
        errors.push(`filters.location.remoteAllowedRegions[${idx}] must be an object.`);
        return;
      }
      validatePatternList(reg.patterns, `filters.location.remoteAllowedRegions[${idx}].patterns`, errors);
    });
  }

  // filters.languages
  const langCfg = filters.languages || {};
  const engPolicy = langCfg.englishPolicy || 'any';
  if (!VALID_ENGLISH_POLICIES.includes(engPolicy)) {
    errors.push(`filters.languages.englishPolicy must be one of ${VALID_ENGLISH_POLICIES.join(', ')} (got "${engPolicy}").`);
  }

  // filters.employment
  const empCfg = filters.employment || {};
  validatePatternList(empCfg.excludedCompanies, 'filters.employment.excludedCompanies', errors);

  // matching
  const matching = config.matching || {};
  if (Array.isArray(matching.strengths)) {
    matching.strengths.forEach((item, idx) => {
      validatePatternList(item?.patterns, `matching.strengths[${idx}].patterns`, errors);
    });
  }
  if (Array.isArray(matching.gaps)) {
    matching.gaps.forEach((item, idx) => {
      validatePatternList(item?.patterns, `matching.gaps[${idx}].patterns`, errors);
      validatePatternList(item?.unlessPatterns, `matching.gaps[${idx}].unlessPatterns`, errors);
    });
  }
  if (Array.isArray(matching.extraRequirements)) {
    matching.extraRequirements.forEach((item, idx) => {
      validatePatternList(item?.patterns, `matching.extraRequirements[${idx}].patterns`, errors);
    });
  }

  return { valid: errors.length === 0, errors, warnings };
}

function runValidateProfileCli(configPath) {
  console.log('══════════════════════════════════════════════════════════════════');
  console.log('🩺 PROFILE & ENVIRONMENT VALIDATION');
  console.log(`   Config: ${configPath}`);
  console.log('══════════════════════════════════════════════════════════════════');

  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  const errors = [];
  const warnings = [];

  if (Number.isNaN(nodeMajor) || nodeMajor < 18) {
    errors.push(`Node.js >= 18 required (detected ${process.version}).`);
  } else {
    console.log(`✔ Node.js: ${process.version}`);
  }

  const gmailAvail = isGmailCliAvailable();
  console.log(`${gmailAvail ? '✔' : 'ℹ️'} Gmail CLI: ${gmailAvail ? 'available in PATH' : 'not found (will save local HTML reports)'}`);

  let config;
  try {
    config = loadProfileConfig(configPath);
  } catch (err) {
    errors.push(err.message);
    console.error(`\n❌ Validation FAILED (${errors.length} error(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    if (err.code === 'PROFILE_MISSING') {
      console.error('\nTip: Run the /grill-me interview (references/profile-interview.md) or copy config/profile.example.json to config/profile.json.');
    }
    return { valid: false, errors, warnings, nodeVersion: process.version, gmailAvailable: gmailAvail };
  }

  const result = validateProfileConfig(config);
  errors.push(...result.errors);
  warnings.push(...result.warnings);

  if (config.delivery?.mode === 'gmail' && !gmailAvail) {
    warnings.push('delivery.mode is "gmail" but `gmail` CLI is not in PATH (reports will fall back to local HTML).');
  }

  const jobCount = Array.isArray(config.search?.jobQueries) ? config.search.jobQueries.length : 0;
  const postCount = Array.isArray(config.search?.postQueries) ? config.search.postQueries.length : 0;
  const clusterCount = Array.isArray(config.filters?.seniority?.clusters) ? config.filters.seniority.clusters.length : 0;
  console.log(`✔ Profile: ${config.candidate?.name || '(missing)'} — ${config.candidate?.role || '(missing)'}`);
  console.log(`✔ Schema: v${config.schemaVersion} | Clusters: ${clusterCount} | Job queries: ${jobCount} | Post queries: ${postCount}`);

  if (warnings.length > 0) {
    console.log(`\n⚠️  Warnings (${warnings.length}):`);
    for (const w of warnings) console.log(`  - ${w}`);
  }

  if (errors.length > 0) {
    console.error(`\n❌ Validation FAILED (${errors.length} error(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    return { valid: false, errors, warnings, nodeVersion: process.version, gmailAvailable: gmailAvail };
  }

  console.log('\n✅ Profile validation PASSED (0 errors).');
  return { valid: true, errors, warnings, nodeVersion: process.version, gmailAvailable: gmailAvail };
}

// ═══════════════════════════════════════════════════════════════════════════════
// BUILT-IN GMAIL CLI ADAPTER (OFFICIAL ANTIGRAVITY PLUGIN)
// ═══════════════════════════════════════════════════════════════════════════════

function quoteWinArg(arg) {
  const s = String(arg ?? '').replace(/"/g, "'").replace(/%/g, '%%');
  if (s === '' || /[ \t&|<>^()]/.test(s)) return `"${s}"`;
  return s;
}

function isGmailCliAvailable() {
  try {
    const res = process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', '"gmail --version"'], { windowsVerbatimArguments: true, encoding: 'utf8', timeout: 8000 })
      : spawnSync('gmail', ['--version'], { encoding: 'utf8', timeout: 8000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

function execGmailCli(args) {
  return new Promise((resolve, reject) => {
    const child = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', `"gmail ${args.map(quoteWinArg).join(' ')}"`], { windowsVerbatimArguments: true })
      : spawn('gmail', args);
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', c => outChunks.push(Buffer.from(c)));
    child.stderr.on('data', c => errChunks.push(Buffer.from(c)));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        const err = new Error([stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || `gmail CLI exited with code ${code}`);
        err.code = code;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

function parseIdResponse(rawText, parsedJson) {
  if (parsedJson && typeof parsedJson === 'object') {
    const id =
      parsedJson.id ||
      parsedJson.messageId ||
      parsedJson.message_id ||
      parsedJson.MessageId ||
      parsedJson.draftId ||
      parsedJson.draft_id ||
      parsedJson.message?.id ||
      parsedJson.message?.messageId ||
      parsedJson.data?.id ||
      '';
    const threadId =
      parsedJson.threadId ||
      parsedJson.thread_id ||
      parsedJson.ThreadId ||
      parsedJson.message?.threadId ||
      parsedJson.message?.thread_id ||
      '';
    if (id) return { ...parsedJson, id: String(id), threadId: String(threadId || '') };
  }
  const text = String(rawText || '');
  const idMatch =
    text.match(/\b(?:ID|messageId|message_id|draftId|draft_id)\s*[:=]\s*([A-Za-z0-9_-]+)/i) ||
    text.match(/"(?:id|messageId|message_id|draftId|draft_id)"\s*:\s*"([^"]+)"/i);
  const threadMatch =
    text.match(/\b(?:threadId|thread_id)\s*[:=]\s*([A-Za-z0-9_-]+)/i) ||
    text.match(/"(?:threadId|thread_id)"\s*:\s*"([^"]+)"/i);
  return {
    id: idMatch ? idMatch[1] : '',
    threadId: threadMatch ? threadMatch[1] : ''
  };
}

async function runGmailMutate(subcommand, { to, cc = '', subject, body, isHtml = true }) {
  const ext = isHtml ? 'html' : 'txt';
  const tmpPath = path.join(os.tmpdir(), `linkedin-radar-body-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
  fs.writeFileSync(tmpPath, String(body ?? ''), 'utf8');
  try {
    const args = ['mutate', subcommand, '--to', to, '--subject', subject, '--body-file', tmpPath, '--json'];
    if (cc) args.push('--cc', cc);
    if (isHtml) args.push('--html', '--default-style', '');
    const out = await execGmailCli(args);
    let parsed = null;
    try {
      parsed = out && out.trim() ? JSON.parse(out.trim()) : null;
    } catch {
      parsed = null;
    }
    return parseIdResponse(out, parsed);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
  }
}

async function sendViaGmailCli(opts) {
  return runGmailMutate('send', opts);
}

async function createDraftViaGmailCli(opts) {
  return runGmailMutate('create-draft', opts);
}

// ═══════════════════════════════════════════════════════════════════════════════
// GENERAL UTILITIES & HTML SECURITY
// ═══════════════════════════════════════════════════════════════════════════════

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\/[^\s<>"']+$/i.test(trimmed)) return '';
  return trimmed;
}

function sanitizeMailto(email) {
  if (!email || typeof email !== 'string') return '';
  const trimmed = email.trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) return '';
  return trimmed;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function unescapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return '';
}

function buildAcceptLanguage(locale) {
  const clean = String(locale || 'en-US').trim();
  const baseLang = clean.split(/[-_]/)[0].toLowerCase() || 'en';
  if (baseLang === 'en') return `${clean},en;q=0.9`;
  return `${clean},${baseLang};q=0.9,en;q=0.8`;
}

function getReportLang(config) {
  return String(config?.report?.language || 'es').toLowerCase() === 'en' ? 'en' : 'es';
}

function getClustersConfig(config) {
  const clusters = config?.filters?.seniority?.clusters;
  if (Array.isArray(clusters) && clusters.length > 0) return clusters;
  return [{ id: 'default', label: 'Roles', shortLabel: 'Roles', ...DEFAULT_CLUSTER_STYLE }];
}

function getDefaultClusterId(config) {
  const senCfg = config?.filters?.seniority || {};
  if (senCfg.defaultCluster) return senCfg.defaultCluster;
  const clusters = getClustersConfig(config);
  return clusters[0].id;
}

function isExcludedCluster(clusterId, config) {
  const excluded = config?.filters?.seniority?.excludeClusters;
  if (!Array.isArray(excluded) || excluded.length === 0) return false;
  return excluded.includes(clusterId);
}

// ═══════════════════════════════════════════════════════════════════════════════
// PERSISTENCE SCHEMA V2 (BACKWARD COMPATIBLE)
// ═══════════════════════════════════════════════════════════════════════════════

function purgeExpiredRejectedCache(rejectedCache, nowMs = Date.now()) {
  const clean = {};
  if (!rejectedCache || typeof rejectedCache !== 'object') return clean;
  for (const [id, entry] of Object.entries(rejectedCache)) {
    if (!entry || typeof entry !== 'object') continue;
    const expMs = Date.parse(entry.expiresAt || '');
    if (!Number.isNaN(expMs) && expMs > nowMs) {
      clean[id] = entry;
    }
  }
  return clean;
}

function normalizeSeenStore(rawData, nowMs = Date.now()) {
  if (!rawData) return { schemaVersion: 2, jobs: {}, posts: {}, rejectedCache: {} };
  if (Array.isArray(rawData)) {
    const jobs = {};
    rawData.forEach(id => { jobs[id] = { id, seenAt: new Date(nowMs).toISOString() }; });
    return { schemaVersion: 2, jobs, posts: {}, rejectedCache: {} };
  }
  if (typeof rawData === 'object' && rawData.schemaVersion === 2 && rawData.jobs && typeof rawData.jobs === 'object') {
    return {
      schemaVersion: 2,
      jobs: { ...rawData.jobs },
      posts: rawData.posts && typeof rawData.posts === 'object' ? { ...rawData.posts } : {},
      rejectedCache: purgeExpiredRejectedCache(rawData.rejectedCache, nowMs)
    };
  }
  return {
    schemaVersion: 2,
    jobs: typeof rawData === 'object' ? { ...rawData } : {},
    posts: {},
    rejectedCache: {}
  };
}

function loadSeenStore(filePath = DEFAULT_STATE_FILE, nowMs = Date.now()) {
  if (filePath && fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return normalizeSeenStore(data, nowMs);
    } catch (e) {
      console.warn(`[Warning] Could not read ${filePath}: ${e.message}`);
    }
  }
  return { schemaVersion: 2, jobs: {}, posts: {}, rejectedCache: {} };
}

function saveSeenStore(store, filePath = DEFAULT_STATE_FILE, nowMs = Date.now()) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const normalized = normalizeSeenStore(store, nowMs);
    fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2), 'utf8');
  } catch (e) {
    console.error(`[Error] Could not save ${filePath}: ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DATA-DRIVEN ROLE, SENIORITY, EMPLOYMENT, LANGUAGE & LOCATION FILTERS
// ═══════════════════════════════════════════════════════════════════════════════

function isRelevantRole(title, config = {}) {
  const t = String(title || '').toLowerCase();
  const roleCfg = config?.filters?.role || {};

  const excludePatterns = compilePatterns(roleCfg.excludeTitlePatterns, 'i');
  if (matchesAny(excludePatterns, t)) return false;

  const includePatterns = compilePatterns(roleCfg.includeTitlePatterns, 'i');
  if (matchesAny(includePatterns, t)) return true;

  const pairs = Array.isArray(roleCfg.includeTitleContextPairs) ? roleCfg.includeTitleContextPairs : [];
  for (const pair of pairs) {
    if (!pair || !pair.primary || !pair.context) continue;
    const primaryRe = compilePattern(pair.primary, 'i');
    const contextRe = compilePattern(pair.context, 'i');
    if (primaryRe && contextRe && primaryRe.test(t) && contextRe.test(t)) return true;
  }
  return false;
}

function stripCompanyTenurePhrases(text) {
  return String(text || '').replace(
    /\b(?:empresa|compa[ñn][ií]a|consultora|organizaci[oó]n|trayectoria|mercado|company|organization|business|history|founded|liderando)[^.\n]{0,40}\d+\s*\+?\s*(?:a[ñn]os?|years?)\b/gi,
    ' '
  );
}

function classifyCluster(title, defaultCluster, descText = '', seniorityLevel = '', config = {}) {
  const t = String(title || '').toLowerCase();
  const clusters = getClustersConfig(config);
  const fallback = defaultCluster || getDefaultClusterId(config);

  // 1. Dynamic titlePatterns per cluster
  for (const cl of clusters) {
    const titlePats = compilePatterns(cl.titlePatterns, 'i');
    if (matchesAny(titlePats, t)) return cl.id;
  }

  // 2. Years-of-experience thresholds (supports singular año/year)
  const desc = stripCompanyTenurePhrases(descText || '');
  const expMatch =
    desc.match(/\b(\d+)\s*(?:\+|o\s+m[aá]s|\s*(?:a|-|to)\s*\d+)?\s*(?:a[ñn]os?|years?)\s+(?:de\s+experiencia|of\s+(?:proven\s+|hands-on\s+|relevant\s+)?experience)/i) ||
    desc.match(/\b(?:experiencia\s+(?:m[ií]nima\s+)?de|at\s+least)\s+(\d+)\s*(?:\+|o\s+m[aá]s)?\s*(?:a[ñn]os?|years?)/i);
  if (expMatch) {
    const years = parseInt(expMatch[1], 10);
    if (!Number.isNaN(years)) {
      for (const cl of clusters) {
        const hasMin = typeof cl.minYears === 'number';
        const hasMax = typeof cl.maxYears === 'number';
        if (!hasMin && !hasMax) continue;
        const okMin = !hasMin || years >= cl.minYears;
        const okMax = !hasMax || years <= cl.maxYears;
        if (okMin && okMax) return cl.id;
      }
    }
  }

  // 3. LinkedIn seniorityLevel field patterns
  const sen = String(seniorityLevel || '').toLowerCase();
  if (sen) {
    for (const cl of clusters) {
      const senPats = compilePatterns(cl.seniorityFieldPatterns, 'i');
      if (matchesAny(senPats, sen)) return cl.id;
    }
  }

  return fallback;
}

function isFreelanceOrGig(title, company, descText, employmentType, config = {}) {
  const empCfg = config?.filters?.employment || {};
  const isEn = getReportLang(config) === 'en';
  const tit = String(title || '');
  const comp = String(company || '');
  const desc = String(descText || '');
  const emp = String(employmentType || '');

  // Always enforce explicit excludedCompanies blocklist
  const excludedCompanyPats = compilePatterns(empCfg.excludedCompanies, 'i');
  if (matchesAny(excludedCompanyPats, comp)) {
    return {
      isFreelance: true,
      isExcludedCompany: true,
      reason: isEn ? 'Excluded company / platform' : 'Empresa o plataforma excluida'
    };
  }

  if (empCfg.excludeFreelance === false) {
    return { isFreelance: false, reason: null };
  }

  const allowFT = empCfg.allowFreelanceFullTime !== false;
  const hasFullTimeSignal = /\b(full[\s-]?time|jornada\s+completa|tiempo\s+completo|relaci[oó]n\s+de\s+dependencia|permanent\s+role)\b/i.test(desc);

  if (/\b(freelance|freelancer|por\s+hora|hourly|part[\s-]?time|ai\s+(?:red\s+team|chatbot)\s+tester|ai\s+trainer|prompt\s+evaluator|data\s+annotator|crowd\s*tester)\b/i.test(tit)) {
    return { isFreelance: true, reason: isEn ? 'Freelance / gig role in title' : 'Rol freelance / gig en título' };
  }
  if (/\b(hourly\s+contract|contrato\s+por\s+hora|pago\s+por\s+hora|task[\s-]?based\s+assignments?|set\s+your\s+own\s+hours|work\s+on\s+your\s+own\s+schedule|10[\s–-]40\s+hours?\/week|flexible\s+contract\s+role|no\s+technical\s+background(?:\s+or\s+prior\s+ai\s+experience)?\s+required|no\s+ai\s+background\s+required)\b/i.test(desc)) {
    return { isFreelance: true, reason: isEn ? 'Hourly / gig contract in description' : 'Contrato freelance/por horas en descripción' };
  }
  if (/\b(freelance|freelancer)\b/i.test(desc) && !(allowFT && hasFullTimeSignal)) {
    return { isFreelance: true, reason: isEn ? 'Freelance contract in description' : 'Contrato freelance/por horas en descripción' };
  }
  if (/\b(contrato\s+por\s+obra|freelance|temporal|temporary)\b/i.test(emp) && !(allowFT && hasFullTimeSignal)) {
    return { isFreelance: true, reason: isEn ? `Employment type: ${emp}` : `Tipo de empleo: ${emp}` };
  }
  return { isFreelance: false, reason: null };
}

function detectPostingLanguage(text) {
  if (!text || text.length < 80) return 'es';
  const esWords = (text.match(/\b(de|la|el|en|y|para|con|los|las|del|experiencia|equipo|pruebas|calidad|desarrollo|puesto|requisitos)\b/gi) || []).length;
  const enWords = (text.match(/\b(the|and|with|for|you|will|our|team|experience|work|skills|testing|quality|role|requirements|strong|looking)\b/gi) || []).length;
  return (enWords >= 6 && enWords > esWords * 1.5) ? 'en' : 'es';
}

function isOptionalContext(text, matchIndex, matchLength = 0) {
  const beforeImmediate = text.slice(Math.max(0, matchIndex - 90), matchIndex);
  const afterImmediate = text.slice(matchIndex + matchLength, matchIndex + matchLength + 60);
  if (/\b(deseable|desirable|nice\s+to\s+have|plus|a\s+plus|opcional|optional|preferible|preferred|valoramos|valorable|no\s+excluyente|not\s+required)\b/i.test(`${beforeImmediate} ${afterImmediate}`)) {
    return true;
  }
  const lookback = text.slice(Math.max(0, matchIndex - 350), matchIndex);
  const optHeaderRegex = /\b(nice\s+to\s+have|deseables?|valorables?|bonus|plus|opcional(?:es)?|preferibles?|sumar[aá]\s+puntos)\b/gi;
  const reqHeaderRegex = /\b(requisitos\s+excluyentes|must\s+have|required\s+skills|excluyentes?|requirements|what\s+you\s+bring|requisitos\s+m[ií]nimos)\b/gi;
  let lastOpt = -1;
  let m;
  while ((m = optHeaderRegex.exec(lookback)) !== null) lastOpt = m.index;
  let lastReq = -1;
  while ((m = reqHeaderRegex.exec(lookback)) !== null) lastReq = m.index;
  return lastOpt !== -1 && lastOpt > lastReq;
}

function isBilingualBoilerplate(text, matchIndex, matchLength) {
  const before = text.slice(Math.max(0, matchIndex - 28), matchIndex);
  const after = text.slice(matchIndex + matchLength, matchIndex + matchLength + 28);
  const surrounding = `${before}__${after}`;
  return /(?:equipo|ambiente|entorno|cultura|team|environment|workplace)\s+__/i.test(surrounding) ||
         /__\s+(?:team|environment|workplace|culture)\b/i.test(surrounding);
}

function analyzeEnglishRequirement(descText, title, config = {}) {
  const langCfg = config?.filters?.languages || {};
  const policy = VALID_ENGLISH_POLICIES.includes(langCfg.englishPolicy) ? langCfg.englishPolicy : 'any';
  const isEn = getReportLang(config) === 'en';
  const nativeLabel = langCfg.nativeLanguageLabel || (isEn ? 'Local language (no English required)' : 'Español (Sin inglés requerido)');
  const text = `${title || ''}\n${descText || ''}`;

  const rejectOnAdv = policy === 'reject_advanced' || policy === 'reject_intermediate_and_above';
  const rejectOnInter = policy === 'reject_intermediate_and_above';
  const rejectOnNone = policy === 'required_only';

  const interAdvPattern = /\b(ingl[eé]s\s*(?:nivel\s*)?(?:intermedio\s*(?:o|\/|-|a)\s*avanzado|b2\+?)|(?:intermediate\s*(?:or|\/|-|to)\s*advanced|upper[\s-]?intermediate)\s+english|english\s*(?:level\s*)?(?::|–|-)?\s*(?:intermediate\s*(?:or|\/|-|to)\s*advanced|upper[\s-]?intermediate|b2\+?))\b/i;
  const interAdvMatch = interAdvPattern.exec(text);
  if (interAdvMatch) {
    return {
      level: 'intermediate_advanced',
      label: isEn ? '🇬🇧 English: Intermediate/Advanced' : '🇬🇧 Inglés: Intermedio/Avanzado',
      badgeBg: rejectOnInter ? '#fee2e2' : '#fef3c7',
      badgeColor: rejectOnInter ? '#991b1b' : '#92400e',
      shouldReject: rejectOnInter,
      evidence: interAdvMatch[0]
    };
  }

  let hasOptionalEnglish = false;
  const advancedPatterns = [
    /\b(ingl[eé]s\s*(?:es\s*)?(?:nivel\s*)?(?:avanzado|biling[uü]e|fluido|nativo|c1\+?|c2))\b/i,
    /\b((?:advanced|fluent|native|high)\s+(?:level\s+of\s+|proficiency\s+in\s+)?english)\b/i,
    /\b(english\s*(?:level\s*)?(?::|–|-)?\s*(?:advanced|fluent|native|c1\+?|c2|proficiency))\b/i,
    /\b(advanced\s+english\s+proficiency|proficiency\s+in\s+english|fluency\s+in\s+(?:spoken\s+and\s+written\s+)?english|fluidez\s+en\s+ingl[eé]s)\b/i,
    /\b(must\s+be\s+fluent\s+in\s+english)\b/i,
    /\b(c1\+?|c2)\s*(?:level|nivel)?\s*(?:in\s+|de\s+)?(?:english|ingl[eé]s)\b/i,
    /\b(bilingual|biling[uü]e)\b/i,
    /\b(full\s+professional\s+proficiency|professional\s+working\s+proficiency\s+in\s+english)\b/i,
    /\b((?:excellent|strong)\s+(?:written\s+(?:and\s+(?:verbal|oral)\s+)?)?(?:communication\s+skills\s+in\s+)?english)\b/i,
    /\b(submit\s+your\s+(?:cv|resume)\s+in\s+english|enviar\s+cv\s+en\s+ingl[eé]s)\b/i
  ];
  for (const pat of advancedPatterns) {
    const globalPat = new RegExp(pat.source, 'gi');
    let m;
    while ((m = globalPat.exec(text)) !== null) {
      if (/\b(bilingual|biling[uü]e)\b/i.test(m[0]) && isBilingualBoilerplate(text, m.index, m[0].length)) continue;
      if (!isOptionalContext(text, m.index, m[0].length)) {
        return {
          level: 'advanced_mandatory',
          label: rejectOnAdv
            ? (isEn ? '⛔ Advanced English (Mandatory)' : '⛔ Inglés Avanzado (Obligatorio)')
            : (isEn ? '🇬🇧 English: Advanced' : '🇬🇧 Inglés: Avanzado'),
          badgeBg: rejectOnAdv ? '#fee2e2' : '#fef3c7',
          badgeColor: rejectOnAdv ? '#991b1b' : '#92400e',
          shouldReject: rejectOnAdv,
          evidence: m[0]
        };
      }
      hasOptionalEnglish = true;
    }
  }

  const intermediatePatterns = [
    /\b(ingl[eé]s\s*(?:nivel\s*)?(?:intermedio|conversacional|b1|b2)|(?:intermediate|conversational)\s+english|english\s*(?:level\s*)?(?::|–|-)?\s*(?:intermediate|conversational|b1|b2)|(?:b1|b2)\s*(?:level|nivel)?\s*(?:in\s+|de\s+)?(?:english|ingl[eé]s))\b/i,
    /\b(english\s+(?:written\s+and\s+(?:spoken|verbal)|spoken\s+and\s+written)|spok(?:en)?\s+and\s+written\s+english)\b/i
  ];
  for (const pat of intermediatePatterns) {
    const globalPat = new RegExp(pat.source, 'gi');
    let m;
    while ((m = globalPat.exec(text)) !== null) {
      if (!isOptionalContext(text, m.index, m[0].length)) {
        return {
          level: 'intermediate_mandatory',
          label: rejectOnInter
            ? (isEn ? '⛔ Intermediate English (Mandatory)' : '⛔ Inglés: Intermedio (Obligatorio)')
            : (isEn ? '🇬🇧 English: Intermediate (Mandatory)' : '🇬🇧 Inglés: Intermedio (Obligatorio)'),
          badgeBg: rejectOnInter ? '#fee2e2' : '#dbeafe',
          badgeColor: rejectOnInter ? '#991b1b' : '#1e40af',
          shouldReject: rejectOnInter,
          evidence: m[0]
        };
      }
      hasOptionalEnglish = true;
    }
  }

  const techMatch = /\b(ingl[eé]s\s*(?:t[eé]cnico|b[aá]sico|lectura|comprensi[oó]n|deseable)|technical\s+english|basic\s+english|reading\s+english)\b/i.exec(text);
  if (techMatch || hasOptionalEnglish) {
    return {
      level: 'technical_optional',
      label: isEn ? '🇬🇧 English: Technical / Optional' : '🇬🇧 Inglés: Técnico / Deseable',
      badgeBg: rejectOnNone ? '#fee2e2' : '#e0f2fe',
      badgeColor: rejectOnNone ? '#991b1b' : '#0369a1',
      shouldReject: rejectOnNone,
      evidence: techMatch ? techMatch[0] : (isEn ? 'Optional / nice to have' : 'Opcional / deseable')
    };
  }
  if (detectPostingLanguage(descText || '') === 'en') {
    return {
      level: 'english_posting',
      label: isEn ? '🌐 Posting in English' : '⚠️ Aviso en inglés (nivel no especificado)',
      badgeBg: langCfg.flagEnglishPosting === false ? '#e0f2fe' : '#ffedd5',
      badgeColor: langCfg.flagEnglishPosting === false ? '#0369a1' : '#9a3412',
      shouldReject: false,
      evidence: isEn ? 'English description' : 'Descripción en inglés'
    };
  }
  return {
    level: 'native_none',
    label: nativeLabel,
    badgeBg: rejectOnNone ? '#fee2e2' : '#dcfce7',
    badgeColor: rejectOnNone ? '#991b1b' : '#166534',
    shouldReject: rejectOnNone,
    evidence: null
  };
}

function hasPositiveRemoteMatch(text) {
  const remoteRegex = /\b(100%\s*remoto|full(?:y)?\s*remote|totalmente\s*remoto|trabajo\s*remoto|modalidad\s*remota|remote\s*work|location\s*:\s*(?:[\w\s]+\s*\()?\s*remote|\(remote\)|teletrabajo|work\s+from\s+anywhere|from\s+anywhere|desde\s+cualquier\s+(?:lugar|punto)\s+de(?:l\s+pa[ií]s|\s+\w+)|home\s+office\s+100%|remoto|remote)\b/gi;
  let m;
  while ((m = remoteRegex.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 10), m.index);
    if (!/\b(?:no|not|non)[\s-]+$/i.test(prefix)) return true;
  }
  return false;
}

function hasPositiveOnsiteMatch(text) {
  const onsiteRegex = /\b(100%\s*presencial|presencial|on[\s-]?site|onsite|in[\s-]?office)\b/gi;
  let m;
  while ((m = onsiteRegex.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 22), m.index);
    if (/\b(?:no|not|non|sin)\s+(?:es\s+)?$/i.test(prefix)) continue;
    if (/\b(?:eventos?|onboarding|reuniones?|encuentros?|after\s+office|workshops?|jornadas?|capacitaci[oó]n|meetings?|offsites?)\s+(?:\w+\s+)?$/i.test(prefix)) continue;
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    if (/^\s+ocasional(?:es)?\b/i.test(after)) continue;
    return true;
  }
  return false;
}

function analyzeLocationAndModality(location, descText, title, options = {}, config = {}) {
  const isTelecommute = Boolean(options.isTelecommute);
  const isPost = Boolean(options.isPost);
  const isEn = getReportLang(config) === 'en';
  const locCfg = config?.filters?.location || {};
  const modCfg = config?.filters?.modality || {};
  const allowedModalities = Array.isArray(modCfg.allowed) && modCfg.allowed.length > 0
    ? modCfg.allowed.map(m => String(m).toLowerCase())
    : VALID_MODALITIES;
  const allowUnspecifiedInCountry = locCfg.allowUnspecifiedModalityInCountry !== false;

  const loc = normalizeCompatibility(location || '').toLowerCase();
  const desc = normalizeCompatibility(descText || '').toLowerCase();
  const tit = normalizeCompatibility(title || '').toLowerCase();
  const combined = `${tit} ${loc} ${desc}`;

  const remoteOrOptionalHybridRegex = /\b((?:100%\s*)?remoto\s*(?:o|\/|\()\s*h[ií]brido\s+opcional|remote\s*(?:or|\/|\()\s*hybrid\s+optional)\b/i;
  const mandatoryHybridRegex = /\b(?:\d+\s+d[ií]as?\s+presencial(?:es)?|veces?\s+por\s+semana\s+en\s+(?:la\s+)?oficina|esquema\s+h[ií]brido\s+obligatorio|\d+\s+days?\s+(?:a\s+week\s+)?in[\s-]?office)\b/i;
  const hybridRegex = /\b(h[ií]brid[oa]|hybrid|esquema\s+h[ií]brido|modalidad\s+h[ií]brida|d[ií]as?\s+presencial(?:es)?|veces?\s+por\s+semana\s+en\s+oficina|d[ií]as?\s+en\s+(?:la\s+)?oficina|days?\s+in[\s-]?office)\b/i;

  let modality = 'unspecified';
  let modalityLabel = isEn ? '❓ Modality unspecified' : '❓ Modalidad no especificada';
  if (remoteOrOptionalHybridRegex.test(combined)) {
    modality = 'remote';
    modalityLabel = isEn ? '🏠 Remote' : '🏠 Remoto';
  } else if (isTelecommute && !mandatoryHybridRegex.test(combined)) {
    modality = 'remote';
    modalityLabel = isEn ? '🏠 Remote' : '🏠 Remoto';
  } else if (hybridRegex.test(combined)) {
    modality = 'hybrid';
    modalityLabel = isEn ? '🏢 Hybrid' : '🏢 Híbrido';
  } else if (hasPositiveRemoteMatch(combined)) {
    modality = 'remote';
    modalityLabel = isEn ? '🏠 Remote' : '🏠 Remoto';
  } else if (hasPositiveOnsiteMatch(combined)) {
    modality = 'onsite';
    modalityLabel = isEn ? '📍 On-site' : '📍 Presencial';
  }

  const countryName = String(locCfg.country || '').trim();
  const countryFlag = String(locCfg.countryFlag || '').trim();
  const countryOriginId = normalizeToken(countryName) || 'country';
  const countryLabel = `${countryFlag ? `${countryFlag} ` : ''}${countryName || (isEn ? 'Target country' : 'País objetivo')}`.trim();
  const localLabel = locCfg.localLabel || countryLabel;

  const countryPatterns = compilePatterns(locCfg.countryPatterns, 'i');
  const localRegionPatterns = compilePatterns(locCfg.localRegionPatterns, 'i');
  const localTeamPatterns = compilePatterns(locCfg.localTeamIndicators, 'i');
  const foreignRestrictionPatterns = compilePatterns(locCfg.foreignRestrictionPatterns, 'i');
  const remoteRegions = (Array.isArray(locCfg.remoteAllowedRegions) ? locCfg.remoteAllowedRegions : []).map(r => ({
    id: r.id || 'remote_region',
    label: r.label || r.id || 'Remote',
    patterns: compilePatterns(r.patterns, 'i')
  }));

  const excludedAlt = compileTermAlternation(locCfg.excludedLocationTerms);

  const hasLocalRegion = matchesAny(localRegionPatterns, combined);
  const hasLocalRegionInDesc = matchesAny(localRegionPatterns, desc);
  const cardHasLocalRegion = matchesAny(localRegionPatterns, loc);
  const cardHasCountry = matchesAny(countryPatterns, loc) || cardHasLocalRegion;
  const hasCountry = matchesAny(countryPatterns, combined) || hasLocalRegion;

  // Modality gate
  if (!allowedModalities.includes(modality)) {
    const reasonMap = {
      onsite: isEn ? 'On-site modality excluded' : 'Modalidad 100% presencial',
      hybrid: isEn ? 'Hybrid modality excluded' : 'Modalidad híbrida excluida',
      remote: isEn ? 'Remote modality excluded' : 'Modalidad remota excluida',
      unspecified: isEn ? 'Unspecified modality excluded' : 'Modalidad no especificada excluida'
    };
    return { valid: false, rejectReason: reasonMap[modality] || 'Modality excluded', modality, modalityLabel, origin: countryOriginId, originLabel: countryLabel };
  }

  // Explicit location header check for posts (e.g., "Location: Dubai, UAE", "Ubicación: CABA", "Nơi làm việc: HCM")
  if (isPost) {
    const rawDescNorm = normalizeCompatibility(descText || '');
    const locHeaderRe = /(?:^|\n)\s*(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s•\-–—]*)(?:location|ubicaci[oó]n|work\s+location|lugar\s+de\s+trabajo|nơi\s+làm\s+việc)\s*[:\-–—]\s*([^\n]{2,90})/iu;
    const locHeaderMatch = locHeaderRe.exec(rawDescNorm);
    if (locHeaderMatch) {
      const headerVal = locHeaderMatch[1].trim();
      const headerMatchesAllowed =
        matchesAny(countryPatterns, headerVal) ||
        matchesAny(localRegionPatterns, headerVal) ||
        remoteRegions.some(r => matchesAny(r.patterns, headerVal)) ||
        /^(?:100%\s*)?(?:remote|remoto|anywhere|global|worldwide|work\s+from\s+home|wfh)(?:\s*[/(\-–—].*)?$/i.test(headerVal);
      if (!headerMatchesAllowed) {
        return {
          valid: false,
          rejectReason: isEn ? `Post location outside target region (${headerVal})` : `Ubicación del post fuera de la región permitida (${headerVal})`,
          modality,
          modalityLabel,
          origin: 'other',
          originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
        };
      }
    }
  }

  if (modality === 'remote') {
    const matchesAllowedRemoteRegion = remoteRegions.some(r => matchesAny(r.patterns, desc));
    if (matchesAny(foreignRestrictionPatterns, desc) && !hasCountry && !matchesAllowedRemoteRegion) {
      return {
        valid: false,
        rejectReason: isEn ? 'Remote restricted outside allowed regions' : 'Remoto restringido fuera de regiones permitidas',
        modality,
        modalityLabel,
        origin: 'foreign',
        originLabel: isEn ? '🌍 Outside allowed region' : '🌍 Fuera de región permitida'
      };
    }

    const isLocalTeam = matchesAny(localTeamPatterns, desc);
    const matchedRegions = remoteRegions.filter(r => matchesAny(r.patterns, desc));
    const globalRegion = matchedRegions.find(r => String(r.id).toLowerCase() === 'global');

    if (isPost && !hasCountry && matchedRegions.length === 0) {
      if (excludedAlt) {
        const postExcludedRe = new RegExp(`(?:^|[^a-z0-9_])(?:${excludedAlt})(?:$|[^a-z0-9_])`, 'i');
        if (postExcludedRe.test(desc)) {
          return {
            valid: false,
            rejectReason: isEn ? 'Remote post scoped to excluded location' : 'Post remoto acotado a ubicación excluida',
            modality,
            modalityLabel,
            origin: 'other',
            originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
          };
        }
      }
      return {
        valid: true,
        rejectReason: null,
        modality,
        modalityLabel,
        origin: 'remote_unconfirmed',
        originLabel: isEn ? '🌎 Remote (region TBD)' : '🌎 Remoto (región a confirmar)'
      };
    }

    let origin = countryOriginId;
    let originLabel = hasLocalRegion ? localLabel : countryLabel;

    if (globalRegion && !isLocalTeam) {
      origin = globalRegion.id;
      originLabel = globalRegion.label;
    } else if (matchedRegions.length > 0 && !isLocalTeam) {
      origin = matchedRegions[0].id;
      originLabel = matchedRegions[0].label;
    } else if (hasCountry) {
      origin = countryOriginId;
      originLabel = hasLocalRegion ? localLabel : countryLabel;
    } else if (matchedRegions.length > 0) {
      origin = matchedRegions[0].id;
      originLabel = matchedRegions[0].label;
    } else if (remoteRegions.length > 0) {
      origin = remoteRegions[0].id;
      originLabel = remoteRegions[0].label;
    }

    return { valid: true, rejectReason: null, modality, modalityLabel, origin, originLabel };
  }

  // Hybrid / On-site / Unspecified
  if (modality === 'unspecified' && !allowUnspecifiedInCountry) {
    return {
      valid: false,
      rejectReason: isEn ? 'Unspecified modality not allowed' : 'Modalidad no especificada no permitida',
      modality,
      modalityLabel,
      origin: 'other',
      originLabel: isEn ? '📍 Unconfirmed modality' : '📍 Modalidad sin confirmar'
    };
  }

  if (excludedAlt) {
    const cardHasOtherLoc = new RegExp(`\\b(?:${excludedAlt})\\b`, 'i').test(loc);
    if (cardHasOtherLoc && !cardHasLocalRegion) {
      return {
        valid: false,
        rejectReason: modality === 'hybrid'
          ? (isEn ? `Hybrid outside ${localLabel}` : `Híbrido fuera de ${countryName || 'zona permitida'}`)
          : (isEn ? `Location outside ${localLabel}` : `Ubicación fuera de ${countryName || 'zona permitida'}`),
        modality,
        modalityLabel,
        origin: 'other',
        originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
      };
    }

    const strictOtherLocInDescRegex = new RegExp(
      `\\b(residir|radicar|radicarse|lugar\\s+de\\s+trabajo\\s*(?::|–|-)?|sede\\s+del\\s+puesto\\s*(?::|–|-)?|based\\s+in|work\\s+location\\s*(?::|–|-)?)\\s+(?:en\\s+|de\\s+)?(?:la\\s+ciudad\\s+de\\s+)?(?:${excludedAlt})\\b`,
      'i'
    );
    const broaderOtherLocInDescRegex = new RegExp(
      `\\b(presencial|h[ií]brido|hibrido|hybrid|onsite|on-site|in-office|oficinas?|offices?|residir|radicar|radicarse|lugar\\s+de\\s+trabajo\\s*(?::|–|-)?|ubicaci[oó]n\\s*(?::|–|-)?|location\\s*(?::|–|-)?|sede)\\s+(?:en\\s+|de\\s+|in\\s+)?(?:la\\s+ciudad\\s+de\\s+)?(?:${excludedAlt})\\b`,
      'i'
    );
    const descLocConflict = cardHasCountry ? strictOtherLocInDescRegex.test(desc) : broaderOtherLocInDescRegex.test(desc);

    if ((descLocConflict || matchesAny(foreignRestrictionPatterns, desc)) && !hasLocalRegionInDesc) {
      return {
        valid: false,
        rejectReason: modality === 'hybrid'
          ? (isEn ? `Hybrid outside ${localLabel}` : `Híbrido fuera de ${countryName || 'zona permitida'}`)
          : (isEn ? `Location outside ${localLabel}` : `Ubicación fuera de ${countryName || 'zona permitida'}`),
        modality,
        modalityLabel,
        origin: 'other',
        originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
      };
    }
  } else if (matchesAny(foreignRestrictionPatterns, desc) && !hasLocalRegionInDesc) {
    return {
      valid: false,
      rejectReason: isEn ? 'Location restricted to another country' : 'Ubicación restringida a otro país',
      modality,
      modalityLabel,
      origin: 'other',
      originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
    };
  }

  if (!hasCountry) {
    if (isPost) {
      const matchedRegions = remoteRegions.filter(r => matchesAny(r.patterns, desc));
      if (modality === 'unspecified' && matchedRegions.length > 0 && allowedModalities.includes('remote')) {
        if (!matchesAny(foreignRestrictionPatterns, desc)) {
          return {
            valid: true,
            rejectReason: null,
            modality: 'remote',
            modalityLabel: isEn ? '🏠 Remote' : '🏠 Remoto',
            origin: matchedRegions[0].id,
            originLabel: matchedRegions[0].label
          };
        }
      }
      if (modality === 'hybrid' || modality === 'onsite') {
        return {
          valid: false,
          rejectReason: isEn ? 'Hybrid/on-site post outside target country' : 'Post híbrido/presencial fuera del país objetivo',
          modality,
          modalityLabel,
          origin: 'other',
          originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
        };
      }
      if (excludedAlt) {
        const postOtherLocRegex = new RegExp(
          `\\b(?:en|in|para|desde|located\\s+in|based\\s+in|ubicad[oa]\\s+en)\\s+(?:la\\s+ciudad\\s+de\\s+)?(?:${excludedAlt})\\b|#(?:${excludedAlt})\\b`,
          'i'
        );
        if (postOtherLocRegex.test(desc) && !hasLocalRegionInDesc) {
          return {
            valid: false,
            rejectReason: isEn ? `Location outside ${localLabel}` : `Ubicación fuera de ${countryName || 'zona permitida'}`,
            modality,
            modalityLabel,
            origin: 'other',
            originLabel: isEn ? '📍 Other location' : '📍 Otra ubicación'
          };
        }
      }
      if (getReportLang(config) === 'es' && detectPostingLanguage(desc) === 'en') {
        return {
          valid: false,
          rejectReason: 'unconfirmed_foreign_post',
          modality,
          modalityLabel,
          origin: 'other',
          originLabel: '📍 Sin confirmación regional'
        };
      }
      return {
        valid: true,
        rejectReason: null,
        modality,
        modalityLabel: modality === 'unspecified' ? (isEn ? '❓ Modality TBD' : '❓ Modalidad a confirmar') : modalityLabel,
        origin: 'unconfirmed',
        originLabel: isEn ? '🌎 Location TBD (Post)' : '🌎 Ubicación a confirmar (Post)'
      };
    }
    return {
      valid: false,
      rejectReason: isEn ? `No confirmation of ${countryName || 'target country'}` : `Sin confirmación de ${countryName || 'país objetivo'}`,
      modality,
      modalityLabel,
      origin: 'other',
      originLabel: isEn ? '📍 Location unconfirmed' : '📍 Sin confirmación local'
    };
  }

  return {
    valid: true,
    rejectReason: null,
    modality,
    modalityLabel: isPost && modality === 'unspecified' ? (isEn ? '❓ Modality TBD' : '❓ Modalidad a confirmar') : modalityLabel,
    origin: countryOriginId,
    originLabel: hasLocalRegion ? localLabel : countryLabel
  };
}

function buildRequirementsCatalog(config = {}) {
  const matching = config?.matching || {};
  const catalog = [];
  const seenLabels = new Set();

  const addItems = (items) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || !item.label || seenLabels.has(item.label)) continue;
      const compiled = compilePatterns(item.patterns, 'i');
      if (compiled.length === 0) continue;
      seenLabels.add(item.label);
      catalog.push({ label: item.label, patterns: compiled });
    }
  };

  addItems(matching.strengths);
  addItems(matching.gaps);
  addItems(matching.extraRequirements);
  return catalog;
}

function extractKeyRequirements(descText, config = {}) {
  const text = String(descText || '').toLowerCase();
  const reqs = [];
  const catalog = buildRequirementsCatalog(config);

  for (const item of catalog) {
    if (matchesAny(item.patterns, text)) reqs.push(item.label);
  }

  if (reqs.length === 0) {
    const defaults = config?.matching?.defaultRequirements;
    if (Array.isArray(defaults) && defaults.length > 0) {
      return defaults.slice(0, 5);
    }
    return [];
  }
  return reqs.slice(0, 5);
}

function analyzeMatchAndGaps(descText, title, englishLevel = '', config = {}) {
  const text = String(descText || '').toLowerCase();
  const matching = config?.matching || {};
  const isEn = getReportLang(config) === 'en';

  const strengthsList = [];
  for (const item of (Array.isArray(matching.strengths) ? matching.strengths : [])) {
    if (!item || !item.message) continue;
    const pats = compilePatterns(item.patterns, 'i');
    if (matchesAny(pats, text)) strengthsList.push(item.message);
  }
  if (strengthsList.length === 0) {
    strengthsList.push(
      matching.defaultStrengthMessage ||
      (isEn ? 'Strong baseline aligned with your profile.' : 'Base sólida alineada con tu perfil.')
    );
  }

  const gapsList = [];
  for (const item of (Array.isArray(matching.gaps) ? matching.gaps : [])) {
    if (!item || !item.message) continue;
    const pats = compilePatterns(item.patterns, 'i');
    if (!matchesAny(pats, text)) continue;
    const unlessPats = compilePatterns(item.unlessPatterns, 'i');
    if (unlessPats.length > 0 && matchesAny(unlessPats, text)) continue;
    gapsList.push(item.message);
  }

  const flagEnglish = config?.filters?.languages?.flagEnglishPosting !== false;
  if (
    flagEnglish &&
    (englishLevel === 'intermediate_advanced' || englishLevel === 'english_posting') &&
    matching.englishWarningGapMessage
  ) {
    gapsList.push(matching.englishWarningGapMessage);
  }

  if (gapsList.length === 0) {
    gapsList.push(
      matching.defaultGapMessage ||
      (isEn ? 'Strong technical fit with your current stack.' : '¡Fit técnico óptimo! Tu stack cubre las herramientas solicitadas.')
    );
  }

  return {
    strengths: strengthsList.slice(0, 2).join('<br>• '),
    gaps: gapsList.slice(0, 2).join('<br>• ')
  };
}

function normalizeSignaturePart(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function cleanTitleForSignature(title) {
  return String(title || '')
    .replace(/\|\s*REF#?\s*\S+/gi, ' ')
    .replace(/\bREF#?\s*\d+\b/gi, ' ')
    .replace(/\bIRC\d+\b/gi, ' ')
    .replace(/\bID\s*#?\d+\b/gi, ' ')
    .replace(/\b\d{1,2}\s*a\s*\d{1,2}\s*hs?\b/gi, ' ')
    .replace(/\b(?:remote\s+work|trabajo\s+remoto|100%\s*remoto|remoto|remote|h[ií]brido|hybrid)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildJobSignature(company, title) {
  return `${normalizeSignaturePart(company)}::${normalizeSignaturePart(cleanTitleForSignature(title))}`;
}

function buildTextHash(text) {
  const normalized = normalizeSignaturePart(
    String(text || '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
      .replace(/#\S+/g, ' ')
  ).slice(0, 160);
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

// ═══════════════════════════════════════════════════════════════════════════════
// FETCH LINKEDIN GUEST API (JOBS + JSON-LD + RETRIES)
// ═══════════════════════════════════════════════════════════════════════════════

function parseJsonLdJobPosting(html) {
  const scripts = [...String(html || '').matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of scripts) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && item['@type'] === 'JobPosting') {
          const isTelecommute = String(item.jobLocationType || '').toUpperCase() === 'TELECOMMUTE';
          const empType = Array.isArray(item.employmentType) ? item.employmentType.join(', ') : (item.employmentType || '');
          let applicantLocations = [];
          if (item.applicantLocationRequirements) {
            const arr = Array.isArray(item.applicantLocationRequirements) ? item.applicantLocationRequirements : [item.applicantLocationRequirements];
            applicantLocations = arr.map(x => (typeof x === 'string' ? x : x?.name || '')).filter(Boolean);
          }
          return { isTelecommute, employmentType: String(empType || ''), applicantLocations };
        }
      }
    } catch {
      // Ignore invalid JSON-LD
    }
  }
  return { isTelecommute: false, employmentType: '', applicantLocations: [] };
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return 0;
  const seconds = parseInt(String(headerValue).trim(), 10);
  return !Number.isNaN(seconds) && seconds > 0 ? Math.min(seconds * 1000, 15000) : 0;
}

async function fetchSearchPage(url, acceptLanguage = 'en-US,en;q=0.9', maxAttempts = 3) {
  let lastStatus = 0;
  let saw429 = false;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': acceptLanguage } });
      lastStatus = res.status;
      if (res.status === 429) saw429 = true;
      if (res.status === 429 || res.status >= 500) {
        if (attempt < maxAttempts) {
          const retryAfter = parseRetryAfterMs(res.headers && res.headers.get ? res.headers.get('retry-after') : '');
          await sleep(retryAfter || (1500 * attempt + Math.floor(Math.random() * 400)));
          continue;
        }
        return { ok: false, status: res.status, html: '', saw429, error: `HTTP ${res.status}` };
      }
      if (!res.ok) return { ok: false, status: res.status, html: '', saw429, error: `HTTP ${res.status}` };
      return { ok: true, status: res.status, html: await res.text(), saw429, error: null };
    } catch (err) {
      lastError = err.message;
      if (attempt < maxAttempts) {
        await sleep(1500 * attempt + Math.floor(Math.random() * 400));
        continue;
      }
    }
  }
  return { ok: false, status: lastStatus, html: '', saw429, error: lastError || `HTTP ${lastStatus}` };
}

async function fetchJobDetail(jobId, acceptLanguage = 'en-US,en;q=0.9') {
  const detailUrl = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`;
  const maxAttempts = 4;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(detailUrl, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': acceptLanguage, 'Accept': 'text/html,application/xhtml+xml' }
      });
      lastStatus = res.status;
      if (res.status === 429 || res.status >= 500) {
        if (attempt < maxAttempts) {
          const retryAfter = parseRetryAfterMs(res.headers && res.headers.get ? res.headers.get('retry-after') : '');
          await sleep(retryAfter || (1500 * attempt + Math.floor(Math.random() * 400)));
          continue;
        }
        return { ok: false, status: res.status, descText: '', detailLocation: '', seniorityLevel: '', employmentType: '', isTelecommute: false, applicantLocations: [] };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, descText: '', detailLocation: '', seniorityLevel: '', employmentType: '', isTelecommute: false, applicantLocations: [] };
      }
      const html = await res.text();
      const jsonLd = parseJsonLdJobPosting(html);
      const descMatch = html.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/i);
      const descText = descMatch ? unescapeHtml(descMatch[1].replace(/<[^>]+>/g, ' ')) : '';

      let detailLocation = '';
      for (const m of html.matchAll(/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/gi)) {
        const candidate = unescapeHtml(m[1].replace(/<[^>]+>/g, ' '));
        if (candidate && !/\b(applicants?|postulantes?|solicitudes?|hace|ago)\b/i.test(candidate)) {
          detailLocation = candidate;
          break;
        }
      }

      let seniorityLevel = '';
      let employmentType = '';
      for (const m of html.matchAll(/description__job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>[\s\S]*?description__job-criteria-text[^>]*>([\s\S]*?)<\/span>/gi)) {
        const header = unescapeHtml(m[1].replace(/<[^>]+>/g, ' ')).toLowerCase();
        const value = unescapeHtml(m[2].replace(/<[^>]+>/g, ' '));
        if (/nivel de antig[uü]edad|seniority level/i.test(header)) seniorityLevel = value;
        else if (/tipo de empleo|employment type/i.test(header)) employmentType = value;
      }

      return {
        ok: Boolean(descText),
        status: res.status,
        descText,
        detailLocation,
        seniorityLevel,
        employmentType: employmentType || jsonLd.employmentType,
        isTelecommute: jsonLd.isTelecommute,
        applicantLocations: jsonLd.applicantLocations
      };
    } catch {
      if (attempt < maxAttempts) {
        await sleep(1500 * attempt + Math.floor(Math.random() * 400));
        continue;
      }
    }
  }
  return { ok: false, status: lastStatus, descText: '', detailLocation: '', seniorityLevel: '', employmentType: '', isTelecommute: false, applicantLocations: [] };
}

// ═══════════════════════════════════════════════════════════════════════════════
// LINKEDIN POSTS CHANNEL (/search/results/content/)
// ═══════════════════════════════════════════════════════════════════════════════

function buildLinkedInPostSearchUrls(daysBack = 1, postQueries = []) {
  const datePosted = daysBack > 3 ? '"past-week"' : '"past-24h"';
  const sortBy = '"date_posted"';
  return (Array.isArray(postQueries) ? postQueries : []).map(item => ({
    id: item.id,
    label: item.label,
    query: item.query,
    url: `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(item.query)}&datePosted=${encodeURIComponent(datePosted)}&sortBy=${encodeURIComponent(sortBy)}&origin=FACETED_SEARCH`
  }));
}

function extractActivityDigits(rawId) {
  if (!rawId) return '';
  const m = String(rawId).match(/(\d{15,22})/);
  return m ? m[1] : '';
}

function decodeLinkedInActivityTimestamp(activityId, nowMs = Date.now()) {
  const digits = extractActivityDigits(activityId);
  if (!digits) return null;
  try {
    const ms = Number(BigInt(digits) >> 22n);
    if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1) || ms > nowMs + 86400000) return null;
    return ms;
  } catch {
    return null;
  }
}

function parseRelativeAgeHours(text) {
  const s = String(text || '').toLowerCase().trim();
  if (!s) return null;
  if (/\b(ahora|just now|now)\b/.test(s)) return 0;
  const patterns = [
    { re: /(\d+)\s*(?:m|min|mins|minuto|minutos|minute|minutes)\b/, mult: 1 / 60 },
    { re: /(\d+)\s*(?:h|hr|hrs|hora|horas|hour|hours)\b/, mult: 1 },
    { re: /(\d+)\s*(?:d|d[ií]a|d[ií]as|day|days)\b/, mult: 24 },
    { re: /(\d+)\s*(?:w|sem|semana|semanas|week|weeks)\b/, mult: 24 * 7 },
    { re: /(\d+)\s*(?:mo|mes|meses|month|months)\b/, mult: 24 * 30 }
  ];
  for (const p of patterns) {
    const m = s.match(p.re);
    if (m) return parseInt(m[1], 10) * p.mult;
  }
  return null;
}

function normalizeAtsUrlForDedup(rawUrl) {
  const clean = sanitizeHttpUrl(rawUrl);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|trk|ref|source|gh_src|fbclid)/i.test(key)) u.searchParams.delete(key);
    }
    return u.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return clean.toLowerCase();
  }
}

function isAtsOrJobUrl(rawUrl) {
  return /\b(greenhouse\.io|lever\.co|myworkdayjobs\.com|ashbyhq\.com|hiringroom\.com|workable\.com|bamboohr\.com|smartrecruiters\.com|forms\.gle|docs\.google\.com\/forms|typeform\.com|linkedin\.com\/jobs\/view\/|computrabajo|bumeran|zonajobs|getonbrd)\b/i.test(rawUrl || '');
}

function extractPostContacts(post) {
  const textRaw = String(post?.text || '');
  const deobfuscated = textRaw
    .replace(/\s*\[(?:at|arroba)\]\s*/gi, '@')
    .replace(/\s*\((?:at|arroba)\)\s*/gi, '@')
    .replace(/\s*\[dot\]\s*/gi, '.')
    .replace(/\s*\(dot\)\s*/gi, '.');

  const emailSet = new Set();
  for (const c of [...(Array.isArray(post?.emails) ? post.emails : []), ...(deobfuscated.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [])]) {
    const clean = sanitizeMailto(c);
    if (clean) emailSet.add(clean);
  }

  const urlSet = new Set();
  for (const c of [...(Array.isArray(post?.urls) ? post.urls : []), ...(textRaw.match(/https?:\/\/[^\s<>"')]+/gi) || [])]) {
    const safe = sanitizeHttpUrl(String(c || '').replace(/[.,;!?]+$/, ''));
    if (safe) urlSet.add(safe);
  }

  const jobIdSet = new Set();
  for (const rawJobId of (Array.isArray(post?.linkedJobIds) ? post.linkedJobIds : [])) {
    const m = String(rawJobId || '').match(/\d{8,}/);
    if (m) jobIdSet.add(m[0]);
  }
  for (const u of urlSet) {
    const m1 = u.match(/linkedin\.com\/jobs\/view\/(?:[^/?#\s]*?-)?(\d{8,})/i);
    if (m1) jobIdSet.add(m1[1]);
    const m2 = u.match(/[?&]currentJobId=(\d{8,})/i);
    if (m2) jobIdSet.add(m2[1]);
  }

  const urls = [...urlSet];
  return { emails: [...emailSet], urls, atsUrls: urls.filter(isAtsOrJobUrl), linkedJobIds: [...jobIdSet] };
}

function buildLocationOnlyRegex(config = {}) {
  const locCfg = config?.filters?.location || {};
  const terms = ['remote', 'remoto', 'h[ií]brido', 'hybrid', 'full[\\s-]?time', 'part[\\s-]?time'];
  for (const pat of (locCfg.countryPatterns || [])) {
    if (typeof pat === 'string' && pat.trim()) terms.push(isRegexLike(pat) ? `(?:${pat})` : escapeRegex(pat.trim()));
  }
  if (locCfg.country) terms.push(escapeRegex(String(locCfg.country).trim()));
  for (const r of (locCfg.remoteAllowedRegions || [])) {
    for (const pat of (r?.patterns || [])) {
      if (typeof pat === 'string' && pat.trim()) terms.push(isRegexLike(pat) ? `(?:${pat})` : escapeRegex(pat.trim()));
    }
  }
  const union = terms.join('|');
  return new RegExp(`^(?:${union})(?:[\\s,/–\\-]+(?:${union}))*$`, 'i');
}

function hasForeignScriptOrMandatoryLanguage(normText, config = {}) {
  const s = String(normText || '');
  if (!s) return false;
  // Non-Latin scripts (Arabic, Cyrillic, Devanagari, CJK, Hangul, Thai)
  const nonLatinMatches = s.match(/[\u0600-\u06FF\u0400-\u04FF\u0900-\u097F\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0E00-\u0E7F]/g) || [];
  if (nonLatinMatches.length >= 6) return true;
  // Vietnamese-specific diacritics
  const viMatches = s.match(/[ăđơưệồữựịậếốớừảẳẵặẻẽẹỉỏổỗộủửữựỳỷỹỵ]/gi) || [];
  if (viMatches.length >= 4) return true;

  const profileLangContext = `${config?.filters?.languages?.nativeLanguageLabel || ''} ${config?.candidate?.role || ''}`.toLowerCase();
  const explicitLangRe = /\b(?:mandatory|required|excluyente|obligatorio)\s*[:\-–—]?\s*(arabic|vietnamese|mandarin|chinese|japanese|korean|russian|hindi|turkish|dutch|polish|german|french)\b|\b(arabic|vietnamese|mandarin|japanese|korean|russian|hindi)\s+(?:language\s+)?(?:testing|speaker|fluency|fluent|native|required|mandatory)\b/gi;
  let m;
  while ((m = explicitLangRe.exec(s)) !== null) {
    const lang = (m[1] || m[2] || '').toLowerCase();
    if (lang && !profileLangContext.includes(lang)) return true;
  }
  return false;
}

function inferPostTitle(text, config = {}) {
  const raw = normalizeCompatibility(text || '');
  const roleCfg = config?.filters?.role || {};
  const isEn = getReportLang(config) === 'en';
  const fallbackLabel = config?.report?.roleLabel || config?.candidate?.role || (isEn ? 'Role' : 'Oportunidad');
  const defaultTitle = isEn ? `${fallbackLabel} Opportunity (LinkedIn Post)` : `Oportunidad ${fallbackLabel} (Post LinkedIn)`;

  const linePatterns = compilePatterns(
    Array.isArray(roleCfg.postTitleLinePatterns) && roleCfg.postTitleLinePatterns.length > 0
      ? roleCfg.postTitleLinePatterns
      : roleCfg.includeTitlePatterns,
    'i'
  );
  const excludeTitlePats = compilePatterns(roleCfg.excludeTitlePatterns, 'i');
  const genericHeaderRe = /\b(?:opportunities|oportunidades|open\s+(?:roles?|positions?)|multiple\s+(?:roles?|positions?)|vacantes|b[uú]squedas?\s+activas?|we'?re\s+hiring|join\s+our\s+team)\b/i;

  const headerMatch = raw.match(/(?:we'?re\s+hiring|hiring|b[uú]squeda|vacante|estamos\s+buscando|looking\s+for)\s*[|:\-–—]\s*([^|\n.]{4,85})/i);
  if (headerMatch) {
    const candidate = headerMatch[1].replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s•\-–—]+/u, '').trim();
    const locOnlyRe = buildLocationOnlyRegex(config);
    if (candidate && !locOnlyRe.test(candidate) && (!genericHeaderRe.test(candidate) || matchesAny(linePatterns, candidate))) {
      return candidate;
    }
  }

  // Multi-vacancy numbered/bulleted role lines (e.g., "3. QA Automation Engineer")
  const allLines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (linePatterns.length > 0) {
    for (const line of allLines) {
      const m = line.match(/^(?:\d+[.)]\s*|[•\-–—🔹🔸✅👉🚀*]\s*)(.+)$/);
      if (!m) continue;
      const cleaned = m[1].replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s•\-–—]+/u, '').trim();
      if (cleaned.length < 4 || cleaned.length > 90 || cleaned.startsWith('#')) continue;
      const wordCount = cleaned.split(/\s+/).length;
      if (wordCount > 10 && cleaned.length > 70) continue;
      if (matchesAny(linePatterns, cleaned) && !matchesAny(excludeTitlePats, cleaned)) {
        return cleaned;
      }
    }

    for (const line of allLines.slice(0, 8)) {
      if (line.startsWith('#')) continue;
      if (matchesAny(linePatterns, line) && !matchesAny(excludeTitlePats, line) && line.length <= 110) {
        return line.replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s•\-–—]+/u, '').trim() || defaultTitle;
      }
    }
  }

  if (roleCfg.postTitleFallbackRegex) {
    const fallbackRe = compilePattern(roleCfg.postTitleFallbackRegex, 'i');
    const m = fallbackRe ? raw.match(fallbackRe) : null;
    if (m && m[0]) return m[1] ? m[1].replace(/\s+/g, ' ').trim() : m[0].replace(/\s+/g, ' ').trim();
  }

  return defaultTitle;
}

function isRelevantPostRole(text, config = {}) {
  const roleCfg = config?.filters?.role || {};
  let cleaned = normalizeCompatibility(text || '').toLowerCase();

  for (const pat of (roleCfg.postMultidisciplineStripPatterns || [])) {
    const re = compilePattern(pat, 'gi');
    if (re) cleaned = cleaned.replace(re, ' ');
  }

  const postRolePats = compilePatterns(
    Array.isArray(roleCfg.postRolePatterns) && roleCfg.postRolePatterns.length > 0
      ? roleCfg.postRolePatterns
      : roleCfg.includeTitlePatterns,
    'i'
  );
  if (!matchesAny(postRolePats, cleaned)) return false;

  const postExcludePats = compilePatterns(roleCfg.postExcludePatterns, 'i');
  if (matchesAny(postExcludePats, cleaned)) return false;

  return true;
}

function classifyLinkedInPost(post, options = {}, config = {}) {
  const daysBack = options.daysBack || 1;
  const nowMs = options.nowMs || Date.now();
  const windowHours = Math.max(daysBack * 24, 24);
  const text = String(post?.text || '').trim();
  const normText = normalizeCompatibility(text);
  const authorName = String(post?.authorName || 'Recruiter en LinkedIn').trim();
  const authorHeadline = String(post?.authorHeadline || '').trim();
  const normHeadline = normalizeCompatibility(authorHeadline);
  const isRepost = Boolean(post?.isRepost);
  const effectiveActivityId = extractActivityDigits(isRepost && post?.originalActivityId ? post.originalActivityId : post?.activityId);
  const contacts = extractPostContacts(post);

  if (!text || text.length < 25) return { status: 'DESCARTADA', reason: 'empty_text', score: 0, effectiveActivityId, contacts };

  let postedAtMs = decodeLinkedInActivityTimestamp(effectiveActivityId, nowMs);
  let ageHours = postedAtMs !== null ? (nowMs - postedAtMs) / 3600000 : null;
  if (ageHours === null) {
    ageHours = parseRelativeAgeHours(post?.postedRelative);
    if (ageHours !== null) postedAtMs = nowMs - ageHours * 3600000;
  }
  const maxAgeHours = isRepost ? 7 * 24 : Math.max(windowHours + 6, 48);
  if (ageHours !== null && ageHours > maxAgeHours) {
    return {
      status: 'DESCARTADA',
      reason: isRepost ? 'stale_repost' : 'out_of_window',
      score: 0,
      effectiveActivityId,
      postedAtIso: postedAtMs ? new Date(postedAtMs).toISOString() : null,
      contacts
    };
  }

  // Reject 1st-person job seekers while preserving recruiter #opentowork hashtag
  const explicitVacancySignal = /\b(vacante|enviar\s+(?:tu\s+)?cv|envi[aá]\s+(?:tu\s+)?cv|postulate|postularse|we\s+are\s+hiring|we'?re\s+hiring|estamos\s+contratando|estamos\s+buscando|buscamos|incorporamos|sumate\s+a\s+nuestro\s+equipo|apply\s+(?:now|here)|send\s+your\s+(?:cv|resume))\b/i.test(normText);
  const candidateFirstPersonRegex = /\b((?:estoy\s+)?en\s+b[uú]squeda\s+(?:laboral\s+)?activa|estoy\s+en\s+b[uú]squeda\s+de\s+(?:nuevas?\s+)?oportunidades?|(?:actualmente\s+)?(?:estoy\s+)?busc(?:o|ando)\s+(?:trabajo|empleo|mi\s+primera\s+oportunidad|oportunidades?\s+laborales?|nuevas?\s+oportunidades?|nuevo\s+rol|oportunidades?\s+como)|(?:comparto|compartirte|compartirles|les\s+dejo|te\s+comparta)\s+mi\s+cv|cv\s+actualizado\s+disponible\s+para\s+compartir|me\s+qued[eé]\s+sin\s+trabajo|si\s+(?:saben|sab[eé]s|conocen|conoc[eé]s)\s+de\s+alguna\s+(?:vacante|oportunidad|b[uú]squeda)|agradezco\s+(?:mucho\s+)?(?:si\s+comparten|que\s+compartan\s+mi\s+perfil)|(?:i['’]?m|i\s+am)\s+(?:currently\s+)?(?:open\s+to\s+work|actively\s+looking|seeking\s+(?:a\s+)?new\s+(?:role|opportunity|opportunities)|looking\s+for\s+(?:a\s+)?(?:new\s+)?(?:role|job|opportunity|opportunities))|roles?\s+i['’]?m\s+open\s+to|open\s+to\s+new\s+opportunities\s+as|(?:happy\s+to\s+share|share)\s+my\s+(?:cv|resume)|if\s+your\s+(?:organi[sz]ation|company|team)\s+is\s+hiring|immediate\s+joiner|available\s+to\s+join\s+from|looking\s+for\s+my\s+next\s+(?:role|challenge|opportunity))\b/i;
  const candidateHeadlineRegex = /\b(?:immediate\s+joiner|open\s+to\s+work|seeking\s+(?:new\s+)?(?:role|opportunities)|en\s+b[uú]squeda\s+activa)\b/i;
  if (candidateFirstPersonRegex.test(normText) || (candidateHeadlineRegex.test(normHeadline) && !explicitVacancySignal)) {
    return { status: 'DESCARTADA', reason: 'candidate_opentowork', score: 0, effectiveActivityId, contacts };
  }

  const promoNoiseRegex = /\b(webinar|masterclass|curso\s+gratis|bootcamp|taller\s+gratuito|egres[eé]\s+de|nuevo\s+certificado|sorteo|podcast|5\s+tips\s+para|roadmap|mi\s+opini[oó]n\s+sobre|c[oó]mo\s+pasar\s+una\s+entrevista)\b/i;
  if (promoNoiseRegex.test(normText) && !explicitVacancySignal) return { status: 'DESCARTADA', reason: 'promo_or_article', score: 0, effectiveActivityId, contacts };

  if (hasForeignScriptOrMandatoryLanguage(normText, config)) {
    return { status: 'DESCARTADA', reason: 'foreign_script_or_language', score: 0, effectiveActivityId, contacts };
  }

  if (!isRelevantPostRole(normText, config)) return { status: 'DESCARTADA', reason: 'role_mismatch', score: 0, effectiveActivityId, contacts };

  const inferredTitle = inferPostTitle(normText, config);
  if (isFreelanceOrGig(inferredTitle, normHeadline, normText, '', config).isFreelance) {
    return { status: 'DESCARTADA', reason: 'freelance_or_excluded', score: 0, effectiveActivityId, contacts };
  }
  const eng = analyzeEnglishRequirement(normText, '', config);
  if (eng.shouldReject) return { status: 'DESCARTADA', reason: 'language_policy', score: 0, effectiveActivityId, contacts };

  const locMod = analyzeLocationAndModality('', normText, '', { isPost: true }, config);
  if (!locMod.valid) return { status: 'DESCARTADA', reason: `location_modality:${locMod.rejectReason}`, score: 0, effectiveActivityId, contacts };

  const cluster = classifyCluster(inferredTitle, getDefaultClusterId(config), normText, '', config);
  if (isExcludedCluster(cluster, config)) {
    return { status: 'DESCARTADA', reason: `excluded_cluster:${cluster}`, score: 0, effectiveActivityId, contacts };
  }

  const employerPatterns = [
    /\bestamos\s+buscando\b/i, /\bbuscamos\b/i, /\bestamos\s+contratando\b/i, /\bwe\s+are\s+hiring\b/i,
    /\bwe'?re\s+hiring\b/i, /\bhiring\b/i, /\bsumate\s+a\b/i, /\bincorporamos\b/i,
    /\babrimos\s+b[uú]squeda\b/i, /\bvacante\s+abierta\b/i, /\bposici[oó]n\s+abierta\b/i,
    /\bb[uú]squeda\s+activa\s+de\b/i, /#busquedait\b/i, /#hiring\b/i
  ];
  let employerHits = 0;
  for (const pat of employerPatterns) if (pat.test(normText)) employerHits++;
  let score = Math.min(employerHits * 2, 4) + 2;

  const hasCtaPhrase = /\b(enviar\s+(?:tu\s+)?cv|envi[aá]\s+(?:tu\s+)?cv|mandame\s+(?:tu\s+)?cv|postulate|postularse|apply|mensaje\s+privado|por\s+dm|link\s+en\s+comentarios|send\s+(?:me\s+)?your\s+(?:cv|resume))\b/i.test(normText);
  const hasCta = contacts.emails.length > 0 || contacts.atsUrls.length > 0 || hasCtaPhrase;
  if (hasCta) score += 2;
  if (/\b(recruiter|talent|rrhh|hr|people|selector|hiring\s+manager|engineering\s+manager|tech\s+lead|lead|manager|cto)\b/i.test(normHeadline)) score += 1;

  const decision = (score >= 5 && (employerHits > 0 || hasCta)) ? 'CONFIRMADA' : (score >= 3 ? 'A_VALIDAR' : 'DESCARTADA');
  const keyReqs = extractKeyRequirements(normText, config);
  const { strengths, gaps } = analyzeMatchAndGaps(normText, inferredTitle, eng.level, config);
  const safePostUrl = sanitizeHttpUrl(post?.postUrl) || (effectiveActivityId ? `https://www.linkedin.com/feed/update/urn:li:activity:${effectiveActivityId}/` : '');
  const textHash = buildTextHash(normText);
  const persistenceKey = effectiveActivityId || (textHash ? `hash:${textHash}` : '');

  return {
    status: decision,
    reason: decision === 'DESCARTADA' ? 'insufficient_score' : null,
    score,
    effectiveActivityId,
    persistenceKey,
    postedAtIso: postedAtMs ? new Date(postedAtMs).toISOString() : null,
    ageHours,
    postUrl: safePostUrl,
    title: inferredTitle,
    authorName,
    authorHeadline,
    text,
    excerpt: text.length > 320 ? `${text.slice(0, 317).trim()}...` : text,
    emails: contacts.emails,
    atsUrls: contacts.atsUrls,
    linkedJobIds: contacts.linkedJobIds,
    cluster,
    origin: locMod.origin,
    originLabel: locMod.originLabel,
    modality: locMod.modality,
    modalityLabel: locMod.modalityLabel,
    englishLevel: eng.level,
    englishLabel: eng.label,
    englishBadgeBg: eng.badgeBg,
    englishBadgeColor: eng.badgeColor,
    keyReqs,
    strengths,
    gaps,
    textHash,
    matchedQuery: String(post?.matchedQuery || '')
  };
}

function processLinkedInPostsFile(postsFilePath, { seenStore, todayJobsById = new Map(), daysBack = 1, nowMs = Date.now(), config = {} } = {}) {
  const empty = (status, statusNote) => ({ status, statusNote: statusNote || '', confirmedPosts: [], enrichedCount: 0, inspected: 0, discarded: 0, toValidateCount: 0 });
  if (!postsFilePath) return empty('disabled', '');
  if (!fs.existsSync(postsFilePath)) return empty('missing_file', `File not found: ${postsFilePath}`);

  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(postsFilePath, 'utf8'));
  } catch (err) {
    return empty('error', `Invalid JSON in posts-file: ${err.message}`);
  }

  const fileStatus = String(payload?.status || 'ok').toLowerCase();
  if (fileStatus === 'paused_for_login' || fileStatus === 'error') {
    return empty(fileStatus, String(payload?.statusNote || ''));
  }

  const defaultClusterId = getDefaultClusterId(config);
  const rawPosts = Array.isArray(payload?.posts) ? payload.posts : [];
  const storePosts = seenStore?.posts || {};
  const storeJobs = seenStore?.jobs || {};
  const seenActivityIds = new Set(Object.keys(storePosts));
  const seenTextHashes = new Set();
  const seenEmailCluster = new Set();
  const seenAtsUrls = new Set();

  for (const [storeKey, p] of Object.entries(storePosts)) {
    if (!p) continue;
    if (storeKey.startsWith('hash:')) seenTextHashes.add(storeKey.slice(5));
    const ts = Date.parse(p.sentAt || '');
    const within14d = Number.isNaN(ts) || (nowMs - ts) <= SEEN_POST_DEDUP_TTL_MS;
    if (p.textHash) seenTextHashes.add(p.textHash);
    if (within14d) {
      for (const em of (Array.isArray(p.contactEmails) ? p.contactEmails : [])) seenEmailCluster.add(`${em}::${p.cluster || defaultClusterId}`);
      for (const au of (Array.isArray(p.atsUrls) ? p.atsUrls : [])) {
        const norm = normalizeAtsUrlForDedup(au);
        if (norm) seenAtsUrls.add(norm);
      }
    }
  }

  const confirmedPosts = [];
  let enrichedCount = 0;
  let discarded = 0;
  let toValidateCount = 0;

  for (const rawPost of rawPosts) {
    const contactsPreview = extractPostContacts(rawPost);
    const effectiveIdPreview = extractActivityDigits(rawPost?.isRepost && rawPost?.originalActivityId ? rawPost.originalActivityId : rawPost?.activityId);

    let enrichedToday = false;
    for (const jid of contactsPreview.linkedJobIds) {
      if (todayJobsById && todayJobsById.has(jid)) {
        const job = todayJobsById.get(jid);
        if (!job.recruiterPost) {
          job.recruiterPost = {
            authorName: String(rawPost?.authorName || 'Recruiter en LinkedIn').trim(),
            authorHeadline: String(rawPost?.authorHeadline || '').trim(),
            postUrl: sanitizeHttpUrl(rawPost?.postUrl) || (effectiveIdPreview ? `https://www.linkedin.com/feed/update/urn:li:activity:${effectiveIdPreview}/` : ''),
            emails: contactsPreview.emails
          };
          enrichedCount++;
        }
        enrichedToday = true;
        break;
      }
    }
    if (enrichedToday) continue;

    if (contactsPreview.linkedJobIds.some(jid => Boolean(storeJobs[jid]))) {
      discarded++;
      continue;
    }
    if (effectiveIdPreview && seenActivityIds.has(effectiveIdPreview)) {
      discarded++;
      continue;
    }

    const evaluated = classifyLinkedInPost(rawPost, { daysBack, nowMs }, config);
    if (evaluated.status === 'DESCARTADA') {
      discarded++;
      continue;
    }
    if (evaluated.status === 'A_VALIDAR') {
      toValidateCount++;
      console.log(`  🟡 [POST TO VALIDATE score=${evaluated.score}] ${evaluated.authorName} — ${evaluated.title}`);
      continue;
    }

    if (evaluated.textHash && seenTextHashes.has(evaluated.textHash)) {
      discarded++;
      continue;
    }
    const normAts = evaluated.atsUrls.map(normalizeAtsUrlForDedup).filter(Boolean);
    if (normAts.some(u => seenAtsUrls.has(u))) {
      discarded++;
      continue;
    }
    if (evaluated.emails.some(em => seenEmailCluster.has(`${em}::${evaluated.cluster}`))) {
      discarded++;
      continue;
    }

    if (evaluated.effectiveActivityId) seenActivityIds.add(evaluated.effectiveActivityId);
    if (evaluated.persistenceKey) seenActivityIds.add(evaluated.persistenceKey);
    if (evaluated.textHash) seenTextHashes.add(evaluated.textHash);
    normAts.forEach(u => seenAtsUrls.add(u));
    evaluated.emails.forEach(em => seenEmailCluster.add(`${em}::${evaluated.cluster}`));
    confirmedPosts.push(evaluated);
    console.log(`  📣 [POST CONFIRMED score=${evaluated.score}] ${evaluated.authorName} — ${evaluated.title} | ${evaluated.originLabel} | ${evaluated.modalityLabel}`);
  }

  return {
    status: fileStatus === 'partial' ? 'partial' : 'ok',
    statusNote: String(payload?.statusNote || ''),
    confirmedPosts,
    enrichedCount,
    inspected: rawPosts.length,
    discarded,
    toValidateCount
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// HTML RENDERING (STRICT ESCAPING + OUTLOOK / HOTMAIL COMPATIBILITY)
// ═══════════════════════════════════════════════════════════════════════════════

function renderBadge(text, bg, color) {
  if (!text) return '';
  return `<span style="display: inline-block; background-color: ${escapeHtml(bg)}; color: ${escapeHtml(color)}; padding: 3px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; margin: 0 6px 6px 0;">${escapeHtml(text)}</span>`;
}

function getClusterMeta(clusterId, config = {}) {
  const clusters = getClustersConfig(config);
  const found = clusters.find(c => c.id === clusterId) || clusters[0];
  return {
    id: found.id,
    label: found.label || found.id,
    shortLabel: found.shortLabel || found.label || found.id,
    emoji: found.emoji || DEFAULT_CLUSTER_STYLE.emoji,
    accentColor: found.accentColor || DEFAULT_CLUSTER_STYLE.accentColor,
    headingColor: found.headingColor || DEFAULT_CLUSTER_STYLE.headingColor,
    badgeBg: found.badgeBg || DEFAULT_CLUSTER_STYLE.badgeBg,
    badgeColor: found.badgeColor || DEFAULT_CLUSTER_STYLE.badgeColor
  };
}

function buildJobCardHtml(job, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const reqsHtml = (job.keyReqs || []).map(r => `<li style="margin-bottom: 3px; color: #334155;">${escapeHtml(r)}</li>`).join('');
  const modStyle = {
    remote: { bg: '#dcfce7', color: '#166534' },
    hybrid: { bg: '#dbeafe', color: '#1e40af' },
    onsite: { bg: '#fce7f3', color: '#9d174d' },
    unspecified: { bg: '#fef3c7', color: '#92400e' }
  }[job.modality] || { bg: '#f1f5f9', color: '#334155' };

  const badgesHtml = [
    renderBadge(job.originLabel, '#f1f5f9', '#334155'),
    renderBadge(job.modalityLabel, modStyle.bg, modStyle.color),
    renderBadge(job.englishLabel, job.englishBadgeBg || '#f1f5f9', job.englishBadgeColor || '#334155'),
    job.employmentType ? renderBadge(`💼 ${job.employmentType}`, '#f3e8ff', '#6b21a8') : ''
  ].filter(Boolean).join('');

  const safeJobUrl = sanitizeHttpUrl(job.url);
  let recruiterHtml = '';
  if (job.recruiterPost) {
    const rp = job.recruiterPost;
    const safePostUrl = sanitizeHttpUrl(rp.postUrl);
    const firstEmail = Array.isArray(rp.emails) ? sanitizeMailto(rp.emails[0]) : '';
    recruiterHtml = `
      <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; font-size: 12.5px; color: #065f46;">
        📣 <strong>${isEn ? 'Actively posted by:' : 'Publicado activamente por:'}</strong> ${escapeHtml(rp.authorName)}${rp.authorHeadline ? ` (${escapeHtml(rp.authorHeadline)})` : ''}
        ${safePostUrl ? ` &nbsp;•&nbsp; <a href="${escapeHtml(safePostUrl)}" target="_blank" style="color: #047857; font-weight: 600;">${isEn ? 'View post' : 'Ver post'}</a>` : ''}
        ${firstEmail ? ` &nbsp;•&nbsp; <a href="mailto:${escapeHtml(firstEmail)}" style="color: #047857; font-weight: 600;">${escapeHtml(firstEmail)}</a>` : ''}
      </div>`;
  }

  return `
    <div style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 14px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom: 6px;">
        <tr><td style="vertical-align: top;"><h3 style="margin: 0; font-size: 16px; font-weight: 700; color: #0f172a;">${escapeHtml(job.title)}</h3></td></tr>
      </table>
      <div style="font-size: 13.5px; color: #475569; margin-bottom: 8px; font-weight: 500;">
        🏢 <strong>${escapeHtml(job.company)}</strong> &nbsp;•&nbsp; 📍 ${escapeHtml(job.location)}
      </div>
      ${badgesHtml ? `<div style="margin-bottom: 10px;">${badgesHtml}</div>` : ''}
      ${recruiterHtml}
      ${reqsHtml ? `
      <div style="margin-bottom: 12px;">
        <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; color: #64748b; letter-spacing: 0.5px; margin-bottom: 4px;">${isEn ? 'Key Requirements:' : 'Requisitos Clave:'}</div>
        <ul style="margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.4;">${reqsHtml}</ul>
      </div>` : ''}
      <div style="background-color: #f8fafc; border-left: 3.5px solid #2563eb; padding: 12px 14px; border-radius: 6px; margin-bottom: 12px; font-size: 12.5px; line-height: 1.5; color: #1e293b;">
        <div style="margin-bottom: 6px;"><strong style="color: #047857;">🎯 ${isEn ? 'Strengths:' : 'Fortalezas:'}</strong> ${job.strengths}</div>
        <div><strong style="color: #b45309;">⚠️ ${isEn ? 'Gap to watch:' : 'Punto a mejorar:'}</strong> ${job.gaps}</div>
      </div>
      ${safeJobUrl ? `<div style="text-align: right;"><a href="${escapeHtml(safeJobUrl)}" target="_blank" style="background-color: #2563eb; color: #ffffff; padding: 8px 16px; font-size: 13px; font-weight: 600; text-decoration: none; border-radius: 6px; display: inline-block;">${isEn ? 'View job on LinkedIn &rarr;' : 'Ver vacante en LinkedIn &rarr;'}</a></div>` : ''}
    </div>`;
}

function buildPostCardHtml(post, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const clMeta = getClusterMeta(post.cluster, config);
  const modStyle = {
    remote: { bg: '#dcfce7', color: '#166534' },
    hybrid: { bg: '#dbeafe', color: '#1e40af' },
    onsite: { bg: '#fce7f3', color: '#9d174d' },
    unspecified: { bg: '#fef3c7', color: '#92400e' }
  }[post.modality] || { bg: '#fef3c7', color: '#92400e' };

  const badgesHtml = [
    renderBadge(isEn ? '🟢 Confirmed Post' : '🟢 Post Confirmado', '#dcfce7', '#166534'),
    renderBadge(`${clMeta.emoji} ${clMeta.shortLabel}`, clMeta.badgeBg, clMeta.badgeColor),
    renderBadge(post.originLabel, '#f1f5f9', '#334155'),
    renderBadge(post.modalityLabel, modStyle.bg, modStyle.color),
    renderBadge(post.englishLabel, post.englishBadgeBg || '#f1f5f9', post.englishBadgeColor || '#334155')
  ].filter(Boolean).join('');

  const safePostUrl = sanitizeHttpUrl(post.postUrl);
  const firstEmail = Array.isArray(post.emails) ? sanitizeMailto(post.emails[0]) : '';
  const firstAtsUrl = Array.isArray(post.atsUrls) ? sanitizeHttpUrl(post.atsUrls[0]) : '';

  const actions = [];
  if (firstEmail) actions.push(`<a href="mailto:${escapeHtml(firstEmail)}" style="background-color: #059669; color: #ffffff; padding: 7px 14px; font-size: 12.5px; font-weight: 600; text-decoration: none; border-radius: 6px; display: inline-block; margin-left: 6px;">${isEn ? 'Email CV' : 'Enviar CV'} (${escapeHtml(firstEmail)})</a>`);
  if (firstAtsUrl) actions.push(`<a href="${escapeHtml(firstAtsUrl)}" target="_blank" style="background-color: #0f766e; color: #ffffff; padding: 7px 14px; font-size: 12.5px; font-weight: 600; text-decoration: none; border-radius: 6px; display: inline-block; margin-left: 6px;">${isEn ? 'Apply' : 'Postularme'}</a>`);
  if (safePostUrl) actions.push(`<a href="${escapeHtml(safePostUrl)}" target="_blank" style="background-color: #2563eb; color: #ffffff; padding: 7px 14px; font-size: 12.5px; font-weight: 600; text-decoration: none; border-radius: 6px; display: inline-block; margin-left: 6px;">${isEn ? 'View post &rarr;' : 'Ver publicación &rarr;'}</a>`);

  return `
    <div style="background-color: #ffffff; border: 1px solid #cbd5e1; border-left: 4px solid #0d9488; border-radius: 8px; padding: 16px; margin-bottom: 14px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom: 6px;">
        <tr><td style="vertical-align: top;"><h3 style="margin: 0; font-size: 15.5px; font-weight: 700; color: #0f172a;">${escapeHtml(post.title)}</h3></td></tr>
      </table>
      <div style="font-size: 13px; color: #475569; margin-bottom: 8px;">
        👤 <strong>${escapeHtml(post.authorName)}</strong>${post.authorHeadline ? ` — ${escapeHtml(post.authorHeadline)}` : ''}
      </div>
      ${badgesHtml ? `<div style="margin-bottom: 10px;">${badgesHtml}</div>` : ''}
      <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; margin-bottom: 10px; font-size: 12.5px; line-height: 1.5; color: #334155;">
        ${escapeHtml(post.excerpt || '')}
      </div>
      <div style="background-color: #f8fafc; border-left: 3.5px solid #0d9488; padding: 10px 12px; border-radius: 6px; margin-bottom: 12px; font-size: 12px; line-height: 1.45; color: #1e293b;">
        <div style="margin-bottom: 4px;"><strong style="color: #047857;">🎯 Match:</strong> ${post.strengths}</div>
        <div><strong style="color: #b45309;">⚠️ ${isEn ? 'Watch out:' : 'Atención:'}</strong> ${post.gaps}</div>
      </div>
      ${actions.length > 0 ? `<div style="text-align: right;">${actions.join('')}</div>` : ''}
    </div>`;
}

function buildTelemetryFooterLine(telemetry, isEn = false) {
  if (!telemetry) return '';
  const parts = [
    `Queries: ${telemetry.queriesSucceeded}/${telemetry.queriesTotal}`,
    `Cards: ${telemetry.cardsScanned}`,
    `${isEn ? 'Filtered' : 'Descartadas'}: ${telemetry.totalDiscarded}`
  ];
  if (telemetry.postsStatus && telemetry.postsStatus !== 'disabled') {
    const note = telemetry.postsStatus === 'paused_for_login'
      ? (isEn ? ' (run linkedin-login to refresh session)' : ' (ejecutá linkedin-login para renovar sesión)')
      : '';
    parts.push(`Posts: ${telemetry.postsStatus} [${telemetry.postsConfirmed} ${isEn ? 'new' : 'nuevos'}, ${telemetry.postsEnriched} ${isEn ? 'enriched' : 'enriquecidos'}]${note}`);
  }
  return `<div style="margin-top: 8px; font-size: 11px; color: #94a3b8;">${isEn ? 'Telemetry' : 'Telemetría'}: ${escapeHtml(parts.join(' • '))}</div>`;
}

function buildNewsletterHtml(clustersMap, totalNew, todayFormatted, confirmedPosts = [], telemetry = null, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const reportTitle = config?.report?.title || (isEn ? '🎯 Daily LinkedIn Job Radar' : '🎯 Radar Diario de Empleo');
  const candidateName = String(config?.candidate?.name || '').split(/\s+/)[0] || (isEn ? 'there' : 'hola');
  const rawIntro = config?.report?.introSummary || (isEn
    ? `Hi ${candidateName}! New opportunities detected on LinkedIn matching your profile filters.`
    : `¡Hola ${candidateName}! Nuevas oportunidades detectadas en LinkedIn según los filtros de tu perfil.`);
  const introText = rawIntro.replace(/\{\{\s*name\s*\}\}/gi, candidateName);

  const visibleClusters = getClustersConfig(config).filter(c => !isExcludedCluster(c.id, config));
  const emptyMsg = isEn
    ? '<p style="color: #64748b; font-style: italic; font-size: 13px; margin: 10px 0;">No new openings in this category today.</p>'
    : '<p style="color: #64748b; font-style: italic; font-size: 13px; margin: 10px 0;">No se registraron nuevas vacantes en esta categoría hoy.</p>';

  const counterParts = visibleClusters.map(cl => {
    const items = Array.isArray(clustersMap[cl.id]) ? clustersMap[cl.id] : [];
    const emoji = cl.emoji || DEFAULT_CLUSTER_STYLE.emoji;
    const shortLabel = cl.shortLabel || cl.label || cl.id;
    return `${escapeHtml(emoji)} <strong>${escapeHtml(shortLabel)}:</strong> ${items.length}`;
  });
  if (confirmedPosts.length > 0) {
    counterParts.push(`📣 <strong>Posts:</strong> ${confirmedPosts.length}`);
  }

  const sectionsHtml = visibleClusters.map((cl, idx) => {
    const items = Array.isArray(clustersMap[cl.id]) ? clustersMap[cl.id] : [];
    const emoji = cl.emoji || DEFAULT_CLUSTER_STYLE.emoji;
    const accent = cl.accentColor || DEFAULT_CLUSTER_STYLE.accentColor;
    const heading = cl.headingColor || DEFAULT_CLUSTER_STYLE.headingColor;
    const cardsHtml = items.length > 0 ? items.map(j => buildJobCardHtml(j, config)).join('') : emptyMsg;
    return `
      <div style="margin-bottom: 30px;">
        <div style="border-bottom: 2px solid ${escapeHtml(accent)}; padding-bottom: 6px; margin-bottom: 14px;">
          <h2 style="margin: 0; font-size: 16px; font-weight: 700; color: ${escapeHtml(heading)};">${escapeHtml(emoji)} ${idx + 1}. ${escapeHtml(cl.label || cl.id)}</h2>
        </div>
        ${cardsHtml}
      </div>`;
  }).join('');

  const postsSectionNum = visibleClusters.length + 1;
  const postsSection = confirmedPosts.length > 0
    ? `<div style="margin-bottom: 18px;"><div style="border-bottom: 2px solid #0d9488; padding-bottom: 6px; margin-bottom: 14px;"><h2 style="margin: 0; font-size: 16px; font-weight: 700; color: #0f766e;">📣 ${postsSectionNum}. ${isEn ? 'Recruiter Posts — Hidden Market (LinkedIn Feed)' : 'Posts de Recruiters — Mercado Oculto (LinkedIn Feed)'}</h2></div>${confirmedPosts.map(p => buildPostCardHtml(p, config)).join('')}</div>`
    : '';

  const totalItems = totalNew + confirmedPosts.length;
  const footerNote = isEn
    ? 'Report generated by <strong>linkedin-search-job</strong>. Recorded jobs and posts will not repeat.'
    : 'Reporte generado por la skill <strong>linkedin-search-job</strong>. Las ofertas y posts registrados no se repetirán.';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(reportTitle)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b;">
  <div style="max-width: 680px; margin: 0 auto; background-color: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0;">
    <div style="background-color: #0f172a; padding: 24px; text-align: center; color: #ffffff;">
      <h1 style="margin: 0 0 6px 0; font-size: 22px; font-weight: 700;">${escapeHtml(reportTitle)}</h1>
      <div style="font-size: 14px; color: #94a3b8; text-transform: capitalize;">${escapeHtml(todayFormatted)}</div>
    </div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #475569;">
      <tr>
        <td style="padding: 14px 24px; text-align: left;"><strong>${isEn ? 'New:' : 'Novedades:'}</strong> <span style="background-color: #2563eb; color: #ffffff; padding: 2px 8px; border-radius: 12px; font-weight: 700;">${totalItems} ${isEn ? 'opportunities' : 'oportunidades'}</span></td>
        <td style="padding: 14px 24px; text-align: right;">${counterParts.join(' &nbsp;|&nbsp; ')}</td>
      </tr>
    </table>
    <div style="padding: 24px;">
      <p style="font-size: 14px; line-height: 1.5; color: #334155; margin-top: 0; margin-bottom: 20px;">${escapeHtml(introText)}</p>
      ${sectionsHtml}
      ${postsSection}
    </div>
    <div style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 18px 24px; text-align: center; font-size: 12px; color: #64748b;">
      ${footerNote}
      ${buildTelemetryFooterLine(telemetry, isEn)}
    </div>
  </div>
</body></html>`;
}

function buildNoJobsHtml(todayFormatted, telemetry = null, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const titleText = (config?.report?.title || (isEn ? 'Daily LinkedIn Job Radar' : 'Radar Diario de Empleo')).replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '').trim();
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(titleText)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b;">
  <div style="max-width: 620px; margin: 0 auto; background-color: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0;">
    <div style="background-color: #0f172a; padding: 22px; text-align: center; color: #ffffff;">
      <h1 style="margin: 0 0 4px 0; font-size: 20px; font-weight: 700;">☕ ${escapeHtml(titleText)}</h1>
      <div style="font-size: 13.5px; color: #94a3b8; text-transform: capitalize;">${escapeHtml(todayFormatted)}</div>
    </div>
    <div style="padding: 26px 24px; text-align: center;">
      <h2 style="font-size: 17px; font-weight: 700; color: #0f172a; margin-top: 0;">${isEn ? 'No new opportunities today' : 'Sin novedades hoy'}</h2>
      <p style="font-size: 14px; line-height: 1.55; color: #475569;">${isEn ? 'No new jobs or recruiter posts matched your filters without having been sent previously.' : 'No se detectaron nuevas vacantes ni posts que cumplan tus criterios y no se hayan enviado previamente.'}</p>
    </div>
    <div style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 14px 20px; text-align: center; font-size: 11.5px; color: #94a3b8;">
      Skill linkedin-search-job ${buildTelemetryFooterLine(telemetry, isEn)}
    </div>
  </div>
</body></html>`;
}

function saveHtmlFile(filePath, html) {
  return saveTextFile(filePath, html);
}

function saveTextFile(filePath, content) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return true;
  } catch (err) {
    console.warn(`[Warning] Could not save local file to ${filePath}: ${err.message}`);
    return false;
  }
}

function htmlFragmentToMarkdown(htmlStr) {
  return String(htmlStr || '')
    .replace(/<br\s*\/?>\s*•\s*/gi, '\n  - ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\s*(?:strong|b)\b[^>]*>([\s\S]*?)<\/\s*(?:strong|b)\s*>/gi, '**$1**')
    .replace(/<\s*(?:em|i)\b[^>]*>([\s\S]*?)<\/\s*(?:em|i)\s*>/gi, '*$1*')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&rarr;/g, '→')
    .trim();
}

function formatTelemetryMarkdown(telemetry, isEn = false) {
  if (!telemetry) return '';
  const parts = [
    `Queries: ${telemetry.queriesSucceeded}/${telemetry.queriesTotal}`,
    `Cards: ${telemetry.cardsScanned}`,
    `${isEn ? 'Filtered' : 'Descartadas'}: ${telemetry.totalDiscarded}`
  ];
  if (telemetry.postsStatus && telemetry.postsStatus !== 'disabled') {
    const note = telemetry.postsStatus === 'paused_for_login'
      ? (isEn ? ' (run linkedin-login to refresh session)' : ' (ejecutá linkedin-login para renovar sesión)')
      : '';
    parts.push(`Posts: ${telemetry.postsStatus} [${telemetry.postsConfirmed} ${isEn ? 'new' : 'nuevos'}, ${telemetry.postsEnriched} ${isEn ? 'enriched' : 'enriquecidos'}]${note}`);
  }
  return `_${isEn ? 'Telemetry' : 'Telemetría'}: ${parts.join(' • ')}_`;
}

function buildNewsletterMarkdown(clustersMap, totalNew, todayFormatted, confirmedPosts = [], telemetry = null, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const reportTitle = config?.report?.title || (isEn ? '🎯 Daily LinkedIn Job Radar' : '🎯 Radar Diario de Empleo');
  const candidateName = String(config?.candidate?.name || '').split(/\s+/)[0] || (isEn ? 'there' : 'hola');
  const rawIntro = config?.report?.introSummary || (isEn
    ? `Hi ${candidateName}! New opportunities detected on LinkedIn matching your profile filters.`
    : `¡Hola ${candidateName}! Nuevas oportunidades detectadas en LinkedIn según los filtros de tu perfil.`);
  const introText = rawIntro.replace(/\{\{\s*name\s*\}\}/gi, candidateName);

  const visibleClusters = getClustersConfig(config).filter(c => !isExcludedCluster(c.id, config));
  const totalItems = totalNew + confirmedPosts.length;
  const counterParts = visibleClusters.map(cl => {
    const items = Array.isArray(clustersMap[cl.id]) ? clustersMap[cl.id] : [];
    const emoji = cl.emoji || DEFAULT_CLUSTER_STYLE.emoji;
    const shortLabel = cl.shortLabel || cl.label || cl.id;
    return `${emoji} **${shortLabel}:** ${items.length}`;
  });
  if (confirmedPosts.length > 0) counterParts.push(`📣 **Posts:** ${confirmedPosts.length}`);

  const lines = [
    `# ${reportTitle}`,
    `**${todayFormatted}**`,
    '',
    `**${isEn ? 'New:' : 'Novedades:'}** \`${totalItems} ${isEn ? 'opportunities' : 'oportunidades'}\` &nbsp;|&nbsp; ${counterParts.join(' &nbsp;|&nbsp; ')}`,
    '',
    `> ${introText}`,
    ''
  ];

  visibleClusters.forEach((cl, idx) => {
    const items = Array.isArray(clustersMap[cl.id]) ? clustersMap[cl.id] : [];
    const emoji = cl.emoji || DEFAULT_CLUSTER_STYLE.emoji;
    lines.push(`---`);
    lines.push(`## ${emoji} ${idx + 1}. ${cl.label || cl.id} (${items.length})`);
    lines.push('');
    if (items.length === 0) {
      lines.push(isEn ? '_No new openings in this category today._' : '_No se registraron nuevas vacantes en esta categoría hoy._');
      lines.push('');
      return;
    }
    for (const job of items) {
      const badges = [job.originLabel, job.modalityLabel, job.englishLabel, job.employmentType ? `💼 ${job.employmentType}` : '']
        .filter(Boolean)
        .map(b => `\`${b}\``)
        .join(' ');
      lines.push(`### ${job.title}`);
      lines.push(`🏢 **${job.company}** • 📍 ${job.location}`);
      if (badges) lines.push(badges);
      if (job.recruiterPost) {
        const rp = job.recruiterPost;
        const safePostUrl = sanitizeHttpUrl(rp.postUrl);
        const firstEmail = Array.isArray(rp.emails) ? sanitizeMailto(rp.emails[0]) : '';
        const extra = [
          safePostUrl ? `[${isEn ? 'View post' : 'Ver post'}](${safePostUrl})` : '',
          firstEmail ? `[${firstEmail}](mailto:${firstEmail})` : ''
        ].filter(Boolean).join(' • ');
        lines.push(`> 📣 **${isEn ? 'Actively posted by:' : 'Publicado activamente por:'}** ${rp.authorName}${rp.authorHeadline ? ` (${rp.authorHeadline})` : ''}${extra ? ` • ${extra}` : ''}`);
      }
      if (Array.isArray(job.keyReqs) && job.keyReqs.length > 0) {
        lines.push(`- **${isEn ? 'Key Requirements:' : 'Requisitos Clave:'}** ${job.keyReqs.join(' • ')}`);
      }
      lines.push(`- 🎯 **${isEn ? 'Strengths:' : 'Fortalezas:'}** ${htmlFragmentToMarkdown(job.strengths)}`);
      lines.push(`- ⚠️ **${isEn ? 'Gap to watch:' : 'Punto a mejorar:'}** ${htmlFragmentToMarkdown(job.gaps)}`);
      const safeJobUrl = sanitizeHttpUrl(job.url);
      if (safeJobUrl) lines.push(`- [${isEn ? 'View job on LinkedIn →' : 'Ver vacante en LinkedIn →'}](${safeJobUrl})`);
      lines.push('');
    }
  });

  if (confirmedPosts.length > 0) {
    const postsSectionNum = visibleClusters.length + 1;
    lines.push('---');
    lines.push(`## 📣 ${postsSectionNum}. ${isEn ? 'Recruiter Posts — Hidden Market (LinkedIn Feed)' : 'Posts de Recruiters — Mercado Oculto (LinkedIn Feed)'} (${confirmedPosts.length})`);
    lines.push('');
    for (const post of confirmedPosts) {
      const clMeta = getClusterMeta(post.cluster, config);
      const badges = [
        isEn ? '🟢 Confirmed Post' : '🟢 Post Confirmado',
        `${clMeta.emoji} ${clMeta.shortLabel}`,
        post.originLabel,
        post.modalityLabel,
        post.englishLabel
      ].filter(Boolean).map(b => `\`${b}\``).join(' ');
      lines.push(`### ${post.title}`);
      lines.push(`👤 **${post.authorName}**${post.authorHeadline ? ` — ${post.authorHeadline}` : ''}`);
      if (badges) lines.push(badges);
      if (post.excerpt) {
        lines.push('');
        lines.push(`> ${String(post.excerpt).replace(/\r?\n/g, '\n> ')}`);
        lines.push('');
      }
      lines.push(`- 🎯 **Match:** ${htmlFragmentToMarkdown(post.strengths)}`);
      lines.push(`- ⚠️ **${isEn ? 'Watch out:' : 'Atención:'}** ${htmlFragmentToMarkdown(post.gaps)}`);
      const actions = [];
      const firstEmail = Array.isArray(post.emails) ? sanitizeMailto(post.emails[0]) : '';
      const firstAtsUrl = Array.isArray(post.atsUrls) ? sanitizeHttpUrl(post.atsUrls[0]) : '';
      const safePostUrl = sanitizeHttpUrl(post.postUrl);
      if (firstEmail) actions.push(`[${isEn ? 'Email CV' : 'Enviar CV'} (${firstEmail})](mailto:${firstEmail})`);
      if (firstAtsUrl) actions.push(`[${isEn ? 'Apply' : 'Postularme'}](${firstAtsUrl})`);
      if (safePostUrl) actions.push(`[${isEn ? 'View post →' : 'Ver publicación →'}](${safePostUrl})`);
      if (actions.length > 0) lines.push(`- ${actions.join(' &nbsp;|&nbsp; ')}`);
      lines.push('');
    }
  }

  lines.push('---');
  lines.push(isEn
    ? 'Report generated by **linkedin-search-job**. Recorded jobs and posts will not repeat.'
    : 'Reporte generado por la skill **linkedin-search-job**. Las ofertas y posts registrados no se repetirán.');
  const telemetryLine = formatTelemetryMarkdown(telemetry, isEn);
  if (telemetryLine) lines.push(telemetryLine);
  return lines.join('\n');
}

function buildNoJobsMarkdown(todayFormatted, telemetry = null, config = {}) {
  const isEn = getReportLang(config) === 'en';
  const titleText = (config?.report?.title || (isEn ? 'Daily LinkedIn Job Radar' : 'Radar Diario de Empleo')).replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '').trim();
  const lines = [
    `# ☕ ${titleText}`,
    `**${todayFormatted}**`,
    '',
    `### ${isEn ? 'No new opportunities today' : 'Sin novedades hoy'}`,
    isEn
      ? 'No new jobs or recruiter posts matched your filters without having been sent previously.'
      : 'No se detectaron nuevas vacantes ni posts que cumplan tus criterios y no se hayan enviado previamente.',
    '',
    '---',
    formatTelemetryMarkdown(telemetry, isEn)
  ].filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''));
  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN EXECUTION
// ═══════════════════════════════════════════════════════════════════════════════

async function runJobRadar(options = {}) {
  if (options.help || process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelpMessage();
    return { help: true };
  }

  const configPath = getArgValue('--config') || options.configPath || DEFAULT_CONFIG_FILE;

  // Handle --validate-profile / --doctor BEFORE loading config strictly
  if (options.validateProfile || process.argv.includes('--validate-profile') || process.argv.includes('--doctor')) {
    const result = runValidateProfileCli(configPath);
    if (!result.valid) process.exitCode = 1;
    return result;
  }

  let config;
  try {
    config = loadProfileConfig(configPath);
  } catch (err) {
    if (err.code === 'PROFILE_MISSING') {
      printMissingProfileMessage(configPath);
      process.exitCode = 2;
      return { missingProfile: true, code: 'PROFILE_MISSING', error: err.message };
    }
    console.error(`❌ ${err.message}`);
    process.exitCode = 1;
    return { invalidProfile: true, code: err.code || 'PROFILE_ERROR', error: err.message };
  }

  const stateFilePath = getArgValue('--state-file') || options.stateFile || DEFAULT_STATE_FILE;
  const outputHtmlArg = getArgValue('--output-html') || options.outputHtml || '';
  const outputMdArg = getArgValue('--output-md') || options.outputMd || '';
  const forceChat = Boolean(options.chat || process.argv.includes('--chat'));
  const isDryRun = Boolean(options.dryRun || process.argv.includes('--dry-run'));
  const noEmail = Boolean(options.noEmail || process.argv.includes('--no-email'));
  const postsFilePath = getArgValue('--posts-file') || options.postsFile || '';
  const targetEmail = getArgValue('--to') || options.to || config.delivery?.targetEmail || '';
  const ccEmail = getArgValue('--cc') || options.cc || config.delivery?.ccEmail || '';
  const configuredDeliveryMode = String(config.delivery?.mode || 'chat').toLowerCase();
  const effectiveDeliveryMode = forceChat
    ? 'chat'
    : (noEmail ? (configuredDeliveryMode === 'chat' ? 'chat' : 'local') : configuredDeliveryMode);
  const hasDaysFlag = process.argv.includes('--days') || typeof options.days === 'number';
  const rawDays = hasDaysFlag ? parseInt(getArgValue('--days') || String(options.days), 10) : NaN;
  const daysBack = !Number.isNaN(rawDays) && rawDays > 0 ? rawDays : 1;
  const defaultLookback = Number(config.search?.defaultLookbackHours) > 0 ? Number(config.search.defaultLookbackHours) : DEFAULT_LOOKBACK_HOURS;
  const lookbackHours = hasDaysFlag ? Math.max(1, daysBack) * 24 : defaultLookback;
  const timeSeconds = lookbackHours * 3600;
  const locale = config.report?.locale || 'en-US';
  const acceptLanguage = buildAcceptLanguage(locale);
  const isEn = getReportLang(config) === 'en';
  const roleLabel = config.report?.roleLabel || config.candidate?.role || 'Jobs';
  const candidateName = String(config.candidate?.name || '').trim() || 'Candidate';
  const firstName = candidateName.split(/\s+/)[0];

  if (options.printPostQueries || process.argv.includes('--print-post-queries')) {
    const queries = buildLinkedInPostSearchUrls(hasDaysFlag ? daysBack : 1, config.search?.postQueries || []);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(queries, null, 2));
    } else {
      console.log(`🔎 Compact LinkedIn Posts URLs (window: ${daysBack > 3 ? 'past-week' : 'past-24h'}):\n`);
      for (const q of queries) {
        console.log(`[${q.id}] ${q.label}`);
        console.log(`  Query: ${q.query}`);
        console.log(`  URL:   ${q.url}\n`);
      }
    }
    return { printed: true, queries };
  }

  console.log('══════════════════════════════════════════════════════════════════');
  console.log(`🚀 ${String(config.report?.title || `Job Radar — ${roleLabel}`).replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '').toUpperCase()} — ${candidateName.toUpperCase()}`);
  console.log(`📅 ${isEn ? 'Date' : 'Fecha'}: ${new Date().toLocaleDateString(locale)} | ${isEn ? 'Window' : 'Ventana'}: ${lookbackHours}h`);
  const deliveryDisplay = effectiveDeliveryMode === 'chat'
    ? (isEn ? 'Chat (mail-style Markdown)' : 'Chat (formato tipo mail)')
    : (effectiveDeliveryMode === 'local' || !targetEmail
      ? 'HTML/Markdown local'
      : `${targetEmail}${ccEmail ? ` (CC: ${ccEmail})` : ''}`);
  console.log(`📬 ${isEn ? 'Delivery' : 'Entrega'}: ${deliveryDisplay} ${isDryRun ? '(DRY RUN)' : ''}`);
  if (postsFilePath) console.log(`📣 ${isEn ? 'Posts channel' : 'Canal Posts'}: ${postsFilePath}`);
  console.log('══════════════════════════════════════════════════════════════════\n');

  const nowMs = Date.now();
  const seenStore = loadSeenStore(stateFilePath, nowMs);
  console.log(`💾 State (v2): ${Object.keys(seenStore.jobs).length} jobs | ${Object.keys(seenStore.posts).length} posts | ${Object.keys(seenStore.rejectedCache).length} cached (72h).`);

  const seenSignatures = new Set();
  for (const entry of Object.values(seenStore.jobs)) {
    if (!entry || !entry.company || !entry.title) continue;
    const ts = Date.parse(entry.sentAt || entry.seenAt || '');
    if (Number.isNaN(ts) || (nowMs - ts) <= SEEN_SIGNATURE_TTL_MS) {
      seenSignatures.add(entry.signature || buildJobSignature(entry.company, entry.title));
    }
  }

  const clusterDefs = getClustersConfig(config);
  const newJobsByCluster = {};
  for (const cl of clusterDefs) newJobsByCluster[cl.id] = [];

  const todayJobsById = new Map();
  const currentBatchSeen = new Set();
  const currentBatchSignatures = new Set();
  const metrics = {
    queriesTotal: 0, queriesSucceeded: 0, queriesFailed: 0, search429Count: 0,
    cardsScanned: 0, skippedSeenOrCache: 0, rejectedTitle: 0, rejectedDuplicate: 0,
    rejectedFreelance: 0, rejectedEnglish: 0, rejectedLocation: 0, rejectedCluster: 0, detailFailed: 0
  };

  function cacheRejected(id, reason) {
    seenStore.rejectedCache[id] = { reason, expiresAt: new Date(Date.now() + REJECTED_CACHE_TTL_MS).toISOString() };
  }

  async function processSearchCards(html, item) {
    const cardRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
    let cardMatch;
    let cardsInPage = 0;
    while ((cardMatch = cardRegex.exec(html)) !== null) {
      cardsInPage++;
      metrics.cardsScanned++;
      const cardHtml = cardMatch[1];
      const idMatch = cardHtml.match(/jobPosting:(\d+)/) || cardHtml.match(/view\/[^"']*?(\d{8,})/);
      const id = idMatch ? idMatch[1] : null;
      if (!id) continue;
      if (seenStore.jobs[id] || seenStore.rejectedCache[id] || currentBatchSeen.has(id)) {
        metrics.skippedSeenOrCache++;
        continue;
      }
      currentBatchSeen.add(id);

      const titleMatch = cardHtml.match(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/i);
      const rawTitle = titleMatch ? unescapeHtml(titleMatch[1]) : roleLabel;
      if (!isRelevantRole(rawTitle, config)) {
        metrics.rejectedTitle++;
        continue;
      }

      const compMatch = cardHtml.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/i) || cardHtml.match(/job-search-card__subtitle[^>]*>([\s\S]*?)<\/a>/i);
      const company = compMatch ? unescapeHtml(compMatch[1].replace(/<[^>]+>/g, '')) : 'Company on LinkedIn';
      const locMatch = cardHtml.match(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/i);
      const location = locMatch ? unescapeHtml(locMatch[1]) : (config.filters?.location?.country || 'Unspecified');
      const urlMatch = cardHtml.match(/href="([^"]*?linkedin\.com\/jobs\/view\/[^"]*)"/i);
      const jobUrl = urlMatch ? urlMatch[1].split('?')[0] : `https://www.linkedin.com/jobs/view/${id}`;

      const sig = buildJobSignature(company, rawTitle);
      if (seenSignatures.has(sig) || currentBatchSignatures.has(sig)) {
        metrics.rejectedDuplicate++;
        console.log(`  ⛔ [DUPLICATE] ${company} — ${rawTitle}`);
        continue;
      }

      await sleep(700);
      const detail = await fetchJobDetail(id, acceptLanguage);
      if (!detail.ok || !detail.descText) {
        metrics.detailFailed++;
        console.log(`  ⚠️ [NO DETAIL HTTP ${detail.status}] ${company} — ${rawTitle}`);
        continue;
      }

      const effectiveLocation = detail.detailLocation || location;
      if (isFreelanceOrGig(rawTitle, company, detail.descText, detail.employmentType, config).isFreelance) {
        metrics.rejectedFreelance++;
        cacheRejected(id, 'freelance');
        continue;
      }
      const eng = analyzeEnglishRequirement(detail.descText, rawTitle, config);
      if (eng.shouldReject) {
        metrics.rejectedEnglish++;
        cacheRejected(id, 'language_policy');
        continue;
      }
      const locMod = analyzeLocationAndModality(effectiveLocation, detail.descText, rawTitle, { isTelecommute: detail.isTelecommute }, config);
      if (!locMod.valid) {
        metrics.rejectedLocation++;
        cacheRejected(id, 'location_modality');
        continue;
      }

      const cluster = classifyCluster(rawTitle, item.defaultCluster || getDefaultClusterId(config), detail.descText, detail.seniorityLevel, config);
      if (isExcludedCluster(cluster, config)) {
        metrics.rejectedCluster++;
        cacheRejected(id, `excluded_cluster:${cluster}`);
        continue;
      }
      if (!Array.isArray(newJobsByCluster[cluster])) newJobsByCluster[cluster] = [];

      currentBatchSignatures.add(sig);
      const { strengths, gaps } = analyzeMatchAndGaps(detail.descText, rawTitle, eng.level, config);
      const jobObj = {
        id, signature: sig, title: rawTitle, company, location: effectiveLocation, url: jobUrl, cluster,
        origin: locMod.origin, originLabel: locMod.originLabel, modality: locMod.modality, modalityLabel: locMod.modalityLabel,
        englishLevel: eng.level, englishLabel: eng.label, englishBadgeBg: eng.badgeBg, englishBadgeColor: eng.badgeColor,
        employmentType: detail.employmentType && !/no corresponde|not applicable/i.test(detail.employmentType) ? detail.employmentType : '',
        keyReqs: extractKeyRequirements(detail.descText, config), strengths, gaps, detectedAt: new Date().toISOString()
      };
      newJobsByCluster[cluster].push(jobObj);
      todayJobsById.set(id, jobObj);
      console.log(`  ✨ [${cluster.toUpperCase()}] ${company} — ${rawTitle} | ${locMod.originLabel} | ${locMod.modalityLabel} | ${eng.label}`);
    }
    return cardsInPage;
  }

  for (const item of (Array.isArray(config.search?.jobQueries) ? config.search.jobQueries : [])) {
    const wtParam = item.f_WT ? `&f_WT=${encodeURIComponent(item.f_WT)}` : '';
    const page1Url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(item.q)}&location=${encodeURIComponent(item.loc)}${wtParam}&f_TPR=r${timeSeconds}&start=0`;
    metrics.queriesTotal++;
    const page1 = await fetchSearchPage(page1Url, acceptLanguage);
    if (page1.saw429) metrics.search429Count++;
    if (!page1.ok) {
      metrics.queriesFailed++;
      console.warn(`  ⚠️ [SEARCH FAILED] ${item.loc} | ${item.q} -> ${page1.error}`);
      await sleep(500);
      continue;
    }
    metrics.queriesSucceeded++;
    const page1Count = await processSearchCards(page1.html, item);

    if (item.allowPage2 && page1Count >= 10) {
      await sleep(600);
      const page2Url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(item.q)}&location=${encodeURIComponent(item.loc)}${wtParam}&f_TPR=r${timeSeconds}&start=10`;
      metrics.queriesTotal++;
      const page2 = await fetchSearchPage(page2Url, acceptLanguage);
      if (page2.saw429) metrics.search429Count++;
      if (!page2.ok) {
        metrics.queriesFailed++;
        console.warn(`  ⚠️ [PAGE 2 FAILED] ${item.loc} | ${item.q} -> ${page2.error}`);
      } else {
        metrics.queriesSucceeded++;
        await processSearchCards(page2.html, item);
      }
    }
    await sleep(400);
  }

  const postsResult = processLinkedInPostsFile(postsFilePath, { seenStore, todayJobsById, daysBack: hasDaysFlag ? daysBack : 2, nowMs, config });
  const visibleClusters = clusterDefs.filter(c => !isExcludedCluster(c.id, config));
  const totalNew = Object.values(newJobsByCluster).reduce((acc, list) => acc + list.length, 0);
  const confirmedPosts = postsResult.confirmedPosts || [];
  const totalDiscarded = metrics.rejectedTitle + metrics.rejectedDuplicate + metrics.rejectedFreelance + metrics.rejectedEnglish + metrics.rejectedLocation + metrics.rejectedCluster;

  const clusterSummary = visibleClusters.map(c => `${c.shortLabel || c.id}: ${(newJobsByCluster[c.id] || []).length}`).join(' | ');
  console.log(`\n✔ Scan finished. Queries OK: ${metrics.queriesSucceeded}/${metrics.queriesTotal} (fail: ${metrics.queriesFailed}, 429: ${metrics.search429Count})`);
  console.log(`   Cards: ${metrics.cardsScanned} | Seen/cached: ${metrics.skippedSeenOrCache} | Filtered out: ${totalDiscarded} | Detail fail: ${metrics.detailFailed}`);
  console.log(`📊 New Jobs: ${totalNew} (${clusterSummary})`);
  if (postsFilePath) {
    console.log(`📣 LinkedIn Posts (${postsResult.status}): ${confirmedPosts.length} confirmed | ${postsResult.enrichedCount} enriched | ${postsResult.discarded} discarded | ${postsResult.toValidateCount} to validate`);
    if (postsResult.statusNote) console.log(`   Note: ${postsResult.statusNote}`);
  }

  if (metrics.queriesTotal > 0 && (metrics.queriesFailed / metrics.queriesTotal) >= 0.5 && totalNew === 0 && confirmedPosts.length === 0) {
    console.error(`⚠️ DEGRADED: ${metrics.queriesFailed}/${metrics.queriesTotal} searches failed (429: ${metrics.search429Count}). Skipping false "No jobs today" email.`);
    if (!isDryRun) process.exitCode = 1;
    return { totalNew, confirmedPosts, degraded: true, metrics, postsResult, dryRun: isDryRun };
  }

  const todayFormatted = new Date().toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const dateShort = new Date().toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: 'numeric' });
  const telemetry = {
    queriesSucceeded: metrics.queriesSucceeded, queriesTotal: metrics.queriesTotal,
    cardsScanned: metrics.cardsScanned, totalDiscarded,
    postsStatus: postsFilePath ? postsResult.status : 'disabled',
    postsConfirmed: confirmedPosts.length, postsEnriched: postsResult.enrichedCount
  };

  let subject = '';
  let htmlBody = '';
  let mdBody = '';
  if (totalNew > 0 || confirmedPosts.length > 0) {
    const postsSuffix = confirmedPosts.length > 0 ? ` / Posts ${confirmedPosts.length}` : '';
    const countsShort = visibleClusters.map(c => `${c.shortLabel || c.id} ${(newJobsByCluster[c.id] || []).length}`).join(' / ');
    subject = `🎯 Radar ${roleLabel} ${firstName} | ${dateShort}: ${totalNew + confirmedPosts.length} ${isEn ? 'new' : 'novedades'} (${countsShort}${postsSuffix})`;
    htmlBody = buildNewsletterHtml(newJobsByCluster, totalNew, todayFormatted, confirmedPosts, telemetry, config);
    mdBody = buildNewsletterMarkdown(newJobsByCluster, totalNew, todayFormatted, confirmedPosts, telemetry, config);
  } else {
    subject = `☕ Radar ${roleLabel} ${firstName} | ${dateShort}: ${isEn ? 'No new openings today' : 'Sin vacantes nuevas hoy'}`;
    htmlBody = buildNoJobsHtml(todayFormatted, telemetry, config);
    mdBody = buildNoJobsMarkdown(todayFormatted, telemetry, config);
  }

  if (outputHtmlArg) saveHtmlFile(outputHtmlArg, htmlBody);
  if (outputMdArg) saveTextFile(outputMdArg, mdBody);

  if (isDryRun) {
    console.log('\n------------------------------------------------------------------');
    console.log(`🔍 [DRY RUN] Mode: ${effectiveDeliveryMode} | Subject: ${subject}`);
    console.log(`🔍 HTML generated: ${htmlBody.length} bytes | Markdown: ${mdBody.length} bytes (no email sent, state untouched).`);
    console.log('------------------------------------------------------------------');
    if (effectiveDeliveryMode === 'chat') {
      console.log('\n<!-- RADAR_REPORT_START -->');
      console.log(mdBody);
      console.log('<!-- RADAR_REPORT_END -->');
    }
    return { totalNew, newJobsByCluster, confirmedPosts, metrics, postsResult, telemetry, mdBody, effectiveDeliveryMode, dryRun: true };
  }

  const persistHistory = () => {
    const sentIso = new Date().toISOString();
    Object.values(newJobsByCluster).flat().forEach(j => {
      seenStore.jobs[j.id] = { id: j.id, title: j.title, company: j.company, cluster: j.cluster, signature: j.signature, sentAt: sentIso };
    });
    confirmedPosts.forEach(p => {
      const key = p.persistenceKey || p.effectiveActivityId || (p.textHash ? `hash:${p.textHash}` : '');
      if (!key) return;
      seenStore.posts[key] = {
        postId: p.effectiveActivityId || key, authorName: p.authorName, title: p.title, cluster: p.cluster,
        contactEmails: p.emails, atsUrls: p.atsUrls, linkedJobIds: p.linkedJobIds, textHash: p.textHash, sentAt: sentIso
      };
    });
    saveSeenStore(seenStore, stateFilePath, Date.now());
    console.log(`💾 State updated: ${Object.keys(seenStore.jobs).length} jobs | ${Object.keys(seenStore.posts).length} posts | ${Object.keys(seenStore.rejectedCache).length} cached.`);
  };

  if (effectiveDeliveryMode === 'chat') {
    const mdDest = outputMdArg || DEFAULT_LATEST_MD;
    const htmlDest = outputHtmlArg || DEFAULT_LATEST_HTML;
    saveTextFile(mdDest, mdBody);
    if (config.delivery?.saveLatestHtml !== false) saveHtmlFile(htmlDest, htmlBody);
    console.log('\n<!-- RADAR_REPORT_START -->');
    console.log(mdBody);
    console.log('<!-- RADAR_REPORT_END -->\n');
    console.log(`📄 Chat report saved: ${mdDest}`);
    if (config.delivery?.saveLatestHtml !== false) console.log(`📄 HTML copy saved:   ${htmlDest}`);
    persistHistory();
    return { totalNew, newJobsByCluster, confirmedPosts, metrics, postsResult, telemetry, mdBody, markdownPath: mdDest, htmlPath: htmlDest, chatMode: true, dryRun: false };
  }

  const emailIsPlaceholder = targetEmail ? isPlaceholderEmail(targetEmail) : true;
  const shouldUseGmail =
    effectiveDeliveryMode === 'gmail' &&
    Boolean(targetEmail) &&
    !emailIsPlaceholder &&
    isGmailCliAvailable();

  if (!shouldUseGmail) {
    const htmlDest = outputHtmlArg || DEFAULT_LATEST_HTML;
    const mdDest = outputMdArg || DEFAULT_LATEST_MD;
    saveHtmlFile(htmlDest, htmlBody);
    saveTextFile(mdDest, mdBody);
    if (effectiveDeliveryMode === 'gmail') {
      if (targetEmail && emailIsPlaceholder) {
        console.warn(`\n⚠️ Refusing to send real email to placeholder address "${targetEmail}". Saved report locally instead.`);
      } else if (!isGmailCliAvailable()) {
        console.log('\nℹ️ Official `gmail` CLI not found in PATH. Saved report locally.');
        console.log('   (Connect the official `gmail` plugin in Antigravity to enable email delivery.)');
      }
    }
    console.log(`📄 Local HTML saved:     ${htmlDest}`);
    console.log(`📄 Local Markdown saved: ${mdDest}`);
    console.log(`   Subject: ${subject}`);
    persistHistory();
    return { totalNew, newJobsByCluster, confirmedPosts, metrics, postsResult, htmlPath: htmlDest, markdownPath: mdDest, dryRun: false, localOnly: true };
  }

  if (config.delivery?.saveLatestHtml !== false) {
    saveHtmlFile(outputHtmlArg || DEFAULT_LATEST_HTML, htmlBody);
    saveTextFile(outputMdArg || DEFAULT_LATEST_MD, mdBody);
  }

  console.log(`\n📧 Sending email to ${targetEmail}${ccEmail ? ` (CC: ${ccEmail})` : ''} via official Gmail CLI...`);
  try {
    const sendResult = await sendViaGmailCli({ to: targetEmail, cc: ccEmail, subject, body: htmlBody, isHtml: true });
    console.log(`✅ Email sent to ${targetEmail}. (Message ID: ${sendResult.id || 'N/A'})`);
    persistHistory();
  } catch (sendErr) {
    const msg = String(sendErr?.message || '');
    if (/AGY_UNATTENDED|unattended/i.test(msg)) {
      const draftResult = await createDraftViaGmailCli({ to: targetEmail, cc: ccEmail, subject, body: htmlBody, isHtml: true });
      console.log(`📝 Unattended mode detected: Gmail draft created. (Draft ID: ${draftResult.id || 'N/A'})`);
      console.log('ℹ️ Note: seen_jobs.json was NOT updated; sending this draft manually may repeat items.');
      return { totalNew, newJobsByCluster, confirmedPosts, dryRun: false, draftOnly: true, draftId: draftResult.id };
    }
    console.error(`❌ Error sending email via Gmail CLI: ${msg}`);
    process.exitCode = 1;
    return { totalNew, newJobsByCluster, confirmedPosts, dryRun: false, emailError: msg };
  }

  return { totalNew, newJobsByCluster, confirmedPosts, metrics, postsResult, dryRun: false };
}

if (require.main === module) {
  runJobRadar()
    .then(() => process.exit(process.exitCode || 0))
    .catch(err => {
      console.error('Error fatal ejecutando job-radar:', err);
      process.exit(1);
    });
}

module.exports = {
  SKILL_DIR,
  DEFAULT_CONFIG_FILE,
  DEFAULT_STATE_FILE,
  DEFAULT_LATEST_HTML,
  DEFAULT_LATEST_MD,
  VALID_ENGLISH_POLICIES,
  VALID_MODALITIES,
  VALID_DELIVERY_MODES,
  loadProfileConfig,
  validateProfileConfig,
  isPlaceholderEmail,
  compilePattern,
  compilePatterns,
  normalizeCompatibility,
  hasForeignScriptOrMandatoryLanguage,
  printHelpMessage,
  parseIdResponse,
  isGmailCliAvailable,
  runJobRadar,
  isRelevantRole,
  classifyCluster,
  isExcludedCluster,
  isFreelanceOrGig,
  analyzeEnglishRequirement,
  detectPostingLanguage,
  isOptionalContext,
  isBilingualBoilerplate,
  analyzeLocationAndModality,
  extractKeyRequirements,
  analyzeMatchAndGaps,
  buildJobSignature,
  cleanTitleForSignature,
  buildTextHash,
  parseJsonLdJobPosting,
  normalizeSeenStore,
  loadSeenStore,
  saveSeenStore,
  buildLinkedInPostSearchUrls,
  decodeLinkedInActivityTimestamp,
  parseRelativeAgeHours,
  extractPostContacts,
  inferPostTitle,
  isRelevantPostRole,
  classifyLinkedInPost,
  processLinkedInPostsFile,
  escapeHtml,
  sanitizeHttpUrl,
  sanitizeMailto,
  buildAcceptLanguage,
  buildJobCardHtml,
  buildPostCardHtml,
  buildNewsletterHtml,
  buildNoJobsHtml,
  htmlFragmentToMarkdown,
  buildNewsletterMarkdown,
  buildNoJobsMarkdown
};
