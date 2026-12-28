const { listRecoverableDeploymentRuns } = require("../db");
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
  const monitored = options.monitoredDeploymentRuns;
  for (const id of monitored) {
    if (!runs.some((run) => run.id === id)) monitored.delete(id);
  }

  await Promise.all(runs.map(async (run) => {
    if (monitored.has(run.id)) return;
    monitored.add(run.id);
    const { appId, slackChannelId, deploymentCutoffAt, plannedPullRequests } = run.completion_context;
    const production = run.environment === "prod";
    const userId = run.requested_by;
    const communicationProvider = options.communicationProvider;
    const identity = {
      deploymentRunId: run.id,
      externalDeploymentId: run.external_deploy_id,
      deployProvider: run.provider,
    };
    try {
      await sendDeploymentCompletionFollowUpIfNeeded({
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

module.exports = { resumeDeployments, startDeploymentRecovery };
