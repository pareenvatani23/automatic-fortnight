/**
 * Temporal worker: hosts all three workflows and the activities.
 *
 * Workers are stateless — every bit of workflow state lives in Temporal's event
 * history, so losing a worker mid-wait costs nothing: timers fire server-side
 * and a surviving (or restarted) worker replays history and resumes exactly
 * where the old one was.
 */
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities';
import { temporalConfig } from './config/env';
import { configPath, loadRuleCatalogue } from './config/rules';
import { logger } from './shared/logger';

async function run(): Promise<void> {
  // Fail at boot on a missing or invalid rule catalogue, rather than failing
  // every resolveWaitingRuleSpecs activity at runtime and stalling applications.
  const catalogue = loadRuleCatalogue();
  logger.info(
    { rules: catalogue.map((rule) => rule.ruleId), path: configPath() },
    'Rule catalogue loaded'
  );

  const connection = await NativeConnection.connect({ address: temporalConfig.address });

  const worker = await Worker.create({
    connection,
    namespace: temporalConfig.namespace,
    taskQueue: temporalConfig.taskQueue,
    // require.resolve so this works both under ts-node (.ts) and compiled (.js).
    workflowsPath: require.resolve('./workflows/index'),
    activities,
    maxConcurrentActivityTaskExecutions: Number(process.env.MAX_CONCURRENT_ACTIVITIES ?? 20),
  });

  logger.info(
    {
      address: temporalConfig.address,
      namespace: temporalConfig.namespace,
      taskQueue: temporalConfig.taskQueue,
    },
    'Worker started'
  );

  const shutdown = () => {
    logger.info('Shutdown requested');
    worker.shutdown();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await worker.run();
  await connection.close();
  logger.info('Worker stopped');
}

run().catch((err) => {
  logger.error({ err }, 'Worker failed');
  process.exit(1);
});
