/**
 * Builds the static site published to GitHub Pages.
 *
 * Pages is static hosting, so it cannot serve the Temporal Web UI itself (that
 * needs a live ui-server talking gRPC to a live Temporal frontend). What it can
 * serve is the evidence from a real run: the exported event histories rendered
 * as timelines, plus screenshots of the actual Temporal UI taken while the
 * stack was up in CI.
 *
 *   npx ts-node scripts/build-pages.ts --data site-data/run.json --out site
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunExport, WorkflowTimeline } from './export-history';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const dataPath = arg('data', 'site-data/run.json');
const shotsDir = arg('shots', 'site-data/screenshots');
const outDir = arg('out', 'site');
const commit = process.env.GITHUB_SHA ?? 'local';
const repo = process.env.GITHUB_REPOSITORY ?? 'pareenvatani23/automatic-fortnight';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatOffset(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

/** Events that show the mechanism; workflow-task churn is folded away. */
const INTERESTING = [
  'workflow execution started',
  'workflow execution completed',
  'workflow execution canceled',
  'workflow execution failed',
  'activity task scheduled',
  'activity task completed',
  'activity task failed',
  'timer started',
  'timer fired',
  'timer canceled',
  'workflow execution signaled',
  'start child workflow execution initiated',
  'child workflow execution started',
  'child workflow execution completed',
  'child workflow execution canceled',
  'signal external workflow execution initiated',
  'external workflow execution signaled',
  'request cancel external workflow execution initiated',
  'workflow execution cancel requested',
];

const ICONS: Record<string, string> = {
  'activity task scheduled': '⚙',
  'activity task completed': '✓',
  'activity task failed': '✗',
  'timer started': '⏱',
  'timer fired': '⏰',
  'timer canceled': '⏹',
  'workflow execution signaled': '📨',
  'start child workflow execution initiated': '⑂',
  'child workflow execution started': '▶',
  'child workflow execution completed': '✓',
  'child workflow execution canceled': '⊘',
  'signal external workflow execution initiated': '📤',
  'external workflow execution signaled': '📤',
  'workflow execution started': '▶',
  'workflow execution completed': '🏁',
  'workflow execution canceled': '⊘',
};

function renderTimeline(workflow: WorkflowTimeline): string {
  const rows = workflow.events
    .filter((event) => INTERESTING.includes(event.type))
    .map((event) => {
      const icon = ICONS[event.type] ?? '·';
      return `<tr>
        <td class="t">+${formatOffset(event.offsetMs)}</td>
        <td class="i">${icon}</td>
        <td class="e">${escapeHtml(event.type)}</td>
        <td class="d">${escapeHtml(event.detail)}</td>
      </tr>`;
    })
    .join('\n');

  const badge = workflow.status.toLowerCase();
  return `<section class="wf ${workflow.role}">
    <h3><code>${escapeHtml(workflow.workflowId)}</code> <span class="badge ${badge}">${escapeHtml(
    workflow.status
  )}</span></h3>
    <p class="meta">${escapeHtml(workflow.workflowType)} · ${workflow.events.length} history events</p>
    <table>${rows}</table>
  </section>`;
}

function renderScreenshots(): string {
  if (!existsSync(shotsDir)) return '';
  const files = readdirSync(shotsDir).filter((f) => f.endsWith('.png')).sort();
  if (files.length === 0) return '';

  const assets = path.join(outDir, 'screenshots');
  mkdirSync(assets, { recursive: true });
  const captions: Record<string, string> = {
    '01-workflow-list.png':
      'Every workflow from the run: the referral, its correspondence cycle, and one child per waiting rule.',
    '02-correspondence.png':
      'The correspondence workflow with its children — each pending rule is individually visible.',
    '03-rule-child.png':
      'One rule child: the request email activity, the durable timer, the inbound signal, validation.',
    '04-rule-timeout.png':
      'The rule nobody answered: its timer fires and it settles as NOT_RECEIVED.',
  };

  const items = files
    .map((file) => {
      copyFileSync(path.join(shotsDir, file), path.join(assets, file));
      const caption = captions[file] ?? file.replace(/^\d+-/, '').replace(/\.png$/, '');
      return `<figure>
        <a href="screenshots/${file}"><img src="screenshots/${file}" alt="${escapeHtml(caption)}" loading="lazy"></a>
        <figcaption>${escapeHtml(caption)}</figcaption>
      </figure>`;
    })
    .join('\n');

  return `<h2 id="ui">The Temporal UI, from this run</h2>
    <p>Captured while the stack was running in CI. The UI itself needs a live
    server, so these are screenshots — see <a href="#live">running it live</a>.</p>
    <div class="shots">${items}</div>`;
}

function main(): void {
  const run: RunExport = JSON.parse(readFileSync(dataPath, 'utf8'));
  mkdirSync(outDir, { recursive: true });

  const ruleRows = run.summary.rules
    .map(
      (rule) => `<tr>
        <td><code>${escapeHtml(rule.ruleId)}</code></td>
        <td><span class="badge ${rule.status.toLowerCase()}">${escapeHtml(rule.status)}</span></td>
        <td>${rule.document ? `<code>${escapeHtml(rule.document)}</code>` : '—'}</td>
      </tr>`
    )
    .join('\n');

  const byRole = (role: WorkflowTimeline['role']) =>
    run.workflows.filter((w) => w.role === role).map(renderTimeline).join('\n');

  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Correspondence Workflow</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff; --fg: #1a1a1a; --muted: #5c5c5c; --line: #e2e2e2;
    --card: #fafafa; --accent: #3b5bdb;
    --ok: #2b8a3e; --warn: #e67700; --bad: #c92a2a; --neutral: #495057;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #14161a; --fg: #e8e8e8; --muted: #9aa0a6; --line: #2a2e35;
      --card: #1b1e24; --accent: #91a7ff;
      --ok: #51cf66; --warn: #ffa94d; --bad: #ff6b6b; --neutral: #adb5bd;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  .wrap { max-width: 62rem; margin: 0 auto; padding: 3rem 1.25rem 6rem; }
  h1 { font-size: 1.9rem; line-height: 1.2; margin: 0 0 .5rem; }
  h2 { font-size: 1.3rem; margin: 3rem 0 .75rem; padding-top: 1.5rem; border-top: 1px solid var(--line); }
  h3 { font-size: 1rem; margin: 1.75rem 0 .25rem; font-weight: 600; }
  p.lede { color: var(--muted); font-size: 1.05rem; margin-top: 0; }
  p.meta { color: var(--muted); font-size: .85rem; margin: .1rem 0 .6rem; }
  code { font: .875em ui-monospace, SFMono-Regular, Menlo, monospace; }
  a { color: var(--accent); }
  pre.flow {
    background: var(--card); border: 1px solid var(--line); border-radius: .5rem;
    padding: 1rem; overflow-x: auto; font: .8rem/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  table { border-collapse: collapse; width: 100%; font-size: .9rem; }
  .wf table td { padding: .18rem .5rem; border: 0; vertical-align: top; }
  .wf table td.t { color: var(--muted); text-align: right; white-space: nowrap; width: 5.5rem; font-variant-numeric: tabular-nums; }
  .wf table td.i { width: 1.5rem; text-align: center; }
  .wf table td.d { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .82rem; }
  .wf { background: var(--card); border: 1px solid var(--line); border-left: 3px solid var(--line); border-radius: .5rem; padding: .75rem 1rem 1rem; margin: 1rem 0; overflow-x: auto; }
  .wf.referral { border-left-color: var(--accent); }
  .wf.correspondence { border-left-color: var(--warn); }
  .wf.rule { border-left-color: var(--ok); }
  .wf h3 { margin-top: .25rem; }
  table.summary th, table.summary td { text-align: left; padding: .4rem .6rem; border-bottom: 1px solid var(--line); }
  .badge { display: inline-block; padding: .05rem .45rem; border-radius: 1rem; font-size: .72rem;
           font-weight: 600; letter-spacing: .02em; vertical-align: middle; border: 1px solid currentColor; }
  .badge.satisfied, .badge.completed { color: var(--ok); }
  .badge.not_received, .badge.timed_out { color: var(--warn); }
  .badge.rejected, .badge.failed, .badge.terminated { color: var(--bad); }
  .badge.cancelled, .badge.canceled, .badge.running { color: var(--neutral); }
  .shots { display: grid; gap: 1.5rem; grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr)); }
  figure { margin: 0; }
  figure img { width: 100%; border: 1px solid var(--line); border-radius: .5rem; display: block; }
  figcaption { color: var(--muted); font-size: .85rem; margin-top: .4rem; }
  .note { background: var(--card); border: 1px solid var(--line); border-left: 3px solid var(--accent);
          border-radius: .4rem; padding: .85rem 1rem; margin: 1.25rem 0; }
  footer { margin-top: 4rem; padding-top: 1.5rem; border-top: 1px solid var(--line);
           color: var(--muted); font-size: .85rem; }
</style>
<div class="wrap">

<h1>Correspondence Workflow</h1>
<p class="lede">Document collection for loan assessment, on Temporal. One workflow
per application, one child workflow per rule waiting on a broker document.</p>

<div class="note">
<strong>This page is static.</strong> The Temporal Web UI needs a live server behind
it, so GitHub Pages cannot host the UI itself. What it can host is everything below:
the real event histories from a run, and screenshots of the real UI taken while that
run was in flight. To click around a live UI, see <a href="#live">running it live</a>.
</div>

<h2>What ran</h2>
<p>Application <code>${escapeHtml(run.appId)}</code>, three waiting rules. The broker replied
with <strong>one email carrying two attachments</strong>; the third rule was left unanswered.</p>

<pre class="flow">referral-{appId}          capacity → BAU rules → start correspondence → wait for ONE signal → capacity again
  └─ correspondence-{appId}   one child per waiting rule, aggregates, signals the referral exactly once
       ├─ corr-{appId}-rulepayslips          email → timer ⟷ signal → validate → SATISFIED
       ├─ corr-{appId}-rulelease-agreement   email → timer ⟷ signal → validate → SATISFIED
       └─ corr-{appId}-rulebank-statements   email → timer expires            → NOT_RECEIVED</pre>

<table class="summary">
  <tr><th>Rule</th><th>Outcome</th><th>Document</th></tr>
  ${ruleRows}
</table>
<p class="meta">Referral finished <strong>${escapeHtml(
    run.summary.referralStatus ?? 'unknown'
  )}</strong> with <strong>${
    run.summary.capacityCalculations ?? '?'
  }</strong> capacity calculations — the initial one, plus exactly one retrigger after every rule settled.</p>

${renderScreenshots()}

<h2 id="histories">Event histories</h2>
<p>Straight from Temporal, with workflow-task bookkeeping folded away. Note the
durable timers, the inbound signals, and the single signal from correspondence up
to the referral workflow.</p>

<h3>Referral</h3>
${byRole('referral')}
<h3>Correspondence orchestrator</h3>
${byRole('correspondence')}
<h3>Rule children</h3>
${byRole('rule')}

<h2 id="live">Running it live</h2>
<p>Two ways to get a real, clickable Temporal UI:</p>
<ol>
  <li><strong>Codespaces</strong> — open this repository in a Codespace. The
  devcontainer brings the stack up and forwards the Temporal UI, the API and the
  fake inbox; the ports panel gives you a URL you can open (and make public).</li>
  <li><strong>Docker compose</strong> —
  <code>docker compose -f deploy/docker-compose.yml up -d</code>, then
  <a href="https://github.com/${escapeHtml(repo)}/blob/main/README.md">the README</a>
  for the endpoints. The deploy workflow rolls the same stack onto a host over SSH
  and exposes the UI at <code>/temporal/</code> behind basic auth.</li>
</ol>

<h2>Repository</h2>
<ul>
  <li><a href="https://github.com/${escapeHtml(repo)}">Source</a> —
      workflows in <code>src/workflows/</code>, email ingestion in <code>src/services/ingestion/</code></li>
  <li><a href="https://github.com/${escapeHtml(repo)}/blob/main/docs/architecture.md">Architecture</a> —
      why one child per rule, idempotency, resilience</li>
  <li><a href="https://github.com/${escapeHtml(repo)}/blob/main/docs/operations.md">Operations runbook</a></li>
  <li><a href="https://github.com/${escapeHtml(repo)}/blob/main/docs/acceptance.md">Acceptance criteria → tests</a></li>
</ul>

<footer>
Generated from a run in GitHub Actions on ${escapeHtml(run.exportedAt)} ·
commit <code>${escapeHtml(commit.slice(0, 7))}</code>
</footer>

</div>
</html>`;

  writeFileSync(path.join(outDir, 'index.html'), html);
  // The exported history travels with the site, for anyone who wants the raw data.
  writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(run, null, 2));
  writeFileSync(path.join(outDir, '.nojekyll'), '');
  console.log(`Built ${path.join(outDir, 'index.html')} from ${run.workflows.length} workflows`);
}

main();
