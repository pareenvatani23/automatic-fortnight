/**
 * Starts a referral workflow from the command line.
 *
 *   npm run start-application -- --app APP-1001 --income 9000 --expenses 7600
 *   npm run start-application -- --app APP-1001 --rules payslips,lease-agreement
 */
import { Client, Connection } from '@temporalio/client';
import { parentClosePolicyFromEnv, temporalConfig } from '../config/env';
import { correspondenceWorkflowId, referralWorkflowId, ruleWorkflowId } from '../shared/ids';

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

async function main(): Promise<void> {
  const appId = arg('app');
  if (!appId) throw new Error('--app <appId> is required');
  const rules = arg('rules');
  const waitingRuleIds = rules ? rules.split(',').map((r) => r.trim()).filter(Boolean) : undefined;

  const connection = await Connection.connect({ address: temporalConfig.address });
  const client = new Client({ connection, namespace: temporalConfig.namespace });

  const handle = await client.workflow.start('referralWorkflow', {
    taskQueue: temporalConfig.taskQueue,
    workflowId: referralWorkflowId(appId),
    args: [
      {
        appId,
        brokerEmail: arg('broker', 'broker@brokerage.test'),
        applicant: {
          name: arg('name', 'Sample Applicant'),
          declaredIncomeMonthly: Number(arg('income', '9000')),
          declaredExpensesMonthly: Number(arg('expenses', '7600')),
        },
        waitingRuleIds,
        childParentClosePolicy: parentClosePolicyFromEnv(),
      },
    ],
  });

  console.log(
    JSON.stringify(
      {
        referralWorkflowId: handle.workflowId,
        correspondenceWorkflowId: correspondenceWorkflowId(appId),
        expectedRuleWorkflowIds: (waitingRuleIds ?? []).map((r) => ruleWorkflowId(appId, r)),
      },
      null,
      2
    )
  );
  await connection.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
