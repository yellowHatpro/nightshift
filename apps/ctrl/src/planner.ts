import {
  ExecutionPlanSchema,
  validatePlanDag,
  type Capability,
  type ExecutionPlan,
  type Job,
  type MemoryRecord,
  type PlannedTask,
} from "@nightshift/core";
import type { ConnectorGateway } from "./connectors/index.js";

export interface PlanOutcome {
  plan: ExecutionPlan;
  mode: "llm" | "deterministic";
  costUsd: number;
}

export class DagPlanner {
  constructor(private readonly connectors: ConnectorGateway) {}

  async planJob(
    job: Job,
    capabilities: Capability[],
    relevantMemories: MemoryRecord[],
  ): Promise<PlanOutcome> {
    const capSummary = capabilities.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      defaultRuntime: c.defaultRuntime,
      requiredConnectors: c.requiredConnectors,
    }));

    const memoryText =
      relevantMemories.length > 0
        ? relevantMemories
            .slice(0, 5)
            .map((m) => `- [${m.namespace}] ${m.title}: ${m.content.slice(0, 260)}`)
            .join("\n")
        : "(none yet)";

    const systemPrompt = [
      "You are the Nightshift Bounded DAG Planner.",
      "Decompose the user's Job into a compact, verifiable task DAG (2 to 6 tasks).",
      "Rules:",
      `- Maximum tasks: ${job.constraints.maxTasks}.`,
      "- Use ONLY capabilityId values from the provided capabilities list.",
      "- Parallelize independent research or drafting tasks using disjoint dependsOn arrays.",
      "- Never perform irreversible external commits directly; stage them as STAGED_EXTERNAL for the Morning Briefing.",
      "- Include deterministic verifiers (shell_exit_zero, file_exists, http_urls_ok, text_constraints, or critic_review).",
      "- Return STRICT JSON matching: { rationale: string, tasks: [{ key, title, instructions, dependsOn, capabilityId, runtime, connectorScopes, riskLevel, verifiers }] }.",
    ].join("\n");

    const userPrompt = JSON.stringify(
      {
        job: {
          title: job.title,
          objective: job.objective,
          context: job.context,
          domainHint: job.domainHint,
          allowedConnectors: job.allowedConnectors,
          expectedDeliverables: job.expectedDeliverables,
          acceptanceCriteria: job.acceptanceCriteria,
        },
        capabilities: capSummary,
        sharedMemories: memoryText,
      },
      null,
      2,
    );

    try {
      const llm = await this.connectors.chatCompletion(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        { grants: job.allowedConnectors, temperature: 0.1 },
      );

      if (llm.mode !== "simulated" && llm.content.trim()) {
        const jsonMatch = llm.content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = ExecutionPlanSchema.parse(JSON.parse(jsonMatch[0]));
          const check = validatePlanDag(parsed.tasks, job.constraints.maxTasks);
          if (check.valid) {
            return { plan: parsed, mode: "llm", costUsd: llm.estimatedCostUsd };
          }
        }
      }
    } catch {
      // Fall through cleanly to deterministic planner if live LLM returns malformed JSON or is offline
    }

    const fallback = this.buildDeterministicPlan(job, capabilities, relevantMemories);
    const check = validatePlanDag(fallback.tasks, job.constraints.maxTasks);
    if (!check.valid) {
      throw new Error(`Invalid generated DAG: ${check.errors.join("; ")}`);
    }
    return { plan: fallback, mode: "deterministic", costUsd: 0.002 };
  }

  private buildDeterministicPlan(
    job: Job,
    capabilities: Capability[],
    memories: MemoryRecord[],
  ): ExecutionPlan {
    const text = `${job.title} ${job.objective} ${job.domainHint ?? ""}`.toLowerCase();
    const hasCap = (id: string) => capabilities.some((c) => c.id === id);
    const fallbackCap = capabilities[0]?.id ?? "technical-analyst";

    const isEngineering =
      job.domainHint === "engineering" ||
      /\b(bug|fix|pr|pull request|repo|code|test|refactor|endpoint|api|typescript|python|issue)\b/.test(text);

    const isContent =
      job.domainHint === "content" ||
      /\b(blog|post|thread|social|launch|marketing|changelog|newsletter|announcement|content|copy)\b/.test(text);

    const isResearch =
      job.domainHint === "research" ||
      /\b(research|compare|competitor|benchmark|landscape|report|brief|analysis|market|pricing)\b/.test(text);

    if (isEngineering) {
      const cap = hasCap("software-engineer") ? "software-engineer" : fallbackCap;
      const tasks: PlannedTask[] = [
        {
          key: "inspect",
          title: "Inspect workspace & reproduce issue",
          instructions: `Set up the isolated job workspace for "${job.title}", inspect target code, and write a failing reproduction test that proves the defect described in: ${job.objective}`,
          dependsOn: [],
          capabilityId: cap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter", "github"],
          riskLevel: "WORKSPACE_WRITE",
          verifiers: [
            { type: "file_exists", name: "repro_files_created", path: "src/retry.mjs", minBytes: 50 },
          ],
        },
        {
          key: "implement",
          title: "Implement fix & pass test suite",
          instructions: `Fix the root cause inside the isolated worker workspace, run the full automated test suite, and capture a clean diff receipt.`,
          dependsOn: ["inspect"],
          capabilityId: cap,
          runtime: "claude_code",
          connectorScopes: ["openrouter"],
          riskLevel: "WORKSPACE_WRITE",
          verifiers: [
            { type: "shell_exit_zero", name: "unit_tests_pass", command: "node --test tests/retry.test.mjs" },
            { type: "file_exists", name: "diff_receipt_exists", path: "artifacts/patch-summary.md", minBytes: 100 },
            { type: "critic_review", name: "engineering_critic", minScore: 75 },
          ],
        },
        {
          key: "stage_pr",
          title: "Stage Draft Pull Request for Morning Briefing",
          instructions: `Package the verified diff, test logs, and summary into a StagedAction to open a Draft PR via the GitHub Connector (merge remains hard-blocked by policy) and record engineering learnings to Shared Memory.`,
          dependsOn: ["implement"],
          capabilityId: cap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter", "github"],
          riskLevel: "STAGED_EXTERNAL",
          verifiers: [
            { type: "file_exists", name: "pr_brief_exists", path: "artifacts/draft-pr.md", minBytes: 80 },
          ],
        },
      ];
      return {
        rationale:
          "Decomposed engineering job into a 3-stage verifiable pipeline: reproduce defect → implement & run real unit tests (with checkpoint rollback) → stage Draft PR for human review.",
        tasks,
      };
    }

    if (isContent) {
      const writerCap = hasCap("content-writer") ? "content-writer" : fallbackCap;
      const analystCap = hasCap("technical-analyst") ? "technical-analyst" : writerCap;
      const tasks: PlannedTask[] = [
        {
          key: "gather_context",
          title: "Query Shared Memory & outline messaging",
          instructions: `Pull verified findings from Nightshift Shared Memory (${memories.length} records available) and build a grounded messaging outline for: ${job.objective}`,
          dependsOn: [],
          capabilityId: analystCap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter"],
          riskLevel: "READ_ONLY",
          verifiers: [
            { type: "file_exists", name: "outline_exists", path: "artifacts/messaging-outline.md", minBytes: 100 },
          ],
        },
        {
          key: "draft_blog",
          title: "Draft technical launch blog post",
          instructions: `Write a sharp, grounded technical blog post based on the messaging outline and verified memory facts. Save to artifacts/launch-blog.md.`,
          dependsOn: ["gather_context"],
          capabilityId: writerCap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter"],
          riskLevel: "WORKSPACE_WRITE",
          verifiers: [
            {
              type: "text_constraints",
              name: "blog_quality_checks",
              artifactPath: "artifacts/launch-blog.md",
              requiredSubstrings: ["#", "Nightshift"],
              minWords: 120,
            },
          ],
        },
        {
          key: "draft_social",
          title: "Draft 5-post X / Bluesky launch thread",
          instructions: `Write a crisp 5-post launch thread where every post is strictly under 280 characters. Save to artifacts/social-thread.md.`,
          dependsOn: ["gather_context"],
          capabilityId: writerCap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter"],
          riskLevel: "WORKSPACE_WRITE",
          verifiers: [
            {
              type: "text_constraints",
              name: "thread_char_limits",
              artifactPath: "artifacts/social-thread.md",
              requiredSubstrings: ["1/", "5/"],
              maxLineChars: 280,
            },
          ],
        },
        {
          key: "stage_publish",
          title: "Verify pack & stage Slack announcement",
          instructions: `Cross-check the blog post and social thread for consistency, assemble the final launch pack manifest, and stage a Slack channel announcement for 1-click approval in the Morning Briefing.`,
          dependsOn: ["draft_blog", "draft_social"],
          capabilityId: writerCap,
          runtime: "openrouter_loop",
          connectorScopes: ["openrouter", "slack"],
          riskLevel: "STAGED_EXTERNAL",
          verifiers: [
            {
              type: "json_valid",
              name: "launch_manifest_valid",
              artifactPath: "artifacts/launch-pack.json",
              requiredKeys: ["title", "channels", "artifacts"],
            },
            { type: "critic_review", name: "editorial_critic", minScore: 75 },
          ],
        },
      ];
      return {
        rationale:
          "Decomposed content job with parallel drafting branches (blog + social thread) fed by Shared Memory, ending in a verified launch pack and staged Slack approval.",
        tasks,
      };
    }

    // Default / Research workflow (fan-out parallel tracks -> fan-in synthesis)
    const researcherCap = hasCap("web-researcher") ? "web-researcher" : fallbackCap;
    const analystCap = hasCap("technical-analyst") ? "technical-analyst" : researcherCap;
    const tasks: PlannedTask[] = [
      {
        key: "track_architecture",
        title: "Parallel Track A — Architecture & isolation deep-dive",
        instructions: `Use the Search Connector to investigate runtime isolation, checkpointing, and security architectures relevant to: ${job.objective}. Save cited notes to artifacts/track-architecture.md.`,
        dependsOn: [],
        capabilityId: researcherCap,
        runtime: "openrouter_loop",
        connectorScopes: ["openrouter", "search"],
        riskLevel: "WORKSPACE_WRITE",
        verifiers: [
          { type: "file_exists", name: "track_a_notes", path: "artifacts/track-architecture.md", minBytes: 120 },
        ],
      },
      {
        key: "track_economics",
        title: "Parallel Track B — Pricing, DX & differentiation scan",
        instructions: `Use the Search Connector to compare economics (sleep-to-zero vs always-on), developer experience, and market positioning for: ${job.objective}. Save cited notes to artifacts/track-economics.md.`,
        dependsOn: [],
        capabilityId: researcherCap,
        runtime: "openrouter_loop",
        connectorScopes: ["openrouter", "search"],
        riskLevel: "WORKSPACE_WRITE",
        verifiers: [
          { type: "file_exists", name: "track_b_notes", path: "artifacts/track-economics.md", minBytes: 120 },
        ],
      },
      {
        key: "synthesize",
        title: "Synthesize executive brief & verify citations",
        instructions: `Merge Track A and Track B into a clear executive comparison brief (artifacts/research-brief.md) with a markdown comparison table, verified HTTPS citations, and actionable recommendations. Save key takeaways to Shared Memory.`,
        dependsOn: ["track_architecture", "track_economics"],
        capabilityId: analystCap,
        runtime: "openrouter_loop",
        connectorScopes: ["openrouter"],
        riskLevel: "WORKSPACE_WRITE",
        verifiers: [
          {
            type: "text_constraints",
            name: "brief_structure_check",
            artifactPath: "artifacts/research-brief.md",
            requiredSubstrings: ["##", "|", "https://"],
            minWords: 140,
          },
          {
            type: "http_urls_ok",
            name: "citation_links_valid",
            artifactPath: "artifacts/research-brief.md",
            minUrls: 2,
          },
          { type: "critic_review", name: "research_critic", minScore: 75 },
        ],
      },
    ];

    return {
      rationale: isResearch
        ? "Decomposed research job into 2 parallel investigation tracks followed by a fan-in synthesis brief with deterministic citation checks and Shared Memory indexing."
        : "Decomposed general knowledge job into parallel discovery tracks followed by verified synthesis.",
      tasks,
    };
  }
}
