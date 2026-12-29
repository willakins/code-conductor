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

function legacyRecovery(run, waitForProdDeployCompletionFn) {
  const writes = [];
  const options = {
    monitoredDeploymentRuns: new Set(),
    deployConfig: { deployProductionAppId: "prod-app", deployStagingAppId: "stage-app" },
    waitForProdDeployCompletionFn,
    pool: {
      async query(sql, params) {
        if (!params) return { rows: [run] };
        writes.push({ sql, params });
        return { rows: [] };
      },
    },
  };
  return { options, writes };
}

test("a stale legacy deployment waits for the original provider and releases without guessing a PR plan", async () => {
  const run = { id: "83", environment: "prod", provider: "digitalocean", external_deploy_id: "dep-1" };
  const polls = [];
  let finish;
  const { options, writes } = legacyRecovery(run, async (config, id) => {
    polls.push([config.deployProvider, config.deployProductionAppId, id]);
    return new Promise((resolve) => { finish = resolve; });
  });
  const firstScan = resumeDeployments(options);
  await resumeDeployments(options);
  assert.deepEqual(polls, [["digitalocean", "prod-app", "dep-1"]]);
  assert.equal(writes.length, 0);
  finish({ id: "dep-1", phase: "ACTIVE" });
  await firstScan;
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /status = 'untracked'/);
  assert.match(writes[0].sql, /INSERT INTO calypso_audit_events/);
  assert.doesNotMatch(writes[0].sql, /INSERT INTO deployments|UPDATE pull_requests/);
  assert.deepEqual(writes[0].params.slice(0, 2), ["83", "dep-1"]);
  assert.equal(writes[0].params[3], "ACTIVE");
});

test("an inconclusive legacy status check keeps the gate closed until a terminal failure", async () => {
  const run = { id: "84", environment: "staging", provider: "aws", external_deploy_id: "dep-2" };
  const targets = [];
  const { options, writes } = legacyRecovery(run, async (config) => {
    targets.push(config.deployProductionAppId);
    if (targets.length === 1) throw new Error("Timed out");
    throw Object.assign(new Error("Failed"), {
      deploymentId: targets.length === 2 ? "other" : "dep-2",
      deploymentPhase: "Failed",
    });
  });
  await resumeDeployments(options);
  assert.equal(writes.length, 0);
  await resumeDeployments(options);
  assert.equal(writes.length, 0);
  await resumeDeployments(options);
  assert.deepEqual(targets, ["stage-app", "stage-app", "stage-app"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].params[3], "Failed");
});

test("an expired reservation without an ID is released only when no live monitor owns it", async () => {
  const run = { id: "85", environment: "prod", external_deploy_id: null };
  const { options, writes } = legacyRecovery(run);
  options.monitoredDeploymentRuns.add(run.id);
  await resumeDeployments(options);
  assert.equal(writes.length, 0);
  options.monitoredDeploymentRuns.delete(run.id);
  await resumeDeployments(options);
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /completion_context IS NULL AND updated_at < NOW\(\) - INTERVAL '2 hours'/);
  assert.deepEqual(writes[0].params.slice(0, 2), ["85", null]);
});
