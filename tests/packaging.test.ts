/**
 * Packaging checks.
 *
 * The rule catalogue lives outside the build output, so `__dirname` points
 * somewhere different depending on whether the code runs from `src/` or from
 * `dist/src/`. That difference is invisible to every test that runs through
 * ts-node — it only shows up in the built image, at runtime, as a failing
 * activity. These tests pin the resolution behaviour instead.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configPath, loadRuleCatalogue } from '../src/config/rules';

const repoRoot = path.resolve(__dirname, '..');

afterEach(() => {
  delete process.env.RULES_CONFIG_PATH;
  loadRuleCatalogue(true);
});

test('the catalogue resolves when running from source', () => {
  expect(existsSync(configPath())).toBe(true);
  expect(loadRuleCatalogue(true).length).toBeGreaterThan(0);
});

test('RULES_CONFIG_PATH overrides the search', () => {
  const explicit = path.join(repoRoot, 'config/rules.json');
  process.env.RULES_CONFIG_PATH = explicit;
  expect(configPath()).toBe(explicit);
});

test('a missing catalogue names every path it looked in', () => {
  process.env.RULES_CONFIG_PATH = '';
  const missing = path.join(mkdtempSync(path.join(tmpdir(), 'norules-')), 'rules.json');
  process.env.RULES_CONFIG_PATH = missing;
  expect(() => loadRuleCatalogue(true)).toThrow(/ENOENT|no such file/);
});

/**
 * The one that matters: compile the project and load the catalogue from the
 * build output, with the config directory sitting beside `dist/` exactly as the
 * Dockerfile lays it out.
 */
test('the catalogue resolves from the compiled output layout', () => {
  const staging = mkdtempSync(path.join(tmpdir(), 'dist-layout-'));
  try {
    execFileSync('npx', ['tsc', '--project', 'tsconfig.json', '--outDir', path.join(staging, 'dist')], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    // Same layout as the image: /app/dist/... next to /app/config/rules.json
    cpSync(path.join(repoRoot, 'config'), path.join(staging, 'config'), { recursive: true });

    const compiledModule = path.join(staging, 'dist/src/config/rules.js');
    expect(existsSync(compiledModule)).toBe(true);

    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `const {loadRuleCatalogue, configPath} = require(${JSON.stringify(compiledModule)});
         const rules = loadRuleCatalogue(true);
         process.stdout.write(JSON.stringify({count: rules.length, path: configPath()}));`,
      ],
      {
        // A different cwd, so the cwd fallback cannot mask a bad __dirname walk.
        cwd: tmpdir(),
        // The staged build has no node_modules of its own; lend it the repo's.
        env: {
          ...process.env,
          RULES_CONFIG_PATH: '',
          NODE_PATH: path.join(repoRoot, 'node_modules'),
        },
        stdio: 'pipe',
      }
    ).toString();

    const result = JSON.parse(output);
    expect(result.count).toBeGreaterThan(0);
    expect(result.path).toBe(path.join(staging, 'config/rules.json'));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});
