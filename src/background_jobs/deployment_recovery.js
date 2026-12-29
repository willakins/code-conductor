const { listRecoverableDeploymentRuns, releaseUntrackedDeploymentRun } = require("../db");
const { createCalypsoCommandService } = require("../commands/services/command_service");
const {
  sendDeploymentCompletionFollowUpIfNeeded,
  sendDeploymentCompletionResponse,
} = require("../commands/command_router");

function startDeploymentRecovery(options, client) {
  // A retiring instance can accept a deploy after the new instance's first scan.
  const scan = () => resumeDeployments(options, client).catch((error) => {
    console.error("Failed to load unfinished deployments.", error.message);
  });
  scan();
  return setInterval(scan, 60_000).unref();
}

async function resumeDeployments(options, client) {
  const runs = await listRecoverableDeploymentRuns(options.pool);

  await Promise.all(runs.map(async (run) => {
    try {
      if (!run.completion_context) {
        await recoverUntrackedRun(options, run);
        return;
      }
      const { appId, slackChannelId, deploymentCutoffAt, plannedPullRequests } = run.completion_context;
      const production = run.environment === "prod";
      const userId = run.requested_by;
      const communicationProvider = options.communicationProvider;
      const identity = {
        deploymentRunId: run.id,
        externalDeploymentId: run.external_deploy_id,
        deployProvider: run.provider,
      };
      await sendDeploymentCompletionFollowUpIfNeeded({
        monitoredDeploymentRuns: options.monitoredDeploymentRuns,
        calypsoCommandService: createCalypsoCommandService(options),
        communicationClient: client,
        communicationProvider,
        userId,
        executionResult: {
          ...identity,
          deployConfigOverrides: {
            deployTargetEnvironment: run.environment,
            deployProductionAppId: appId,
          },
          shouldFinalizeProductionDeployment: production,
          productionDeploymentFinalization: production
            ? { ...identity, deploymentCutoffAt, plannedPullRequests }
            : null,
          shouldNotifyDeploymentCompletion: communicationProvider === "slack" && Boolean(slackChannelId),
          followUpResponseType: "in_channel",
        },
        respond: (response) => sendDeploymentCompletionResponse({
          client, channelId: slackChannelId, userId, communicationProvider, response,
        }),
      });
    } catch (error) {
      console.error(`Failed to resume deployment run #${run.id}.`, error.message);
    }
  }));
}

async function recoverUntrackedRun(options, run) {
  const { deployConfig, monitoredDeploymentRuns, pool } = options;
  if (monitoredDeploymentRuns.has(run.id)) return;
  monitoredDeploymentRuns.add(run.id);
  try {
    let phase = null;
    if (run.external_deploy_id) {
      // Legacy runs have no saved target. Check the original ID against the
      // configured environment and keep the gate closed on inconclusive reads.
      const appId = run.environment === "prod"
        ? deployConfig.deployProductionAppId : deployConfig.deployStagingAppId;
      if (!appId || !run.provider) throw new Error("Missing deployment target or provider.");
      try {
        const result = await options.waitForProdDeployCompletionFn({
          ...deployConfig,
          deployProvider: run.provider,
          deployTargetEnvironment: run.environment,
          deployProductionAppId: appId,
        }, run.external_deploy_id);
        if (result.id !== run.external_deploy_id || !result.phase) {
          throw new Error("Could not verify deployment completion.");
        }
        phase = result.phase;
      } catch (error) {
        if (error.deploymentId !== run.external_deploy_id || !error.deploymentPhase) throw error;
        phase = error.deploymentPhase;
      }
    }
    await releaseUntrackedDeploymentRun(pool, run, phase);
  } finally {
    monitoredDeploymentRuns.delete(run.id);
  }
}

module.exports = { resumeDeployments, startDeploymentRecovery };
