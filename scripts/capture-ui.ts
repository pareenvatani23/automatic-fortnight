/**
 * Screenshots the live Temporal Web UI while the stack is up.
 *
 * GitHub Pages is static hosting, so the UI cannot be published there. These
 * captures are the next best thing: the real UI, showing the real run, taken in
 * CI right after the end-to-end scenario finishes.
 *
 *   npx ts-node scripts/capture-ui.ts --app APP-1001 --base http://localhost/temporal
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { correspondenceWorkflowId, referralWorkflowId, ruleWorkflowId } from '../src/shared/ids';

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

async function shoot(page: Page, url: string, file: string): Promise<void> {
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60_000 });
  // The UI hydrates and then fills its tables; give it a beat to settle.
  await page.waitForTimeout(2500);
  await page.screenshot({ path: file, fullPage: false });
  console.log(`captured ${path.basename(file)}  ←  ${url}`);
}

async function main(): Promise<void> {
  const appId = arg('app');
  if (!appId) throw new Error('--app <appId> is required');
  const base = (arg('base', 'http://localhost:8233') as string).replace(/\/$/, '');
  const outDir = arg('out', 'site-data/screenshots') as string;
  const namespace = arg('namespace', 'default') as string;
  const user = process.env.UI_AUTH_USER;
  const password = process.env.UI_AUTH_PASSWORD;

  mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 2,
    // The proxy in front of the UI requires basic auth.
    httpCredentials: user ? { username: user, password: password ?? '' } : undefined,
  });
  const page = await context.newPage();

  const workflowUrl = (workflowId: string) =>
    `${base}/namespaces/${namespace}/workflows/${encodeURIComponent(workflowId)}`;

  // The workflow ids of one run share the appId but not a common prefix
  // (referral-…, correspondence-…, corr-…), so the filter ORs the three. If the
  // UI version does not support STARTS_WITH, fall back to the unfiltered list —
  // in a per-run namespace that is exactly this run anyway.
  const listUrl = `${base}/namespaces/${namespace}/workflows`;
  const runQuery = ['referral', 'correspondence', 'corr']
    .map((prefix) => `WorkflowId STARTS_WITH "${prefix}-${appId}"`)
    .join(' OR ');
  await page.goto(`${listUrl}?query=${encodeURIComponent(runQuery)}`, {
    waitUntil: 'networkidle',
    timeout: 60_000,
  });
  await page.waitForTimeout(2000);
  const listShot = path.join(outDir, '01-workflow-list.png');
  if ((await page.locator('text=No Results').count()) > 0) {
    console.log('filtered list came back empty; falling back to the unfiltered list');
    await shoot(page, listUrl, listShot);
  } else {
    await page.screenshot({ path: listShot });
    console.log(`captured ${path.basename(listShot)}  ←  filtered list`);
  }

  await shoot(
    page,
    workflowUrl(correspondenceWorkflowId(appId)),
    path.join(outDir, '02-correspondence.png')
  );
  await shoot(
    page,
    workflowUrl(ruleWorkflowId(appId, 'payslips')),
    path.join(outDir, '03-rule-child.png')
  );
  await shoot(
    page,
    workflowUrl(ruleWorkflowId(appId, 'bank-statements')),
    path.join(outDir, '04-rule-timeout.png')
  );
  await shoot(
    page,
    workflowUrl(referralWorkflowId(appId)),
    path.join(outDir, '05-referral.png')
  );

  // The inbox, showing the request emails and the broker's reply with its
  // attachments — the other half of the story.
  const mailUrl = arg('mail');
  if (mailUrl) {
    await shoot(page, mailUrl, path.join(outDir, '06-inbox.png'));
  }

  await browser.close();
}

main().catch((err) => {
  console.error(`capture failed: ${err.message}`);
  process.exit(1);
});
