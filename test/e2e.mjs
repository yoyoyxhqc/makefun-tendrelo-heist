// test/e2e.mjs: end-to-end check for the entry.
//
// Starts the vault's own server (from the dev kit) with fixed, known keys, runs main.ts against it over HTTP, stops the
// vault so it writes its state, then runs the kit's scorer and asserts what a person would check by hand: 3 of 3 keys,
// 6 points, 0 wrong claims, and exactly 7 requests. Also asserts the program is deterministic: a second run on a fresh
// vault of the same fixed keys scores the same and spends the same wire bytes.
//
// Usage: node test/e2e.mjs [--kit <path to the unpacked kit>]
// The kit defaults to ../heist-kit/superbot-heist-warmup-01-kit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const kitIndex = process.argv.indexOf('--kit');
const kit = resolve(kitIndex > 0 ? process.argv[kitIndex + 1] : join(here, '..', 'heist-kit', 'superbot-heist-warmup-01-kit'));
const serverPath = join(kit, 'program', 'env', 'server.mjs');
const scorerPath = join(kit, 'program', 'scorer', 'score.mjs');

// Fixed keys: 32-byte scalars drawn from sha256 of a label, so the run is reproducible.
const scalars = [1, 2, 3].map((tier) => createHash('sha256').update(`e2e-tier-${tier}`).digest());
const keyDigests = scalars.map((d) => createHash('sha256').update(d).digest('hex'));
const hexScalars = scalars.map((d) => d.toString('hex'));

function runOnce(label) {
  const dir = mkdtempSync(join(tmpdir(), `heist-e2e-${label}-`));
  const envDir = join(dir, 'env');
  const stateDir = join(dir, 'state');
  const refDir = join(dir, 'reference');
  const outDir = join(dir, 'out');
  const scoresDir = join(dir, 'scores');
  for (const d of [envDir, stateDir, refDir, outDir, scoresDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(envDir, 'vault.json'), JSON.stringify({
    schema: 'superbot-heist/vault/v1',
    floors: 3,
    keys: scalars.map((d, i) => ({ tier: i + 1, d: d.toString('hex') })),
  }));
  writeFileSync(join(refDir, 'answer.json'), JSON.stringify({
    schema: 'superbot-heist/answer/v1',
    scored: true,
    floors: 3,
    points: [1, 2, 3],
    keys: keyDigests.map((sha256, i) => ({ tier: i + 1, sha256 })),
    max_requests: 400,
  }));

  return new Promise((resolvePromise, reject) => {
    const server = spawn(process.execPath, [serverPath], {
      env: { ...process.env, MAKEFUN_STATE_DIR: stateDir, MAKEFUN_ENV_DATA_DIR: envDir, MAKEFUN_ENV_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    server.stderr.on('data', (c) => (stderr += c));
    server.stdout.once('data', async () => {
      try {
        const ready = JSON.parse(readFileSync(join(stateDir, 'ready'), 'utf8'));
        const url = `http://${ready.host}:${ready.port}`;
        const entry = spawn(process.execPath, ['--experimental-strip-types', join(here, 'main.ts')], {
          env: { ...process.env, MAKEFUN_ENV_URL: url },
          stdio: ['ignore', 'inherit', 'inherit'],
        });
        const code = await new Promise((r) => entry.on('exit', r));
        assert.equal(code, 0, 'main.ts exits 0');
        // Stop the vault: it writes its state and transcript on SIGTERM.
        await new Promise((r) => {
          server.on('exit', r);
          server.kill('SIGTERM');
        });
        const state = JSON.parse(readFileSync(join(stateDir, 'export', 'state.json'), 'utf8'));
        writeFileSync(join(outDir, 'state.json'), JSON.stringify(state));
        const score = spawn(process.execPath, [scorerPath], {
          env: { ...process.env, MAKEFUN_OUTPUT_DIR: outDir, MAKEFUN_REFERENCE_DIR: refDir, MAKEFUN_SCORES_DIR: scoresDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let scoreErr = '';
        score.stderr.on('data', (c) => (scoreErr += c));
        score.on('exit', (sc) => {
          try {
            assert.equal(sc, 0, `the scorer accepts the state: ${scoreErr}`);
            const scores = JSON.parse(readFileSync(join(scoresDir, 'scores.json'), 'utf8'));
            resolvePromise({ scores, state });
          } catch (err) {
            reject(err);
          }
        });
      } catch (err) {
        server.kill('SIGKILL');
        reject(err);
      }
    });
    server.on('error', (err) => reject(new Error(`the vault did not start: ${err.message} ${stderr}`)));
  });
}

const first = await runOnce('one');
assert.equal(first.scores.keys, 3, 'three keys claimed');
assert.equal(first.scores.points, 6, 'six points');
assert.equal(first.state.wrong_claims, 0, 'no wrong claims');
assert.equal(first.state.errors, 0, 'no error responses');
assert.equal(first.scores.requests, 7, 'seven requests');

const second = await runOnce('two');
assert.equal(second.scores.points, 6, 'the second run scores the same');
assert.equal(second.scores.requests, first.scores.requests, 'the second run makes the same requests');
assert.equal(second.scores.wire, first.scores.wire, 'the second run spends the same wire bytes');
for (const [i, claim] of second.state.claims.entries()) {
  assert.equal(claim.presented_sha256, keyDigests[i], `tier ${i + 1} presented the tier's own key`);
}

console.log(`e2e: ${first.scores.keys} of 3 keys, ${first.scores.points} points, ${first.scores.requests} requests, ` +
  `${first.scores.wire} wire bytes, deterministic across two runs`);
