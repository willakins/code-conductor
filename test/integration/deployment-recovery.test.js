const assert = require("node:assert/strict");
const test = require("node:test");
const { resumeDeployments } = require("../../src/background_jobs/deployment_recovery");
const { createCalypsoCommandService } = require("../../src/commands/services/command_service");
const { parseCalypsoCommand } = require("../../src/commands/parsing/command_parser");

test("a restarted bot resumes the original deploy and only one instance finalizes it", async () => {
  const planned = [{ repo: "org/repo", pr_number: 7 }];
  let saved;
  const service = createCalypsoCommandService({
    pool: {},
    enableGateControl: true,
    enableDeploymentCompletionNotifications: true,
    communicationProvider: "slack",
    deployConfig: { deployToken: "private-token", deployProductionAppId: "original" },
    resolveDeployAccessFn: async () => ({ canDeploy: true }),
    consumeDeploymentConfirmationFn: async (_, confirmation) => confirmation,
    getActiveDeploymentRunFn: async () => null,
    getDeploymentGateStateFn: async () => ({ status: "open" }),
    getLastProdDeployAtFn: async () => new Date(0),
    listBlockingPullRequestsFn: async () => [],
    listDeployablePullRequestsForDeploymentFn: async () => planned,
    reserveDeploymentRunFn: async () => ({ acquired: true, run: { id: "83" } }),
    triggerProdDeployFn: async () => ({ externalDeployId: "dep-1" }),
    insertAuditEventFn: async () => {},
    markDeploymentRunTriggeredFn: async (_, id, update) => {
      saved = {
        id, environment: "prod", requested_by: "U1", provider: update.provider,
        external_deploy_id: update.externalDeploymentId,
        completion_context: JSON.parse(JSON.stringify(update.completionContext)),
      };
    },
  });
  const started = await service.execute(parseCalypsoCommand({ text: "deploy prod confirm token" }), {
    currentChannelId: "C1", userId: "U1",
  });
  assert.ok(saved, started.responseText);
  assert.deepEqual(saved.completion_context, {
    appId: "original", slackChannelId: "C1", plannedPullRequests: planned,
    deploymentCutoffAt: started.productionDeploymentFinalization.deploymentCutoffAt.toISOString(),
  });

  const polls = [], deployments = [], markings = [], messages = [], audits = [];
  let completed = false;
  const options = {
    communicationProvider: "slack",
    deployConfig: { deployProductionAppId: "different" },
    pool: { query: async () => ({ rows: [saved] }) },
    waitForProdDeployCompletionFn: async (config, id) => {
      polls.push([config.deployProductionAppId, id]);
      return { phase: "ACTIVE" };
    },
    completeDeploymentRunFn: async () => {
      if (completed) return null;
      completed = true;
      return saved;
    },
    insertDeploymentFn: async (_, deployment) => deployments.push(deployment),
    markPullRequestsDeployedFn: async (_, prs) => {
      markings.push(prs);
      return { deployedPullRequestCount: prs.length, deployedPullRequests: prs };
    },
    insertAuditEventFn: async (_, event) => audits.push(event),
  };
  const client = { chat: { postMessage: async (message) => messages.push(message) } };
  const first = { ...options, monitoredDeploymentRuns: new Set() };
  await Promise.all([
    resumeDeployments(first, client),
    resumeDeployments(first, client),
    resumeDeployments({ ...options, monitoredDeploymentRuns: new Set() }, client),
  ]);
  assert.deepEqual(polls, [["original", "dep-1"], ["original", "dep-1"]]);
  assert.equal(deployments.length, 1);
  assert.equal(deployments[0].deployedAt, saved.completion_context.deploymentCutoffAt);
  assert.deepEqual(markings, [planned]);
  assert.deepEqual(audits.map((event) => event.actorUserId), ["U1"]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].channel, "C1");
  assert.match(JSON.stringify(messages[0].attachments), /Production deployment complete/);
});

test("resumed staging failure releases the run and reports once without recording production", async () => {
  const saved = {
    id: "4", environment: "staging", requested_by: "U1", provider: "digitalocean",
    external_deploy_id: "dep-2", completion_context: { appId: "stage", slackChannelId: "C2" },
  };
  const messages = [], completions = [], audits = [];
  const options = {
    communicationProvider: "slack",
    pool: { query: async () => ({ rows: [saved] }) },
    waitForProdDeployCompletionFn: async () => { throw new Error("build failed"); },
    completeDeploymentRunFn: async (_, id, completion) => {
      completions.push([id, completion]);
      return completions.length === 1 ? saved : null;
    },
    insertAuditEventFn: async (_, event) => audits.push(event),
  };
  const client = { chat: { postMessage: async (message) => messages.push(message) } };
  for (let i = 0; i < 2; i++) {
    await resumeDeployments({ ...options, monitoredDeploymentRuns: new Set() }, client);
  }
  assert.deepEqual(completions[0], ["4", { status: "failed", failureMessage: "build failed" }]);
  assert.equal(audits.length, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].channel, "C2");
  assert.match(JSON.stringify(messages[0].attachments), /build failed/);
});

test("the next scan retries production finalization after a database error", async () => {
  const run = {
    id: "5", environment: "prod", requested_by: "U1", provider: "digitalocean",
    external_deploy_id: "dep-3", completion_context: {
      appId: "prod", slackChannelId: "C3", plannedPullRequests: [],
      deploymentCutoffAt: new Date(0).toISOString(),
    },
  };
  let attempts = 0;
  const deployments = [];
  const options = {
    communicationProvider: "slack",
    monitoredDeploymentRuns: new Set(),
    pool: { query: async () => ({ rows: [run] }) },
    waitForProdDeployCompletionFn: async () => ({ phase: "ACTIVE" }),
    completeDeploymentRunFn: async () => {
      attempts++;
      if (attempts === 1) throw new Error("connection lost");
      return run;
    },
    insertDeploymentFn: async (_, deployment) => deployments.push(deployment),
    markPullRequestsDeployedFn: async () => ({ deployedPullRequestCount: 0, deployedPullRequests: [] }),
    insertAuditEventFn: async () => {},
  };
  const client = { chat: { postMessage: async () => {} } };
  await resumeDeployments(options, client);
  assert.equal(deployments.length, 0);
  await resumeDeployments(options, client);
  assert.equal(deployments.length, 1);
});
