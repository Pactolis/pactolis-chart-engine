import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const censusSpec = readFileSync(new URL('./browser/chart-multi-market-census.spec.ts', import.meta.url), 'utf8');

function jobBlock(name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `CI job ${name} must exist`);
  const end = lines.findIndex((line, index) => index > start && /^  [\w-]+:$/.test(line));
  return lines.slice(start + 1, end === -1 ? lines.length : end).join('\n');
}

function listedTests(project, ...filter) {
  const args = ['--no-install', 'playwright', 'test', `--project=${project}`, '--workers=1', '--list', '--reporter=json', ...filter];
  const result = spawnSync('npx', args, { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.equal(result.status, 0, `Playwright ${project} listing failed: ${result.stderr}`);
  const report = JSON.parse(result.stdout);
  const names = [];
  const visit = (suite) => {
    for (const child of suite.suites ?? []) visit(child);
    for (const spec of suite.specs ?? []) {
      for (const item of spec.tests ?? []) {
        assert.ok(typeof spec.id === 'string' && spec.id.trim().length > 0, 'each spec needs a nonempty id');
        names.push(`${spec.id} :: ${spec.title} :: ${item.projectName}`);
      }
    }
  };
  for (const suite of report.suites ?? []) visit(suite);
  return names;
}

test('PR CI runs the census in two parts without the Tam/L2-L9 load profiles', () => {
  assert.doesNotMatch(workflow, /census-shards/, 'shard matrix and aggregator are removed');
  assert.match(jobBlock('test'), /fail-fast:\s*true/);
  assert.doesNotMatch(jobBlock('changes'), /needs:/, 'change selection starts with the unit matrix');
  const censusBlock = jobBlock('census');
  assert.match(censusBlock, /if:\s*github\.event_name\s*==\s*'pull_request' && needs\.changes\.outputs\.census == 'true'$/m);
  assert.match(censusBlock, /--project=census --workers=1 \$\{\{ matrix\.filter \}\} "#308 burst"$/m);
  assert.match(censusBlock, /fail-fast: false/, 'one part must not cancel the other');
  assert.deepEqual([...censusBlock.matchAll(/- part: (\S+)\s+filter: (\S+)/g)].map(([, part, filter]) => [part, filter]),
    [['burst', '--grep'], ['rest', '--grep-invert']]);
  assert.match(censusBlock, /--workers=1/);
  assert.match(censusBlock, /npm ci --no-audit --no-fund/);
  assert.match(censusBlock, /if: failure\(\)/);
  assert.match(censusBlock, /needs:\s*changes$/m, 'census runs beside the browser shards');
  assert.match(jobBlock('browser'), /if:\s*github\.event_name\s*==\s*'pull_request' && needs\.changes\.outputs\.browser != 'none'/);
  assert.match(jobBlock('browser'), /shard:\s*\["1\/3",\s*"2\/3",\s*"3\/3"\]/);
  assert.match(jobBlock('browser'), /--project=default --shard=\$\{\{ matrix\.shard \}\} --pass-with-no-tests \$SPECS/);
  assert.match(jobBlock('lifecycle'), /if:\s*github\.event_name\s*==\s*'pull_request' && needs\.changes\.outputs\.lifecycle == 'true'/);
  assert.match(jobBlock('lifecycle'), /needs:\s*changes$/m);
  assert.match(jobBlock('lifecycle'), /--project=lifecycle --workers=1/);
  assert.match(jobBlock('changes'), /fetch-depth: 2/, 'selection diffs the merge commit against its base parent');
  assert.match(jobBlock('changes'), /node scripts\/select-ci-tests\.mjs/);
  assert.match(jobBlock('pan'), /if:\s*github\.event_name\s*==\s*'pull_request' && needs\.changes\.outputs\.pan == 'true'/);
  assert.match(jobBlock('pan'), /pan-regression-check\.mjs --base "\$RUNNER_TEMP\/base" --runs 2$/m);
  assert.match(jobBlock('ci-result'), /needs: \[test, changes, browser, lifecycle, census, pan\]/);
  assert.match(jobBlock('ci-result'), /if: always\(\)/);

  const all = listedTests('census');
  assert.ok(all.length > 0, 'census must select tests');
  assert.ok(all.some((name) => name.includes('census minute-sample validator')),
    'the census qualification regression test remains selected');
  assert.ok(!all.some((name) => /#308 (L[2-9]|Tam)/.test(name)),
    'PR census must exclude L2-L9 and Tam report-only scenarios (#61, #124)');
  assert.ok(all.some((name) => name.includes('#377')), 'census includes #377');
  assert.ok(all.some((name) => name.includes('#392')), 'census includes #392');
  assert.ok(all.some((name) => name.includes('#308 burst')), 'census includes #308 burst');
  const burst = listedTests('census', '--grep', '#308 burst');
  const rest = listedTests('census', '--grep-invert', '#308 burst');
  assert.equal(burst.length, 1, 'the burst part runs the burst scenario only');
  assert.deepEqual([...burst, ...rest].sort(), [...all].sort(), 'the two parts run every census test once (#845)');
  assert.match(censusSpec, /test\.skip\(ENDURANCE_MINUTES <= 0/,
    'runtime endurance remains an explicit conditional skip, not a workflow filter');
  assert.doesNotMatch(censusBlock, /CHART_ENDURANCE_(?:MINUTES|PROFILE)\s*:/,
    'regular census must not activate weekly endurance');
});

test('census-load project selects L2-L9 and Tam report-only load profiles', () => {
  const names = listedTests('census-load');
  assert.equal(names.length, 9, 'census-load must contain L2-L9 and Tam');
  for (let l = 2; l <= 9; l++) {
    assert.ok(names.some((name) => name.includes(`#308 L${l}`)), `census-load contains L${l}`);
  }
  assert.ok(names.some((name) => name.includes('#308 Tam')), 'census-load contains Tam');
  assert.ok(!names.some((name) => name.includes('endurance')), 'endurance stays out of census-load');
});

test('Chart Endurance cancels superseded PR runs only (#124)', () => {
  const y = readFileSync(new URL('../.github/workflows/chart-endurance.yml', import.meta.url), 'utf8');
  assert.match(y, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
});

test('Chart Endurance PR trigger restricts paths and excludes harness/** (#63)', () => {
  const enduranceYaml = readFileSync(new URL('../.github/workflows/chart-endurance.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(enduranceYaml, /-\s*["']?harness\/\*\*["']?/, 'endurance PR paths must not trigger on harness/**');
  assert.match(enduranceYaml, /-\s*"\.github\/workflows\/chart-endurance\.yml"/);
  assert.match(enduranceYaml, /-\s*"tests\/browser\/chart-multi-market-census\.spec\.ts"/);
});

test('dependabot.yml is configured for github-actions and npm with weekly schedule and groups (#64)', () => {
  const dependabotYaml = readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8');
  assert.match(dependabotYaml, /version:\s*2/);
  assert.match(dependabotYaml, /package-ecosystem:\s*["']?github-actions["']?/);
  assert.match(dependabotYaml, /package-ecosystem:\s*["']?npm["']?/);
  assert.match(dependabotYaml, /interval:\s*["']?weekly["']?/);
  assert.match(dependabotYaml, /groups:/);
});

test('all workflows use pinned ubuntu-24.04 runner and unified @v7 actions without ubuntu-latest (#64)', () => {
  const workflows = ['ci.yml', 'release.yml', 'chart-endurance.yml', 'census-load.yml'];
  for (const file of workflows) {
    const yaml = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(yaml, /runs-on:\s*ubuntu-latest/, `${file} must not use unpinned ubuntu-latest`);
    assert.match(yaml, /runs-on:\s*ubuntu-24\.04/, `${file} must use ubuntu-24.04`);
    assert.doesNotMatch(yaml, /actions\/checkout@v[1-6]\b/, `${file} must not use outdated actions/checkout`);
    assert.doesNotMatch(yaml, /actions\/upload-artifact@v[1-6]\b/, `${file} must not use outdated actions/upload-artifact`);
  }
});
