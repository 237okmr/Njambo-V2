#!/usr/bin/env node
/**
 * Lanceur de tests unitaires pour Njambo Kora.
 *
 * Découvre automatiquement tous les fichiers `*.test.*` dans `src/`, `server/` et `scripts/`
 * (en excluant `tests/safari/`), puis exécute les tests TypeScript via `tsx` et les tests JS natifs.
 *
 * Usage :
 *   node scripts/run-tests.mjs          Exécute tous les tests unitaires
 *   node scripts/run-tests.mjs --fast   Exclut les tests fuzz longs (> 2 min)
 *   node scripts/run-tests.mjs --list   Affiche les fichiers détectés sans exécuter
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'server', 'scripts'];
const IGNORE_DIRS = new Set(['node_modules', 'dist', '.git']);
const TEST_FILE_RE = /\.test\.(ts|mts|js|mjs|cjs)$/;

const SLOW_FUZZ_TESTS = new Set([
  'server/engine/relayRule.test.ts',
  'server/engine/serverGameEngine.settlement.test.ts',
]);

const args = new Set(process.argv.slice(2));
const fastMode = args.has('--fast');
const listOnly = args.has('--list');

function collectTests(dirAbs, results) {
  if (!fs.existsSync(dirAbs)) return;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORE_DIRS.has(entry.name)) {
        collectTests(path.join(dirAbs, entry.name), results);
      }
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      const rel = path.relative(ROOT, path.join(dirAbs, entry.name)).split(path.sep).join('/');
      results.push(rel);
    }
  }
}

const allTests = [];
for (const dir of SCAN_DIRS) {
  collectTests(path.join(ROOT, dir), allTests);
}
allTests.sort();

const selectedTests = fastMode
  ? allTests.filter((file) => !SLOW_FUZZ_TESTS.has(file))
  : allTests;

if (selectedTests.length === 0) {
  console.error('[tests] Aucun fichier de test détecté.');
  process.exit(1);
}

if (listOnly) {
  console.log(`[tests] ${selectedTests.length} fichier(s) sélectionné(s)${fastMode ? ' (--fast)' : ''} :`);
  for (const file of selectedTests) {
    console.log(file);
  }
  process.exit(0);
}

const excludedCount = allTests.length - selectedTests.length;
if (fastMode) {
  console.log(`[tests] Mode rapide (--fast) : ${selectedTests.length} fichier(s), ${excludedCount} test(s) fuzz exclu(s)`);
} else {
  console.log(`[tests] Mode complet : ${selectedTests.length} fichier(s)`);
}

const tsFiles = selectedTests.filter((f) => /\.(ts|mts)$/.test(f));
const jsFiles = selectedTests.filter((f) => /\.(js|mjs|cjs)$/.test(f));

function runBatch(nodeArgs) {
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error('[tests] Erreur lors du lancement des tests :', result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (tsFiles.length > 0) {
  runBatch(['--import', 'tsx', '--test', ...tsFiles]);
}

if (jsFiles.length > 0) {
  runBatch(['--test', ...jsFiles]);
}
