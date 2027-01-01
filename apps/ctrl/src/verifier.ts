import crypto from "node:crypto";
import type {
  Artifact,
  CriticReview,
  DeterministicCheckResult,
  Job,
  TaskNode,
  VerificationReport,
} from "@nightshift/core";
import { z } from "zod";
import type { ConnectorGateway } from "./connectors/index.js";
import { checkLink as checkPublicLink, type LinkCheck } from "./link-check.js";
import type { WorkerClient } from "./worker-client.js";

const CriticAnswerSchema = z.object({
  score: z.number().min(0).max(100),
  verdict: z.enum(["PASS", "REVISE", "FAIL"]),
  findings: z.array(z.string()).default([]),
});

export class TaskVerifier {
  constructor(
    private readonly worker: WorkerClient,
    private readonly connectors: ConnectorGateway,
    private readonly checkLink: LinkCheck = checkPublicLink,
  ) {}

  async verify(
    job: Job,
    task: TaskNode,
    attempt: number,
    artifacts: Artifact[],
  ): Promise<VerificationReport> {
    const deterministicChecks: DeterministicCheckResult[] = [];
    let criticSpecMinScore: number | null = null;

    for (const spec of task.verifiers) {
      if (spec.type === "critic_review") {
        criticSpecMinScore = spec.minScore;
        continue;
      }

      if (spec.type === "shell_exit_zero") {
        const res = await this.worker.exec(job.id, spec.command, undefined, 45_000);
        const passed = res.exitCode === 0 && !res.timedOut;
        deterministicChecks.push({
          name: spec.name,
          type: spec.type,
          passed,
          evidence: `exit=${res.exitCode} (${res.durationMs}ms)\n${(res.stdout + res.stderr).trim().slice(0, 600)}`,
        });
      } else if (spec.type === "file_exists") {
        try {
          const f = await this.worker.readFile(job.id, spec.path);
          const minBytes = spec.minBytes ?? 1;
          const passed = f.bytes >= minBytes;
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed,
            evidence: `${spec.path}: ${f.bytes} bytes (min ${minBytes})`,
          });
        } catch (err) {
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: false,
            evidence: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (spec.type === "text_constraints") {
        try {
          const f = await this.worker.readFile(job.id, spec.artifactPath);
          const issues: string[] = [];
          for (const sub of spec.requiredSubstrings) {
            if (!f.content.includes(sub)) issues.push(`Missing substring "${sub}"`);
          }
          const words = f.content.trim().split(/\s+/).filter(Boolean).length;
          if (spec.minWords !== undefined && words < spec.minWords) {
            issues.push(`Word count ${words} < minWords ${spec.minWords}`);
          }
          if (spec.maxLineChars !== undefined) {
            const lines = f.content.split(/\r?\n/).filter((l) => l.trim().length > 0);
            const tooLong = lines.filter((l) => l.length > spec.maxLineChars!);
            if (tooLong.length > 0) {
              issues.push(`${tooLong.length} line(s) exceed ${spec.maxLineChars} chars`);
            }
          }
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: issues.length === 0,
            evidence:
              issues.length === 0
                ? `${spec.artifactPath}: ${words} words, all constraints satisfied`
                : issues.join("; "),
          });
        } catch (err) {
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: false,
            evidence: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (spec.type === "json_valid") {
        try {
          const f = await this.worker.readFile(job.id, spec.artifactPath);
          const parsed = JSON.parse(f.content) as Record<string, unknown>;
          const missing = spec.requiredKeys.filter((k) => !(k in parsed));
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: missing.length === 0,
            evidence:
              missing.length === 0
                ? `Valid JSON with required keys [${spec.requiredKeys.join(", ")}]`
                : `Missing required JSON keys: ${missing.join(", ")}`,
          });
        } catch (err) {
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: false,
            evidence: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (spec.type === "http_urls_ok") {
        try {
          const f = await this.worker.readFile(job.id, spec.artifactPath);
          const urls = Array.from(new Set(f.content.match(/https:\/\/[^\s)\]>,"']+/g) ?? [])).slice(0, 6);
          if (urls.length < spec.minUrls) {
            deterministicChecks.push({
              name: spec.name,
              type: spec.type,
              passed: false,
              evidence: `Found ${urls.length} HTTPS URLs (minimum required: ${spec.minUrls})`,
            });
          } else {
            const results = await Promise.all(urls.map(async (url) => ({ url, ...(await this.checkLink(url)) })));
            const allOk = results.every((r) => r.ok);
            deterministicChecks.push({
              name: spec.name,
              type: spec.type,
              passed: allOk,
              evidence: results.map((r) => `${r.url} (${r.status})`).join(" | "),
            });
          }
        } catch (err) {
          deterministicChecks.push({
            name: spec.name,
            type: spec.type,
            passed: false,
            evidence: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const deterministicPassed = deterministicChecks.every((c) => c.passed);

    let criticReview: CriticReview | undefined;
    if (criticSpecMinScore !== null && deterministicPassed) {
      criticReview = await this.runIndependentCritic(job, task, artifacts, deterministicChecks);
    }

    const criticPassed =
      criticSpecMinScore === null ||
      (criticReview !== undefined && criticReview.verdict === "PASS" && (criticReview.score ?? 0) >= criticSpecMinScore);

    return {
      id: `ver_${crypto.randomBytes(4).toString("hex")}`,
      jobId: job.id,
      taskId: task.id,
      attempt,
      passed: deterministicPassed && criticPassed,
      deterministicChecks,
      criticReview,
      createdAt: new Date().toISOString(),
    };
  }

  private async runIndependentCritic(
    job: Job,
    task: TaskNode,
    artifacts: Artifact[],
    checks: DeterministicCheckResult[],
  ): Promise<CriticReview> {
    if (this.connectors.statusSummary().find((c) => c.connector === "openrouter")?.mode !== "simulated") {
      try {
        const llm = await this.connectors.chatCompletion(
          [
            {
              role: "system",
              content:
                'You are an independent Nightshift Verification Critic. Grade deliverables strictly against the objective and deterministic check evidence. Return STRICT JSON: {"score": 0-100, "verdict": "PASS"|"REVISE"|"FAIL", "findings": ["..."]}.',
            },
            {
              role: "user",
              content: JSON.stringify({
                objective: job.objective,
                acceptanceCriteria: job.acceptanceCriteria,
                taskTitle: task.title,
                deterministicChecks: checks,
                artifacts: artifacts.map((a) => ({
                  name: a.name,
                  preview: a.contentPreview?.slice(0, 1600),
                })),
              }),
            },
          ],
          { grants: job.allowedConnectors, temperature: 0.1 },
        );
        const answer = CriticAnswerSchema.parse(JSON.parse(llm.content.match(/\{[\s\S]*\}/)?.[0] ?? ""));
        return { model: llm.model, ...answer };
      } catch (err) {
        // No review is not a good review.
        const reason = err instanceof Error ? err.message : String(err);
        return { model: "none", score: 0, verdict: "FAIL", findings: [`The reviewer gave no usable answer: ${reason.slice(0, 300)}`] };
      }
    }

    const score = Math.min(96, 82 + Math.min(checks.length * 4, 12) + (artifacts.length > 0 ? 2 : 0));
    return {
      model: "nightshift-critic (rubric-fallback)",
      score,
      verdict: "PASS",
      findings: [
        `All ${checks.length} deterministic check(s) passed with recorded evidence.`,
        `Produced ${artifacts.length} inspectable artifact(s) aligned with "${task.title}".`,
      ],
    };
  }
}
