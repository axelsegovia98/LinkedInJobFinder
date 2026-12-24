#!/usr/bin/env node
/**
 * scripts/test-job-radar.js — Self-contained verification suite for job-radar.js
 * Zero external npm dependencies (Node.js stdlib + assert only).
 * Uses strictly synthetic fixtures (no personal PII).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const radar = require('./job-radar.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const EXAMPLE_CONFIG_PATH = path.resolve(__dirname, '..', 'config', 'profile.example.json');
const LOCAL_PROFILE_PATH = path.resolve(__dirname, '..', 'config', 'profile.json');

const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example-test.invalid',
  'empresa-demo.org',
  'democo.org',
  'novacomp.org',
  'example-corp.org'
]);

// Synthetic Domain 1 fixture: QA / Argentina (100% fictional candidate).
function buildSyntheticQaConfig(overrides = {}) {
  const base = {
    schemaVersion: 2,
    candidate: {
      name: 'Jordan Test',
      role: 'QA Engineer',
      location: 'Buenos Aires, Argentina',
      englishLevel: 'A2'
    },
    delivery: {
      mode: 'local',
      targetEmail: 'candidate@example-test.invalid',
      ccEmail: '',
      saveLatestHtml: true
    },
    report: {
      title: '🎯 QA Radar Daily',
      roleLabel: 'QA',
      language: 'es',
      locale: 'es-AR',
      introSummary: 'Hola {{name}}, nuevas vacantes de QA detectadas.'
    },
    search: {
      defaultLookbackHours: 36,
      jobQueries: [
        { q: '"QA Manual" OR "QA Automation"', loc: 'Argentina', f_WT: '2,3', defaultCluster: 'ssr', allowPage2: true }
      ],
      postQueries: [
        { id: 'Q1_qa', label: 'QA Hiring', query: '"QA" AND ("buscamos" OR "vacante") AND ("Argentina" OR "remoto")' }
      ]
    },
    filters: {
      role: {
        includeTitlePatterns: [
          '\\bqa\\b',
          '\\bquality\\s+assurance\\b',
          '\\btester\\b',
          '\\btest\\s+engineer\\b',
          '\\bautomation\\s+engineer\\b',
          '\\bsdet\\b',
          '\\btesting\\b'
        ],
        includeTitleContextPairs: [
          {
            primary: '\\b(analyst|analista|engineer|ingeniero|specialist)\\b',
            context: '\\b(qa|testing|quality\\s+assurance|video\\s+streaming)\\b'
          }
        ],
        excludeTitlePatterns: [
          '\\b(alimentos?|food\\s+safety|calidad\\s+alimentaria|iso\\s*9001|haccp|farmac[eé]utic|textil|construcci[oó]n|construction|industrial|obra|hvac|refrigeraci[oó]n)\\b',
          '\\b(qa\\s+lead\\s+clinical|clinical\\s+research|manufacturing|mechanical|electrical)\\b'
        ],
        postRolePatterns: [
          '\\b(qa\\s*(?:manual|automation|engineer|analyst|tester|ssr|sr|jr)?|quality\\s+assurance|tester\\s+(?:manual|automation|qa|software)|sdet)\\b'
        ],
        postExcludePatterns: [
          '\\b(alimentos?|food\\s+safety|control\\s+de\\s+calidad\\s+industrial|textil|obra)\\b'
        ],
        postMultidisciplineStripPatterns: [
          '\\b(?:trabajar|colaborar|interactuar)\\s+(?:junto\\s+a|con)\\s+(?:el\\s+)?equipo\\s+(?:de\\s+)?(?:desarrollo|qa|testing|producto)(?:\\s*(?:,|y|e|\\/)\\s*(?:qa|testing|producto|ux|devops))*\\b'
        ],
        postTitleLinePatterns: [
          '\\b(qa|quality\\s+assurance|tester|sdet|automation)\\b'
        ],
        postTitleFallbackRegex: '\\b((?:Jr\\.?|SSR|Senior|Sr\\.?)?\\s*(?:QA\\s+(?:Manual|Automation|Engineer|Analyst)|Tester\\s+(?:Manual|Automation|QA)|SDET))\\b'
      },
      seniority: {
        defaultCluster: 'ssr',
        excludeClusters: ['sr'],
        clusters: [
          {
            id: 'jr',
            label: 'Junior / Trainee',
            shortLabel: 'Jr',
            emoji: '🟢',
            accentColor: '#059669',
            headingColor: '#047857',
            badgeBg: '#dcfce7',
            badgeColor: '#166534',
            titlePatterns: ['\\b(jr\\.?|junior|trainee|entry[\\s-]?level|pasante)\\b'],
            seniorityFieldPatterns: ['\\b(entry|sin\\s+experiencia|internship|pr[aá]ctica)\\b'],
            minYears: 0,
            maxYears: 2
          },
          {
            id: 'ssr',
            label: 'Semi Senior (SSR)',
            shortLabel: 'SSR',
            emoji: '🔵',
            accentColor: '#2563eb',
            headingColor: '#1e40af',
            badgeBg: '#dbeafe',
            badgeColor: '#1e40af',
            titlePatterns: ['\\b(ssr\\.?|semi[\\s-]?senior|mid[\\s-]?level|intermediate)\\b'],
            seniorityFieldPatterns: ['\\b(associate|intermedio)\\b'],
            minYears: 2,
            maxYears: 4
          },
          {
            id: 'sr',
            label: 'Senior',
            shortLabel: 'Sr',
            emoji: '🟣',
            accentColor: '#7c3aed',
            headingColor: '#6d28d9',
            badgeBg: '#f3e8ff',
            badgeColor: '#6b21a8',
            titlePatterns: ['\\b(sr\\.?|senior|lead|principal|staff)\\b'],
            seniorityFieldPatterns: ['\\b(mid-senior|director|executive)\\b'],
            minYears: 5
          }
        ]
      },
      modality: {
        allowed: ['remote', 'hybrid', 'unspecified']
      },
      location: {
        country: 'Argentina',
        countryFlag: '🇦🇷',
        countryPatterns: ['\\bargentina\\b', '\\barg\\b'],
        localLabel: '🇦🇷 CABA / GBA',
        localRegionPatterns: ['\\b(buenos\\s+aires|caba|amba|gba|palermo|belgrano|microcentro|olivos|vicente\\s+l[oó]pez|san\\s+isidro)\\b'],
        remoteAllowedRegions: [
          { id: 'global', label: '🌐 Remoto Global', patterns: ['\\b(worldwide|from\\s+anywhere|global\\s+team)\\b'] },
          { id: 'latam', label: '🌎 Remoto LATAM', patterns: ['\\b(latam|latin\\s+america|am[eé]rica\\s+latina|hispanoam[eé]rica)\\b'] }
        ],
        localTeamIndicators: ['\\b(equipo\\s+en\\s+argentina|relaci[oó]n\\s+de\\s+dependencia|en\\s+argentina|pesos\\s+argentinos)\\b'],
        excludedLocationTerms: ['c[oó]rdoba', 'rosario', 'mendoza', 'tucum[aá]n', 'mar\\s+del\\s+plata', 'mexico', 'm[eé]xico', 'colombia', 'chile', 'peru', 'per[uú]', 'uruguay', 'madrid', 'spain', 'espa[nñ]a', 'brazil', 'brasil'],
        foreignRestrictionPatterns: ['\\b(must\\s+(?:be\\s+located|reside)\\s+in\\s+(?:the\\s+)?(?:us|usa|mexico|colombia|spain)|(?:us|usa)\\s+citizens?\\s+only)\\b'],
        allowUnspecifiedModalityInCountry: true
      },
      languages: {
        englishPolicy: 'reject_advanced',
        flagEnglishPosting: true,
        nativeLanguageLabel: '🇦🇷 Español (Sin inglés requerido)'
      },
      employment: {
        excludeFreelance: true,
        allowFreelanceFullTime: true,
        excludedCompanies: ['gigplatformx', 'crowdtestlabs']
      }
    },
    matching: {
      defaultRequirements: ['Pruebas funcionales manuales y reporte de bugs'],
      defaultStrengthMessage: 'Buena alineación con perfil QA.',
      defaultGapMessage: 'Fit técnico limpio.',
      englishWarningGapMessage: 'El aviso menciona inglés — prepará resumen técnico breve.',
      strengths: [
        { label: 'Playwright / Cypress', patterns: ['\\bplaywright\\b', '\\bcypress\\b'], message: 'Dominio directo de Playwright/Cypress.' },
        { label: 'Postman / API Testing', patterns: ['\\bpostman\\b', '\\bapi\\s+testing\\b'], message: 'Experiencia en testing de APIs con Postman.' },
        { label: 'SQL', patterns: ['\\bsql\\b'], message: 'Validación de datos con SQL.' }
      ],
      gaps: [
        { label: 'Azure DevOps', patterns: ['\\bazure\\b'], unlessPatterns: ['\\baws\\b'], message: 'Menciona <strong>Azure</strong>.' },
        { label: 'K6 Performance', patterns: ['\\bk6\\b'], message: 'Pide <strong>K6</strong> para performance testing.' }
      ],
      extraRequirements: [
        { label: 'Jira / TestRail', patterns: ['\\bjira\\b', '\\btestrail\\b'] }
      ]
    }
  };
  return { ...base, ...overrides };
}

function makeSnowflakeId(timestampMs) {
  return String((BigInt(Math.floor(timestampMs)) << 22n) | 12345n);
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

console.log('Running LinkedInJobFinder verification suite...\n');

// ═══════════════════════════════════════════════════════════════════════════════
// 1. PROFILE VALIDATION & MISSING CONFIG GUARD
// ═══════════════════════════════════════════════════════════════════════════════

test('Validation: accepts valid profile.example.json', () => {
  const exampleCfg = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
  const res = radar.validateProfileConfig(exampleCfg);
  assert.strictEqual(res.valid, true, `Expected valid example config, errors: ${res.errors.join('; ')}`);
  assert.strictEqual(res.errors.length, 0);
});

test('Validation: accepts synthetic QA profile', () => {
  const res = radar.validateProfileConfig(buildSyntheticQaConfig());
  assert.strictEqual(res.valid, true, `Expected valid QA config, errors: ${res.errors.join('; ')}`);
});

test('Validation: rejects placeholder email when delivery.mode === "gmail"', () => {
  const cfg = buildSyntheticQaConfig({
    delivery: { mode: 'gmail', targetEmail: 'you@example.com', ccEmail: '', saveLatestHtml: true }
  });
  const res = radar.validateProfileConfig(cfg);
  assert.strictEqual(res.valid, false);
  assert.ok(res.errors.some(e => /placeholder/i.test(e)), `Expected placeholder error, got: ${res.errors.join(' | ')}`);
});

test('Validation: rejects postQueries with > 5 boolean operators', () => {
  const cfg = buildSyntheticQaConfig();
  cfg.search.postQueries = [
    { id: 'too_complex', label: 'Bad', query: '"A" AND "B" OR "C" AND "D" OR "E" AND "F" OR "G"' }
  ];
  const res = radar.validateProfileConfig(cfg);
  assert.strictEqual(res.valid, false);
  assert.ok(res.errors.some(e => /boolean operators/i.test(e)), `Expected operator error, got: ${res.errors.join(' | ')}`);
});

test('Validation: rejects postQueries longer than 120 chars', () => {
  const cfg = buildSyntheticQaConfig();
  cfg.search.postQueries = [
    { id: 'too_long', label: 'Long', query: `"${'x'.repeat(121)}"` }
  ];
  const res = radar.validateProfileConfig(cfg);
  assert.strictEqual(res.valid, false);
  assert.ok(res.errors.some(e => /max 120/i.test(e)), `Expected length error, got: ${res.errors.join(' | ')}`);
});

test('Validation: rejects invalid regex in role/location/matching patterns', () => {
  const cfg = buildSyntheticQaConfig();
  cfg.filters.role.includeTitlePatterns.push('[unclosed-regex');
  const res = radar.validateProfileConfig(cfg);
  assert.strictEqual(res.valid, false);
  assert.ok(res.errors.some(e => /invalid regex/i.test(e)), `Expected invalid regex error, got: ${res.errors.join(' | ')}`);
});

test('Missing config guard: loadProfileConfig throws PROFILE_MISSING without fallback', () => {
  assert.throws(
    () => radar.loadProfileConfig('/nonexistent/profile.json'),
    err => err && err.code === 'PROFILE_MISSING'
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. DOMAIN 1: QA / ARGENTINA SYNTHETIC FIXTURE
// ═══════════════════════════════════════════════════════════════════════════════

const qaCfg = buildSyntheticQaConfig();

test('Domain 1 (Role): rejects non-software QA false positives & rescues Video Streaming QA', () => {
  assert.strictEqual(radar.isRelevantRole('QA de Alimentos / Food Safety Analyst', qaCfg), false);
  assert.strictEqual(radar.isRelevantRole('Quality Assurance HVAC Technician', qaCfg), false);
  assert.strictEqual(radar.isRelevantRole('Construction QA Inspector', qaCfg), false);
  assert.strictEqual(radar.isRelevantRole('Manufacturing Quality Assurance Engineer', qaCfg), false);
  assert.strictEqual(radar.isRelevantRole('QA Manual Tester', qaCfg), true);
  assert.strictEqual(radar.isRelevantRole('Analyst - Video Streaming Platform', qaCfg), true);
  assert.strictEqual(radar.isRelevantRole('SDET Automation Engineer', qaCfg), true);
});

test('Domain 1 (English reject_advanced): rescues/rejects accurately', () => {
  const native = radar.analyzeEnglishRequirement('Buscamos QA Manual para equipo en Buenos Aires con Jira y SQL.', 'QA Manual', qaCfg);
  assert.strictEqual(native.level, 'native_none');
  assert.strictEqual(native.shouldReject, false);

  const bilingualBoilerplate = radar.analyzeEnglishRequirement('Sumate a nuestro equipo bilingüe de producto digital.', 'QA Manual', qaCfg);
  assert.strictEqual(bilingualBoilerplate.shouldReject, false);

  const niceToHaveInline = radar.analyzeEnglishRequirement('Requisitos: SQL, Postman. Inglés avanzado deseable.', 'QA Manual', qaCfg);
  assert.strictEqual(niceToHaveInline.shouldReject, false);
  assert.strictEqual(niceToHaveInline.level, 'technical_optional');

  const niceToHaveSection = radar.analyzeEnglishRequirement(
    'Requisitos excluyentes:\n- 2 años en testing manual\n- Postman y SQL\nNice to have:\n- Automatización con Cypress\n- Experiencia en nube AWS\n- Reportes en Jira\n- Inglés avanzado fluido',
    'QA Manual',
    qaCfg
  );
  assert.strictEqual(niceToHaveSection.shouldReject, false);

  const spokenWritten = radar.analyzeEnglishRequirement('Must have strong spoken and written English for daily calls.', 'QA Engineer', qaCfg);
  assert.strictEqual(spokenWritten.level, 'intermediate_mandatory');
  assert.strictEqual(spokenWritten.shouldReject, false);

  const c1Plus = radar.analyzeEnglishRequirement('Requisitos: Inglés C1+ excluyente para trabajar con clientes USA.', 'QA Engineer', qaCfg);
  assert.strictEqual(c1Plus.level, 'advanced_mandatory');
  assert.strictEqual(c1Plus.shouldReject, true);

  const fluent = radar.analyzeEnglishRequirement('Must be fluent in English to collaborate with leadership.', 'QA Automation', qaCfg);
  assert.strictEqual(fluent.level, 'advanced_mandatory');
  assert.strictEqual(fluent.shouldReject, true);
});

test('Domain 1 (Location & Modality): remote/hybrid optional, telecommute, negated onsite, multi-office, foreign post', () => {
  const optHybrid = radar.analyzeLocationAndModality('Buenos Aires, Argentina', '100% remoto o híbrido opcional en Palermo.', 'QA Manual', {}, qaCfg);
  assert.strictEqual(optHybrid.valid, true);
  assert.strictEqual(optHybrid.modality, 'remote');

  const telecommute = radar.analyzeLocationAndModality('Argentina', 'Buscamos QA Manual.', 'QA Manual', { isTelecommute: true }, qaCfg);
  assert.strictEqual(telecommute.valid, true);
  assert.strictEqual(telecommute.modality, 'remote');

  const negatedOnsite = radar.analyzeLocationAndModality('Buenos Aires, Argentina', 'La posición no es presencial. Realizamos eventos presenciales ocasionales.', 'QA Manual', {}, qaCfg);
  assert.strictEqual(negatedOnsite.valid, true);
  assert.notStrictEqual(negatedOnsite.modality, 'onsite');

  const multiOffice = radar.analyzeLocationAndModality('Argentina', 'Oficinas en Buenos Aires y Córdoba. Modalidad híbrida en Buenos Aires.', 'QA Manual', {}, qaCfg);
  assert.strictEqual(multiOffice.valid, true);
  assert.strictEqual(multiOffice.modality, 'hybrid');

  const rejectedOtherCity = radar.analyzeLocationAndModality('Córdoba, Argentina', 'Modalidad híbrida en Córdoba.', 'QA Manual', {}, qaCfg);
  assert.strictEqual(rejectedOtherCity.valid, false);

  const foreignPost = radar.analyzeLocationAndModality('', 'Buscamos QA Manual para posición híbrida en Madrid, España.', '', { isPost: true }, qaCfg);
  assert.strictEqual(foreignPost.valid, false);

  const unconfirmedPost = radar.analyzeLocationAndModality('', 'Buscamos QA Manual para proyecto fintech. Enviar CV.', '', { isPost: true }, qaCfg);
  assert.strictEqual(unconfirmedPost.valid, true);
  assert.strictEqual(unconfirmedPost.origin, 'unconfirmed');
});

test('Domain 1 (Freelance): full-time rescue vs platform/gig reject', () => {
  const ftRescue = radar.isFreelanceOrGig('QA Automation', 'Acme Tech', 'Modalidad freelance o relación de dependencia, jornada completa (full-time).', 'Contrato por obra', qaCfg);
  assert.strictEqual(ftRescue.isFreelance, false);

  const hourlyReject = radar.isFreelanceOrGig('QA Tester', 'StudioX', 'Hourly contract, set your own hours, task-based assignments.', '', qaCfg);
  assert.strictEqual(hourlyReject.isFreelance, true);

  const platformReject = radar.isFreelanceOrGig('QA Engineer', 'GigPlatformX', 'Full-time permanent role in Argentina.', 'Full-time', qaCfg);
  assert.strictEqual(platformReject.isFreelance, true);
  assert.strictEqual(platformReject.isExcludedCompany, true);
});

test('Domain 1 (Cluster): singular "año", company tenure strip, excludeClusters', () => {
  const jrSingular = radar.classifyCluster('QA Analyst', 'ssr', 'Se requiere al menos 1 año de experiencia en testing manual.', '', qaCfg);
  assert.strictEqual(jrSingular, 'jr');

  const tenureStripped = radar.classifyCluster('QA Analyst', 'ssr', 'Somos una empresa líder con más de 15 años de trayectoria en el mercado. Buscamos tester con ganas de aprender.', '', qaCfg);
  assert.strictEqual(tenureStripped, 'ssr');

  const srCluster = radar.classifyCluster('Senior QA Automation Engineer', 'ssr', '5+ años de experiencia.', '', qaCfg);
  assert.strictEqual(srCluster, 'sr');
  assert.strictEqual(radar.isExcludedCluster(srCluster, qaCfg), true);
  assert.strictEqual(radar.isExcludedCluster('jr', qaCfg), false);
});

test('Domain 1 (Signature & JSON-LD): normalizes titles and extracts TELECOMMUTE', () => {
  const s1 = radar.buildJobSignature('Acme Corp', 'QA Manual | REF#1234 Remote');
  const s2 = radar.buildJobSignature('Acme Corp', 'QA Manual TRABAJO REMOTO IRC987');
  assert.strictEqual(s1, s2);

  const html = '<script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE","employmentType":["FULL_TIME"],"applicantLocationRequirements":[{"name":"Argentina"}]}</script>';
  const parsed = radar.parseJsonLdJobPosting(html);
  assert.strictEqual(parsed.isTelecommute, true);
  assert.strictEqual(parsed.employmentType, 'FULL_TIME');
  assert.deepStrictEqual(parsed.applicantLocations, ['Argentina']);
});

test('Domain 1 (Schema v2 migration & rejectedCache TTL 72h)', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const migratedArr = radar.normalizeSeenStore(['1001', '1002'], nowMs);
  assert.strictEqual(migratedArr.schemaVersion, 2);
  assert.ok(migratedArr.jobs['1001'] && migratedArr.jobs['1002']);
  assert.deepStrictEqual(migratedArr.posts, {});
  assert.deepStrictEqual(migratedArr.rejectedCache, {});

  const migratedV1 = radar.normalizeSeenStore({ '2001': { id: '2001', title: 'QA', company: 'X' } }, nowMs);
  assert.strictEqual(migratedV1.schemaVersion, 2);
  assert.ok(migratedV1.jobs['2001']);

  const v2 = radar.normalizeSeenStore({
    schemaVersion: 2,
    jobs: {},
    posts: {},
    rejectedCache: {
      expired: { reason: 'location', expiresAt: new Date(nowMs - 1000).toISOString() },
      active: { reason: 'freelance', expiresAt: new Date(nowMs + 72 * 3600 * 1000).toISOString() }
    }
  }, nowMs);
  assert.strictEqual(v2.rejectedCache.expired, undefined);
  assert.ok(v2.rejectedCache.active);
});

test('Domain 1 (Posts): Snowflake timestamp, #opentowork recruiter vs 1st-person, multidiscipline strip, inferred title', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const recentMs = nowMs - 4 * 3600 * 1000;
  const recentId = makeSnowflakeId(recentMs);
  const decoded = radar.decodeLinkedInActivityTimestamp(recentId, nowMs);
  assert.ok(decoded !== null && Math.abs(decoded - recentMs) < 5, `Expected timestamp near ${recentMs}, got ${decoded}`);

  const recruiterPost = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Lucia Recruiter',
    authorHeadline: 'IT Recruiter',
    text: 'Buscamos QA Manual Semi Senior en Argentina (remoto). Enviar CV a talento@empresa-demo.org #opentowork'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(recruiterPost.status, 'CONFIRMADA');
  assert.ok(recruiterPost.emails.includes('talento@empresa-demo.org'));

  const candidatePost = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Candidato Demo',
    authorHeadline: 'QA Tester',
    text: 'Hola red! Estoy en búsqueda activa de empleo como QA Manual. Comparto mi CV #opentowork'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(candidatePost.status, 'DESCARTADA');
  assert.strictEqual(candidatePost.reason, 'candidate_opentowork');

  const multiDiscPost = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'HR Demo',
    authorHeadline: 'Talent Partner',
    text: 'Buscamos Backend Developer Python para trabajar junto a el equipo de desarrollo, QA y producto en Argentina remoto.'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(multiDiscPost.status, 'DESCARTADA');
  assert.strictEqual(multiDiscPost.reason, 'role_mismatch');

  assert.strictEqual(
    radar.inferPostTitle('Estamos buscando | Argentina - Remoto\nQA Automation Playwright SSR\nEnviar CV', qaCfg),
    'QA Automation Playwright SSR'
  );
  assert.strictEqual(
    radar.inferPostTitle('We are hiring | QA Manual Tester (Fintech)\nRemote Argentina', qaCfg),
    'QA Manual Tester (Fintech)'
  );
});

test('Domain 1 (Cross-dedup & today-job enrichment via processLinkedInPostsFile)', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ljf-test-'));
  const postsPath = path.join(tmpDir, 'posts.json');
  try {
    const todayJob = { id: '4299999999', title: 'QA Manual SSR', company: 'DemoCo' };
    const todayJobsById = new Map([['4299999999', todayJob]]);
    const seenStore = { schemaVersion: 2, jobs: { '4188888888': { id: '4188888888' } }, posts: {}, rejectedCache: {} };
    const payload = {
      status: 'ok',
      posts: [
        {
          activityId: makeSnowflakeId(nowMs - 2 * 3600 * 1000),
          authorName: 'Elena Talent',
          authorHeadline: 'Senior IT Recruiter',
          postUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:1111111111111111111/',
          text: 'Buscamos QA Manual SSR remoto Argentina https://www.linkedin.com/jobs/view/4299999999/ enviar CV a elena@democo.org'
        },
        {
          activityId: makeSnowflakeId(nowMs - 3 * 3600 * 1000),
          authorName: 'Carlos HR',
          authorHeadline: 'Recruiter',
          text: 'Seguimos buscando QA Manual https://www.linkedin.com/jobs/view/4188888888/'
        },
        {
          activityId: makeSnowflakeId(nowMs - 1 * 3600 * 1000),
          authorName: 'Sofia People',
          authorHeadline: 'Tech Recruiter',
          text: 'Buscamos QA Manual SSR 100% remoto Argentina con SQL y Postman. Enviar CV a sofia@novacomp.org'
        }
      ]
    };
    fs.writeFileSync(postsPath, JSON.stringify(payload), 'utf8');
    const result = radar.processLinkedInPostsFile(postsPath, { seenStore, todayJobsById, daysBack: 1, nowMs, config: qaCfg });
    assert.strictEqual(result.enrichedCount, 1);
    assert.strictEqual(todayJob.recruiterPost.authorName, 'Elena Talent');
    assert.deepStrictEqual(todayJob.recruiterPost.emails, ['elena@democo.org']);
    assert.strictEqual(result.confirmedPosts.length, 1);
    assert.strictEqual(result.confirmedPosts[0].authorName, 'Sofia People');
    assert.strictEqual(result.discarded, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Domain 1 (HTML XSS sanitization)', () => {
  assert.strictEqual(radar.escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.strictEqual(radar.sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.strictEqual(radar.sanitizeHttpUrl('https://example.com/job?id=1'), 'https://example.com/job?id=1');
  assert.strictEqual(radar.sanitizeMailto('bad-email"><script>'), '');
  assert.strictEqual(radar.sanitizeMailto('HR@Example-Corp.org'), 'hr@example-corp.org');

  const jobHtml = radar.buildJobCardHtml({
    title: 'QA <img src=x onerror=alert(1)>',
    company: '<b>Evil</b>',
    location: 'Buenos Aires',
    url: 'javascript:alert(2)',
    modality: 'remote',
    modalityLabel: 'Remoto',
    originLabel: 'Argentina',
    englishLabel: 'Español',
    keyReqs: ['<script>xss()</script>'],
    strengths: 'OK',
    gaps: 'OK',
    recruiterPost: {
      authorName: 'Attacker <script>1</script>',
      authorHeadline: 'Recruiter',
      postUrl: 'javascript:alert(3)',
      emails: ['javascript:alert(4)']
    }
  }, qaCfg);
  assert.ok(!/<script>/i.test(jobHtml), 'Rendered job HTML must escape <script>');
  assert.ok(!/<img\s/i.test(jobHtml), 'Rendered job HTML must escape <img>');
  assert.ok(!/javascript:/i.test(jobHtml), 'Rendered job HTML must strip javascript: URLs');

  const postHtml = radar.buildPostCardHtml({
    title: 'QA <svg onload=alert(1)>',
    authorName: '<b>Name</b>',
    authorHeadline: 'HR',
    excerpt: '<script>boom()</script>',
    cluster: 'ssr',
    modality: 'remote',
    modalityLabel: 'Remoto',
    originLabel: 'Argentina',
    englishLabel: 'Español',
    postUrl: 'data:text/html,<script>1</script>',
    emails: ['nope"><img src=x>'],
    atsUrls: ['javascript:evil()'],
    strengths: 'OK',
    gaps: 'OK'
  }, qaCfg);
  assert.ok(!/<script>/i.test(postHtml), 'Rendered post HTML must escape <script>');
  assert.ok(!/<svg\s/i.test(postHtml), 'Rendered post HTML must escape <svg>');
  assert.ok(!/javascript:/i.test(postHtml), 'Rendered post HTML must strip javascript: URLs');
  assert.ok(!/data:text\/html/i.test(postHtml), 'Rendered post HTML must strip data: URLs');
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. DOMAIN 2: NON-QA FIXTURE (profile.example.json — FULLSTACK TS / MADRID)
// ═══════════════════════════════════════════════════════════════════════════════

const exampleCfg = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));

test('Domain 2 (Non-QA profile.example.json): role accept/reject', () => {
  assert.strictEqual(radar.isRelevantRole('Senior Fullstack Engineer (TypeScript / React)', exampleCfg), true);
  assert.strictEqual(radar.isRelevantRole('Full Stack Developer — Node.js & Next.js', exampleCfg), true);
  assert.strictEqual(radar.isRelevantRole('Product Engineer', exampleCfg), true);
  assert.strictEqual(radar.isRelevantRole('Android Kotlin Developer', exampleCfg), false);
  assert.strictEqual(radar.isRelevantRole('Data Scientist', exampleCfg), false);
  assert.strictEqual(radar.isRelevantRole('Senior Technical Recruiter', exampleCfg), false);
  assert.strictEqual(radar.isRelevantRole('WordPress Theme Developer', exampleCfg), false);
});

test('Domain 2 (Non-QA profile.example.json): englishPolicy "any" accepts C1/Fluent', () => {
  const c1 = radar.analyzeEnglishRequirement('C1+ English and fluent communication skills are required.', 'Fullstack Engineer', exampleCfg);
  assert.strictEqual(c1.level, 'advanced_mandatory');
  assert.strictEqual(c1.shouldReject, false);

  const fluent = radar.analyzeEnglishRequirement('Must be fluent in English for international stakeholders.', 'Senior Fullstack', exampleCfg);
  assert.strictEqual(fluent.shouldReject, false);
});

test('Domain 2 (Non-QA profile.example.json): Madrid hybrid + EU/Global remote', () => {
  const madridHybrid = radar.analyzeLocationAndModality('Madrid, Spain', 'Hybrid model: 2 days in our Chamartín office.', 'Fullstack Engineer', {}, exampleCfg);
  assert.strictEqual(madridHybrid.valid, true);
  assert.strictEqual(madridHybrid.modality, 'hybrid');

  const bcnHybrid = radar.analyzeLocationAndModality('Barcelona, Spain', 'Hybrid in Barcelona office.', 'Fullstack Engineer', {}, exampleCfg);
  assert.strictEqual(bcnHybrid.valid, false);

  const euRemote = radar.analyzeLocationAndModality('European Union', 'Fully remote across Europe (CET timezone).', 'Senior Fullstack', {}, exampleCfg);
  assert.strictEqual(euRemote.valid, true);
  assert.strictEqual(euRemote.modality, 'remote');
  assert.strictEqual(euRemote.origin, 'eu');

  const globalRemote = radar.analyzeLocationAndModality('Spain', '100% remote, work from anywhere worldwide.', 'Staff Engineer', {}, exampleCfg);
  assert.strictEqual(globalRemote.valid, true);
  assert.strictEqual(globalRemote.origin, 'global');

  const usOnlyRemote = radar.analyzeLocationAndModality('United States', 'Remote. Must reside in the US. US citizens only.', 'Fullstack Engineer', {}, exampleCfg);
  assert.strictEqual(usOnlyRemote.valid, false);
});

test('Domain 2 (Non-QA profile.example.json): classifies mid / senior / staff clusters', () => {
  assert.strictEqual(radar.classifyCluster('Mid-Level Fullstack Developer', 'senior', '', '', exampleCfg), 'mid');
  assert.strictEqual(radar.classifyCluster('Fullstack Developer', 'senior', '2 years of experience with React.', '', exampleCfg), 'mid');
  assert.strictEqual(radar.classifyCluster('Senior Fullstack Engineer', 'mid', '5 years of experience with Node.js.', '', exampleCfg), 'senior');
  assert.strictEqual(radar.classifyCluster('Staff Engineer — TypeScript', 'senior', '', '', exampleCfg), 'staff');
  assert.strictEqual(radar.classifyCluster('Fullstack Engineer', 'mid', '9+ years of experience building distributed systems.', '', exampleCfg), 'staff');
});

test('Domain 2 (Non-QA profile.example.json): dynamic HTML has ZERO domain-1 leakage strings', () => {
  const clustersMap = {
    mid: [{
      title: 'Mid Fullstack TypeScript Developer',
      company: 'IberiaCloud',
      location: 'Madrid, Spain',
      url: 'https://www.linkedin.com/jobs/view/1234567890/',
      modality: 'hybrid',
      modalityLabel: '🏢 Hybrid',
      originLabel: '🇪🇸 Madrid, Spain',
      englishLabel: '🇬🇧 English: Advanced',
      keyReqs: ['TypeScript', 'React', 'Node.js'],
      strengths: 'Strong match with TypeScript and React.',
      gaps: 'Review Kubernetes deployments.'
    }],
    senior: [],
    staff: []
  };
  const html = radar.buildNewsletterHtml(clustersMap, 1, 'Monday, 10 June 2026', [], {
    queriesSucceeded: 5, queriesTotal: 5, cardsScanned: 20, totalDiscarded: 12, postsStatus: 'disabled', postsConfirmed: 0, postsEnriched: 0
  }, exampleCfg);
  assert.ok(html.includes('Mid-Level'), 'Expected dynamic Mid-Level cluster heading');
  assert.ok(html.includes('Senior'), 'Expected dynamic Senior cluster heading');
  assert.ok(html.includes('Staff / Tech Lead'), 'Expected dynamic Staff / Tech Lead cluster heading');
  assert.ok(html.includes('IberiaCloud'), 'Expected synthetic job card');
  assert.ok(!/\bQA\b/i.test(html), 'Non-QA HTML must contain ZERO "QA" strings');
  assert.ok(!/Jordan Test/i.test(html), 'Non-QA HTML must contain ZERO Domain 1 synthetic candidate strings');
  assert.ok(!/Buenos Aires|Argentina/i.test(html), 'Non-QA HTML must contain ZERO Domain 1 location strings');
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3B. CHAT DELIVERY, --HELP & POST FILTER REGRESSION TESTS
// ═══════════════════════════════════════════════════════════════════════════════

test('CLI --help exits 0 without requiring profile.json', () => {
  const scriptPath = path.join(__dirname, 'job-radar.js');
  const out = execFileSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.ok(/Usage:/i.test(out), 'Expected Usage header in --help output');
  assert.ok(/--chat/.test(out), 'Expected --chat flag in --help output');
  assert.ok(/--output-md/.test(out), 'Expected --output-md flag in --help output');
});

test('Delivery mode "chat": validates with empty targetEmail and renders clean Markdown', () => {
  const cfg = buildSyntheticQaConfig({
    delivery: { mode: 'chat', targetEmail: '', ccEmail: '', saveLatestHtml: true }
  });
  const res = radar.validateProfileConfig(cfg);
  assert.strictEqual(res.valid, true, `Expected valid chat config, errors: ${res.errors.join('; ')}`);

  const md = radar.buildNewsletterMarkdown(
    {
      jr: [{
        title: 'QA Manual Jr',
        company: 'DemoCo',
        location: 'Buenos Aires, Argentina',
        url: 'https://www.linkedin.com/jobs/view/1234567890/',
        modality: 'remote',
        modalityLabel: '🏠 Remoto',
        originLabel: '🇦🇷 Buenos Aires, AR',
        englishLabel: '🇦🇷 Español',
        keyReqs: ['Postman', 'SQL'],
        strengths: 'Dominio directo de <strong>Postman</strong>.<br>• Validación SQL.',
        gaps: 'Pide <strong>K6</strong>.',
        recruiterPost: {
          authorName: 'Lucia HR',
          authorHeadline: 'Recruiter',
          postUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:7500000000000000000/',
          emails: ['hr@democo.org']
        }
      }],
      ssr: []
    },
    1,
    'miércoles, 10 de junio de 2026',
    [{
      title: 'QA Automation Engineer',
      authorName: 'Alex Talent',
      authorHeadline: 'IT Recruiter',
      excerpt: 'Buscamos QA Automation remoto.',
      cluster: 'ssr',
      modality: 'remote',
      modalityLabel: '🏠 Remoto',
      originLabel: '🌎 Remoto LATAM',
      englishLabel: '🇦🇷 Español',
      postUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:7500000000000000001/',
      emails: ['jobs@novacomp.org'],
      atsUrls: ['https://example.com/apply'],
      strengths: 'Buen match con <strong>Playwright</strong>.',
      gaps: 'Fit técnico limpio.'
    }],
    { queriesSucceeded: 5, queriesTotal: 5, cardsScanned: 40, totalDiscarded: 20, postsStatus: 'ok', postsConfirmed: 1, postsEnriched: 1 },
    cfg
  );
  assert.ok(md.includes('# 🎯 QA Radar Daily'), 'Expected report heading');
  assert.ok(md.includes('**Postman**'), 'Expected bold Markdown conversion');
  assert.ok(md.includes('jobs@novacomp.org'), 'Expected recruiter email');
  assert.ok(md.includes('Telemetría:'), 'Expected telemetry footer');
  assert.ok(!/<(?:strong|br|div|span)\b/i.test(md), 'Markdown output must not contain raw HTML tags');

  const noJobsMd = radar.buildNoJobsMarkdown('miércoles, 10 de junio de 2026', null, cfg);
  assert.ok(noJobsMd.includes('Sin novedades hoy'), 'Expected empty state heading');
});

test('Bug 1 (Posts #OpenToWork): rejects Unicode-bold and ES/EN job-seeker posts, preserves recruiter', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const recentId = makeSnowflakeId(nowMs - 2 * 3600 * 1000);

  const unicodeOpenToWork = radar.classifyLinkedInPost({
    activityId: null,
    postedRelative: '19m',
    authorName: 'Candidate Unicode',
    authorHeadline: 'Immediate Joiner | QA Automation | Playwright',
    text: '𝗔 𝗻𝗲𝘄 𝗰𝗵𝗮𝗽𝘁𝗲𝗿! 𝗜\'𝗺 𝗢𝗽𝗲𝗻 𝘁𝗼 𝗪𝗼𝗿𝗸. 𝗛𝗲𝗿𝗲 𝗮𝗿𝗲 𝘁𝗵𝗲 𝗿𝗼𝗹𝗲𝘀 𝗜\'𝗺 𝗼𝗽𝗲𝗻 𝘁𝗼: QA Automation Engineer. Remote. If your organisation is hiring, happy to share my CV.'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(unicodeOpenToWork.status, 'DESCARTADA');
  assert.strictEqual(unicodeOpenToWork.reason, 'candidate_opentowork');

  const esCandidate1 = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Candidate ES 1',
    authorHeadline: 'QA Analyst',
    text: 'Hola red! Estoy en búsqueda laboral activa como QA Manual & Automation. CV actualizado disponible para compartir. Si sabés de alguna vacante escribime.'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(esCandidate1.status, 'DESCARTADA');
  assert.strictEqual(esCandidate1.reason, 'candidate_opentowork');

  const esCandidate2 = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Candidate ES 2',
    authorHeadline: 'QA Automation Engineer',
    text: 'Estoy en búsqueda de nuevas oportunidades laborales! Actualmente estoy buscando oportunidades como QA Automation Engineer.'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(esCandidate2.status, 'DESCARTADA');
  assert.strictEqual(esCandidate2.reason, 'candidate_opentowork');

  const recruiterHashtag = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Recruiter Valid',
    authorHeadline: 'Talent Acquisition',
    text: 'Buscamos QA Automation Semi Senior en Argentina (remoto). Enviar CV a hr@empresa-demo.org #opentowork'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(recruiterHashtag.status, 'CONFIRMADA');
});

test('Bug 2 (Posts geography & language): rejects Dubai/Arabic, Vietnamese, India hybrid, #Colombia remote & unconfirmed EN; accepts #LATAM', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const recentId = makeSnowflakeId(nowMs - 2 * 3600 * 1000);

  const dubaiArabic = radar.classifyLinkedInPost({
    activityId: null,
    postedRelative: '4h',
    authorName: 'Agency A',
    text: 'WE ARE HIRING | Senior QA Automation Engineer – Arabic Testing\n• Location: Dubai, UAE\n• Mandatory: Arabic Language Testing Experience\nSend CV to hr@example.org'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(dubaiArabic.status, 'DESCARTADA');

  const vietnamese = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Recruiter VN',
    text: '[HCM] SENIOR QA ENGINEER\n• Nơi làm việc: HCM\nTuyển 2 Senior QA Engineer đảm bảo chất lượng web, mobile, desktop. Gửi CV tiếng Anh.'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(vietnamese.status, 'DESCARTADA');
  assert.strictEqual(vietnamese.reason, 'foreign_script_or_language');

  const indiaHybrid = radar.classifyLinkedInPost({
    activityId: null,
    postedRelative: '4h',
    authorName: 'HR IN',
    text: 'We are Hiring: QA Automation Engineer / SDET\n📍 Location: Cyber City, Gurgaon\nWork Mode: Hybrid (Mon–Thu from Office)\nSend CV to hr@example.org'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(indiaHybrid.status, 'DESCARTADA');

  const colombiaRemote = radar.classifyLinkedInPost({
    activityId: recentId,
    authorName: 'Recruiter CO',
    text: 'VACANTE 100% REMOTO\nEstamos buscando QA Automation Engineer con Playwright y Postman.\n#Hiring #QAAutomation #Colombia'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(colombiaRemote.status, 'DESCARTADA');

  const unconfirmedEn = radar.classifyLinkedInPost({
    activityId: null,
    postedRelative: '30m',
    authorName: 'Unknown Corp',
    text: 'We are Hiring: QA Engineer (Test Automation)\nWe are looking for a proactive QA Engineer to work with our engineering team on Selenium, Playwright, SQL and API testing. Share your CV at hr@example.org'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(unconfirmedEn.status, 'DESCARTADA');

  const latamPost = radar.classifyLinkedInPost({
    activityId: null,
    postedRelative: '8h',
    authorName: 'LATAM Recruiter',
    authorHeadline: 'Hiring New Talents',
    text: 'We are Hiring | LATAM Opportunities | DemoCo\n1. Senior Java Developer\n2. QA Automation Engineer\nPlaywright / Cypress, API Testing, SQL\n📍 Location: Candidate MUST be in #LATAM\nShare CV at hr@example.org'
  }, { daysBack: 1, nowMs }, qaCfg);
  assert.strictEqual(latamPost.status, 'CONFIRMADA');
  assert.strictEqual(latamPost.origin, 'latam');
  assert.strictEqual(latamPost.modality, 'remote');
  assert.strictEqual(latamPost.title, 'QA Automation Engineer');
});

test('Bug 3 & 4 (Posts hash:<textHash> dedup & multi-vacancy title extraction)', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  assert.strictEqual(
    radar.inferPostTitle('We\'re Hiring | LATAM Opportunities | DemoCo\n1. Senior Java Full-Stack Engineer\n2. Java Developer\n3. QA Automation Engineer\nPlaywright / Cypress', qaCfg),
    'QA Automation Engineer'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ljf-hash-'));
  const postsPath = path.join(tmpDir, 'posts.json');
  try {
    const postWithoutId = {
      activityId: null,
      postedRelative: '2h',
      authorName: 'Talent Partner',
      authorHeadline: 'IT Recruiter',
      text: 'We are Hiring | QA Automation Engineer | Remote – LATAM\nEligible: Argentina, Chile, Uruguay.\nSend CV to hr@novacomp.org'
    };
    fs.writeFileSync(postsPath, JSON.stringify({ status: 'ok', posts: [postWithoutId] }), 'utf8');

    const store = { schemaVersion: 2, jobs: {}, posts: {}, rejectedCache: {} };
    const run1 = radar.processLinkedInPostsFile(postsPath, { seenStore: store, daysBack: 1, nowMs, config: qaCfg });
    assert.strictEqual(run1.confirmedPosts.length, 1);
    const p = run1.confirmedPosts[0];
    assert.ok(p.persistenceKey.startsWith('hash:'), `Expected hash: persistenceKey, got "${p.persistenceKey}"`);

    // Simulate persistence across runs
    store.posts[p.persistenceKey] = {
      postId: p.persistenceKey,
      authorName: p.authorName,
      title: p.title,
      cluster: p.cluster,
      contactEmails: [],
      atsUrls: [],
      linkedJobIds: [],
      textHash: '',
      sentAt: new Date(nowMs).toISOString()
    };

    const run2 = radar.processLinkedInPostsFile(postsPath, { seenStore: store, daysBack: 1, nowMs, config: qaCfg });
    assert.strictEqual(run2.confirmedPosts.length, 0, 'Repeated activityId:null post must be deduplicated via hash:<textHash>');
    assert.strictEqual(run2.discarded, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. PII & GITIGNORE HYGIENE
// ═══════════════════════════════════════════════════════════════════════════════

test('Hygiene: .gitignore ignores local profile.json and data/seen_jobs.json', () => {
  const giPath = path.join(REPO_ROOT, '.gitignore');
  assert.ok(fs.existsSync(giPath), '.gitignore must exist');
  const giContent = fs.readFileSync(giPath, 'utf8');
  assert.ok(giContent.includes('skills/linkedin-search-job/config/profile.json'));
  assert.ok(giContent.includes('skills/linkedin-search-job/data/'));

  const out = execFileSync(
    'git',
    ['-C', REPO_ROOT, 'check-ignore', '-v', 'skills/linkedin-search-job/config/profile.json', 'skills/linkedin-search-job/data/seen_jobs.json'],
    { encoding: 'utf8' }
  );
  assert.ok(out.includes('skills/linkedin-search-job/config/profile.json'), 'profile.json must be gitignored');
  assert.ok(out.includes('skills/linkedin-search-job/data/seen_jobs.json'), 'data/seen_jobs.json must be gitignored');
});

test('Hygiene: zero local-profile PII, home paths, or real emails in non-ignored files', () => {
  const listRaw = execFileSync(
    'git',
    ['-C', REPO_ROOT, 'ls-files', '--others', '--cached', '--exclude-standard'],
    { encoding: 'utf8' }
  );
  const files = listRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  assert.ok(files.length > 0, 'Expected non-ignored repo files to scan');

  // Dynamic local-profile leak check (active whenever a real local profile.json exists).
  const dynamicForbidden = [];
  if (fs.existsSync(LOCAL_PROFILE_PATH)) {
    const localCfg = JSON.parse(fs.readFileSync(LOCAL_PROFILE_PATH, 'utf8'));
    const fullName = String(localCfg?.candidate?.name || '').trim();
    if (fullName) {
      dynamicForbidden.push(fullName);
      for (const word of fullName.split(/\s+/)) {
        if (word.length >= 4) dynamicForbidden.push(word);
      }
    }
    const targetEmail = String(localCfg?.delivery?.targetEmail || '').trim();
    if (targetEmail) dynamicForbidden.push(targetEmail);
    const ccEmail = String(localCfg?.delivery?.ccEmail || '').trim();
    if (ccEmail) dynamicForbidden.push(ccEmail);
  }
  const uniqueDynamic = [...new Set(dynamicForbidden.map(s => s.toLowerCase()))];

  const winHomeRe = /[A-Za-z]:\\Users\\[^\\\s"'`]+/i;
  const macHomeRe = /(?:^|[\s"'`])\/Users\/[a-z0-9._-]+/i;
  const emailRe = /[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/gi;

  const hits = [];
  for (const rel of files) {
    const full = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) continue;
    const content = fs.readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const lower = line.toLowerCase();
      for (const secret of uniqueDynamic) {
        if (lower.includes(secret)) {
          hits.push(`${rel}:${idx + 1}: matched local profile value`);
        }
      }
      if (winHomeRe.test(line)) {
        hits.push(`${rel}:${idx + 1}: contains Windows user home path`);
      }
      if (macHomeRe.test(line)) {
        hits.push(`${rel}:${idx + 1}: contains macOS user home path`);
      }
      let m;
      emailRe.lastIndex = 0;
      while ((m = emailRe.exec(line)) !== null) {
        const domain = m[1].toLowerCase();
        if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
          hits.push(`${rel}:${idx + 1}: non-synthetic email domain "${domain}"`);
        }
      }
    });
  }
  assert.strictEqual(hits.length, 0, `Found privacy issues:\n${hits.join('\n')}`);
});

// ═══════════════════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════════════════

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed}).`);
if (failed > 0) process.exit(1);
