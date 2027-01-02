import { isEndpointAllowed, type ConnectorGrant } from "@nightshift/core";
import crypto from "node:crypto";
import type { NightshiftConfig } from "../config.js";

export interface ConnectorCallResult {
  ok: boolean;
  status: number;
  mode: "sprite_gateway" | "direct_token" | "simulated";
  data: unknown;
  policyReason: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmResult {
  content: string;
  model: string;
  mode: "sprite_gateway" | "direct_token" | "simulated";
  estimatedCostUsd: number;
  tokensUsed: number;
}

const DEFAULT_MODEL = "anthropic/claude-sonnet-4";

/**
 * Unified Sprites Connector Gateway client.
 * - Enforces Job-scoped allow/block endpoint policies BEFORE dispatching requests.
 * - On Fly.io Sprites, calls `http://sprite.internal/v1/gateway/<provider>/<id>/...` with zero keys on disk.
 * - Locally, supports direct provider tokens or deterministic offline simulation so every workflow runs out of the box.
 */
export class ConnectorGateway {
  constructor(private readonly cfg: NightshiftConfig["connectors"]) {}

  statusSummary(): Array<{
    connector: string;
    mode: "sprite_gateway" | "direct_token" | "simulated";
    endpoint: string;
  }> {
    return [
      {
        connector: "openrouter",
        mode: this.cfg.aiGatewayUrl
          ? "sprite_gateway"
          : this.cfg.openrouterApiKey
            ? "direct_token"
            : "simulated",
        endpoint: this.cfg.aiGatewayUrl || "https://openrouter.ai/api/v1",
      },
      {
        connector: "github",
        mode: this.cfg.githubGatewayUrl
          ? "sprite_gateway"
          : this.cfg.githubToken
            ? "direct_token"
            : "simulated",
        endpoint: this.cfg.githubGatewayUrl || "https://api.github.com",
      },
      {
        connector: "search",
        mode: this.cfg.searchGatewayUrl
          ? "sprite_gateway"
          : this.cfg.tavilyApiKey
            ? "direct_token"
            : "simulated",
        endpoint: this.cfg.searchGatewayUrl || "https://api.tavily.com",
      },
    ];
  }

  checkPolicy(
    connector: string,
    method: string,
    endpointPath: string,
    grants: ConnectorGrant[],
  ): { allowed: boolean; reason: string } {
    const grant = grants.find((g) => g.connector === connector);
    if (!grant) {
      return {
        allowed: false,
        reason: `Deny-by-default: connector "${connector}" is not granted to this job`,
      };
    }
    return isEndpointAllowed(method, endpointPath, grant.allowedEndpoints, grant.blockedEndpoints);
  }

  async chatCompletion(
    messages: ChatMessage[],
    options: { model?: string; temperature?: number; grants: ConnectorGrant[]; timeoutMs?: number; session?: string },
  ): Promise<LlmResult> {
    const policy = this.checkPolicy("openrouter", "POST", "/chat/completions", options.grants);
    if (!policy.allowed) {
      throw new Error(`AI connector blocked: ${policy.reason}`);
    }

    const model = this.cfg.aiModel || options.model || DEFAULT_MODEL;
    const baseUrl = this.cfg.aiGatewayUrl || (this.cfg.openrouterApiKey ? "https://openrouter.ai/api/v1" : "");

    if (!baseUrl) {
      return {
        content: "",
        model: `${model} (offline-sim)`,
        mode: "simulated",
        estimatedCostUsd: 0.002,
        tokensUsed: 420,
      };
    }

    const mode = this.cfg.aiGatewayUrl ? "sprite_gateway" : "direct_token";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "nightshift/0.1",
      "X-Title": "Nightshift Autonomous Execution Platform",
      // OpenCode asks for one session ID for each conversation.
      "x-opencode-session": options.session ?? crypto.randomUUID(),
    };
    if (mode === "direct_token") {
      headers.Authorization = `Bearer ${this.cfg.openrouterApiKey}`;
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.2,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 90_000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`The AI service gave an error (${res.status}): ${errText.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
    };
    const content = data.choices?.[0]?.message?.content ?? "";
    const promptTokens = data.usage?.prompt_tokens ?? 500;
    const completionTokens = data.usage?.completion_tokens ?? 300;
    // A subscription or a free model has no price for each answer. Otherwise, estimate $3/M in and $15/M out.
    const isPaid = (mode === "direct_token" || baseUrl.includes("/gateway/openrouter/")) && !model.endsWith(":free");
    const estimate = isPaid ? (promptTokens * 3 + completionTokens * 15) / 1_000_000 : 0;
    const estimatedCostUsd = Number((data.usage?.cost ?? estimate).toFixed(5));

    return {
      content,
      model,
      mode,
      estimatedCostUsd,
      tokensUsed: data.usage?.total_tokens ?? promptTokens + completionTokens,
    };
  }

  async callConnector(
    connector: string,
    method: string,
    endpointPath: string,
    payload: unknown,
    grants: ConnectorGrant[],
  ): Promise<ConnectorCallResult> {
    const policy = this.checkPolicy(connector, method, endpointPath, grants);
    if (!policy.allowed) {
      return {
        ok: false,
        status: 403,
        mode: "sprite_gateway",
        data: { error: "blocked_by_connector_policy", reason: policy.reason },
        policyReason: policy.reason,
      };
    }

    const normalized = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    const target = this.resolveTarget(connector);

    if (!target.baseUrl) {
      return {
        ok: true,
        status: 200,
        mode: "simulated",
        policyReason: policy.reason,
        data: this.simulateConnectorResponse(connector, method, normalized, payload),
      };
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...target.headers,
    };

    const res = await fetch(`${target.baseUrl}${normalized}`, {
      method,
      headers,
      body: payload !== undefined && method !== "GET" ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30_000),
    });

    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // Keep plain text
    }

    return {
      ok: res.ok,
      status: res.status,
      mode: target.mode,
      data: parsed,
      policyReason: policy.reason,
    };
  }

  private resolveTarget(connector: string): {
    baseUrl: string;
    mode: "sprite_gateway" | "direct_token" | "simulated";
    headers: Record<string, string>;
  } {
    switch (connector) {
      case "github":
        if (this.cfg.githubGatewayUrl) {
          return { baseUrl: this.cfg.githubGatewayUrl, mode: "sprite_gateway", headers: {} };
        }
        if (this.cfg.githubToken) {
          return {
            baseUrl: "https://api.github.com",
            mode: "direct_token",
            headers: {
              Authorization: `Bearer ${this.cfg.githubToken}`,
              "User-Agent": "nightshift-agent",
            },
          };
        }
        return { baseUrl: "", mode: "simulated", headers: {} };

      case "search":
        if (this.cfg.searchGatewayUrl) {
          return { baseUrl: this.cfg.searchGatewayUrl, mode: "sprite_gateway", headers: {} };
        }
        if (this.cfg.tavilyApiKey) {
          return {
            baseUrl: "https://api.tavily.com",
            mode: "direct_token",
            headers: {},
          };
        }
        return { baseUrl: "", mode: "simulated", headers: {} };

      default:
        return { baseUrl: "", mode: "simulated", headers: {} };
    }
  }

  private simulateConnectorResponse(
    connector: string,
    method: string,
    endpoint: string,
    payload: unknown,
  ): Record<string, unknown> {
    const id = Math.floor(100 + Math.random() * 900);
    if (connector === "github") {
      return {
        simulated: true,
        action: `${method} ${endpoint}`,
        pull_request: {
          number: id,
          draft: true,
          html_url: `https://github.com/nightshift-demo/app/pull/${id}`,
          state: "open",
        },
        payload,
      };
    }
    if (connector === "search") {
      return {
        simulated: true,
        results: [
          {
            title: "Fly.io Sprites — Hardware-Isolated Stateful MicroVMs for AI Agents",
            url: "https://fly.io/docs/sprites/",
            snippet:
              "Persistent Firecracker microVMs with sub-second checkpoints, scale-to-zero billing, and zero-secret Sprites Connectors.",
          },
          {
            title: "Sprites Connectors & Deny-by-Default Gateway Policies",
            url: "https://fly.io/hackmas/",
            snippet:
              "Credentials remain in the Fly control plane and are injected at the gateway with endpoint allow/block policies.",
          },
          {
            title: "Asynchronous Background Agent Platforms in 2026",
            url: "https://github.com/superfly/sprites-js",
            snippet:
              "Teams are shifting from synchronous chat assistants to sandboxed async agents with verification harnesses.",
          },
        ],
      };
    }
    return { simulated: true, connector, method, endpoint, payload };
  }
}
