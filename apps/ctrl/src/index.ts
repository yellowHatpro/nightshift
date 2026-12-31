import path from "node:path";
import { serve } from "@hono/node-server";
import { AgentLimits } from "./agent-limits.js";
import { TaskExecutor } from "./agent-loop.js";
import { createApiApp } from "./api.js";
import { CapabilityRegistry } from "./capabilities.js";
import { loadConfig } from "./config.js";
import { ConnectorGateway } from "./connectors/index.js";
import { NightshiftDB } from "./db.js";
import { DagPlanner } from "./planner.js";
import { PolicyAndBriefingService } from "./policy.js";
import { RepositoryJobs } from "./repository-job.js";
import { ResourceGovernor } from "./resource-governor.js";
import { RunnerBroker } from "./runner-broker.js";
import { JobScheduler } from "./scheduler.js";
import { isRunningOnSprite } from "./sprite-task.js";
import { TriageService } from "./triage.js";
import { TaskVerifier } from "./verifier.js";
import { WorkerClient } from "./worker-client.js";

const config = loadConfig();
const db = new NightshiftDB(path.join(config.dataDir, "nightshift.db"));
const capabilities = new CapabilityRegistry(config.capabilitiesDir);
const connectors = new ConnectorGateway(config.connectors);
const worker = new WorkerClient(config.workerUrl, config.workerKey);
const planner = new DagPlanner(connectors);
const executor = new TaskExecutor(db, worker, connectors);
const verifier = new TaskVerifier(worker, connectors);
const onSprite = isRunningOnSprite();
const limits = new AgentLimits(db);
const governor = new ResourceGovernor(db, limits);
const broker = new RunnerBroker(
  limits,
  onSprite ? 150_000 : 60_000,
  55_000,
  db,
  onSprite ? 45_000 : 3_000,
  governor,
);
const repositoryJobs = new RepositoryJobs(db, broker, worker, connectors);
const scheduler = new JobScheduler(db, capabilities, planner, executor, verifier, worker, config.maxParallel, repositoryJobs, governor);
const policy = new PolicyAndBriefingService(db, connectors);
const triage = new TriageService(db, connectors, scheduler, governor, () => broker.repositories());

scheduler.recoverInterruptedJobs();
scheduler.startCronLoop(60_000);

const app = createApiApp({
  config,
  db,
  capabilities,
  connectors,
  scheduler,
  policy,
  worker,
  broker,
  repositoryJobs,
  governor,
  triage,
});

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(
    `[nightshift-ctrl] listening on http://${config.host}:${info.port} (onSprite=${isRunningOnSprite()}, worker=${config.workerUrl}, capabilities=${capabilities.list().length})`,
  );
});

process.on("SIGINT", () => {
  scheduler.stopCronLoop();
  broker.close();
  db.close();
  process.exit(0);
});
