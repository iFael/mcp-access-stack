import { readFileSync } from "node:fs";
import { describe, expect, it } from "@jest/globals";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  diagnoseOAuthReprovisionStatus,
  executeOAuthReprovision,
  preflightOAuthReprovision,
} from "../../../../tooling/update-control-oauth-reprovision.mjs";
import {
  activateAdminBootstrap,
  diagnoseAdminBootstrap,
} from "../../../../tooling/update-control-admin-bootstrap.mjs";

const OPERATION_ID = "b795a30e-90d3-4a51-95ed-3c06bbc1e2ad";
const PUBLIC_URL = "https://mcp-v3-update-control.example.workers.dev";
const HMAC_KEY = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0")).join("");

function workflow(path: string) {
  return parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"));
}

function response(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function reproEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    UPDATE_CONTROL_OAUTH_MODE: "apply",
    UPDATE_CONTROL_OAUTH_OPERATION_ID: OPERATION_ID,
    UPDATE_CONTROL_ADMIN_HMAC_KEY: HMAC_KEY,
    MCP_UPDATE_CONTROL_PUBLIC_URL: PUBLIC_URL,
    ...overrides,
  };
}

function bootstrapEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    UPDATE_CONTROL_ADMIN_BOOTSTRAP_MODE: "bootstrap",
    UPDATE_CONTROL_ADMIN_BOOTSTRAP_OPERATION_ID: OPERATION_ID,
    UPDATE_CONTROL_ADMIN_HMAC_KEY: HMAC_KEY,
    MCP_UPDATE_CONTROL_PUBLIC_URL: PUBLIC_URL,
    ...overrides,
  };
}

describe("Update Control operational workflows", () => {
  it("reprovisions OAuth using functional mode and operation ID without a confirmation phrase", () => {
    const definition = workflow("../../../../.github/workflows/update-control-oauth-reprovision.yml");
    const inputs = definition.on.workflow_dispatch.inputs;
    expect(inputs.operation_id).toMatchObject({ required: true, type: "string" });
    expect(definition.jobs.diagnose.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(definition.jobs.diagnose.if).toContain("github.ref == 'refs/heads/main'");
    expect(definition.jobs.reprovision.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(definition.jobs.reprovision.if).toContain("github.ref == 'refs/heads/main'");
    expect(definition.concurrency).toEqual({
      group: "update-control-production",
      "cancel-in-progress": false,
    });
    expect(definition.jobs.reprovision.environment.name).toBe("update-control-production");
    const serialized = JSON.stringify(definition);
    expect(serialized).toContain("UPDATE_CONTROL_ADMIN_HMAC_KEY");
    expect(serialized).not.toContain("UPDATE_CONTROL_OWNER_TOKEN_NEXT");
    expect(serialized).not.toContain("MCP_OWNER_TOKEN");
    expect(serialized).not.toContain("UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY");
    expect(serialized).not.toContain("wrangler secret put");

    expect(inputs.confirm_reprovision).toBeUndefined();
    expect(inputs).toMatchObject({
      mode: { required: true, type: "choice", options: ["diagnose", "apply"] },
    });
    expect(definition.jobs.diagnose.if).toContain("inputs.mode == 'diagnose'");
    expect(definition.jobs.reprovision.if).toContain("inputs.mode == 'apply'");
    expect(serialized).not.toMatch(/confirm_reprovision|REPROVISION_OAUTH_AND_INVALIDATE_ALL_SESSIONS|UPDATE_CONTROL_OAUTH_CONFIRM/u);
  });

  it("normal deploy uses workflow dispatch on main without a magic confirmation input", () => {
    const definition = workflow("../../../../.github/workflows/update-control-deploy.yml");
    const deploy = definition.jobs.deploy;
    expect(deploy.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(deploy.if).toContain("github.ref == 'refs/heads/main'");
    expect(deploy.environment.name).toBe("update-control-production");
    expect(definition.concurrency).toEqual({
      group: "update-control-production",
      "cancel-in-progress": false,
    });
    const serialized = JSON.stringify(deploy);
    expect(definition.on.workflow_dispatch.inputs.operation).toMatchObject({
      default: "no-action",
      type: "choice",
      options: ["no-action", "deploy", "oracle-workflow-read-enrollment"],
    });
    expect(deploy.if).toContain("inputs.operation == 'deploy'");
    expect(serialized).not.toMatch(/confirm_deploy|DEPLOY_UPDATE_CONTROL/u);
    expect(serialized).toContain("UPDATE_CONTROL_ADMIN_HMAC_KEY");
    expect(serialized).toContain("UPDATE_CONTROL_TOTP_ENCRYPTION_KEY");
    expect(serialized).toContain("UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL");
    expect(serialized).toContain("wrangler secret put UPDATE_CONTROL_ADMIN_HMAC_KEY");
    expect(serialized).toContain("wrangler secret put UPDATE_CONTROL_TOTP_ENCRYPTION_KEY");
    expect(serialized).not.toContain("MICROSOFT_CLIENT_SECRET");
    expect(serialized).not.toContain("MICROSOFT_CLIENT_ID");
    expect(serialized).not.toContain("MICROSOFT_TENANT");
    expect(serialized).not.toContain("MCP_OWNER_TOKEN");
    expect(serialized).not.toContain("UPDATE_CONTROL_OWNER_TOKEN_NEXT");
    expect(serialized).not.toContain("UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY");
  });

  it("retires the spent one-time choices and their protected jobs", () => {
    const definition = workflow("../../../../.github/workflows/update-control-deploy.yml");
    const serialized = JSON.stringify(definition);
    for (const retired of ["stage-code-only-once", "qualify-module-assets", "inspect-worker-origin",
      "inspect-worker-model", "--bootstrap-stage", "--qualify-release", "--inspect-origin",
      "--pack-bootstrap", "--pack-release", "--pack-origin"]) {
      expect(serialized).not.toContain(retired);
    }
    expect(Object.keys(definition.jobs).sort()).toEqual(["deploy", "enroll-workflow-read", "validate"]);
    expect(JSON.stringify(definition.jobs.validate)).not.toContain("secrets.");
    expect(definition.jobs.validate.environment).toBeUndefined();
  });

  it("checks the entered SHA before starting any manual job", () => {
    const { jobs, on } = workflow("../../../../.github/workflows/update-control-deploy.yml");
    const input = on.workflow_dispatch.inputs.expected_main_sha;
    expect(input).toMatchObject({ required: true, type: "string" });
    expect(input).not.toHaveProperty("default");
    for (const name of ["deploy", "enroll-workflow-read"]) {
      expect(jobs[name].if).toContain("inputs.expected_main_sha == github.sha");
    }
    const steps = jobs.deploy.steps;
    const preflight = steps.findIndex((step: { run?: string }) =>
      step.run === "node tooling/update-control-deploy-preflight.mjs");
    expect(preflight).toBeGreaterThan(-1);
    expect(steps[preflight].env).toMatchObject({
      UPDATE_CONTROL_EXPECTED_MAIN_SHA: "${{ inputs.expected_main_sha }}",
      UPDATE_CONTROL_ACTUAL_MAIN_SHA: "${{ github.sha }}",
    });
    expect(steps.findIndex((step: { run?: string }) =>
      /wrangler (secret put|deploy)/u.test(step.run ?? ""))).toBeGreaterThan(preflight);
  });

  it("keeps the default inert and separates the two remaining manual operations", () => {
    const { jobs, on } = workflow("../../../../.github/workflows/update-control-deploy.yml");
    expect(Object.keys(on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
    expect(jobs.validate.if).toBe("${{ github.event_name == 'pull_request' }}");
    const selections = Object.fromEntries(Object.entries(jobs).map(([name, job]) => {
      const condition = (job as { if: string }).if;
      expect(condition).not.toContain("no-action");
      return [name, [...condition.matchAll(/inputs\.operation == '([^']+)'/gu)].map(match => match[1])];
    }));
    expect(selections).toEqual({
      validate: [], deploy: ["deploy"], "enroll-workflow-read": ["oracle-workflow-read-enrollment"],
    });
  });

  it("enrolls workflow credentials separately without redeploying code or replacing source secrets", () => {
    const definition = workflow("../../../../.github/workflows/update-control-deploy.yml");
    const enroll = definition.jobs["enroll-workflow-read"];
    expect(enroll.if).toContain("github.ref == 'refs/heads/main'");
    expect(enroll.if).toContain("inputs.operation == 'oracle-workflow-read-enrollment'");
    expect(enroll.environment.name).toBe("update-control-production");
    expect(enroll.permissions).toEqual({ contents: "read" });
    const setupNode = (job: { steps: Array<{ uses?: string }> }) =>
      job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.uses;
    expect(setupNode(definition.jobs.deploy)).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/u);
    expect(setupNode(enroll)).toBe(setupNode(definition.jobs.deploy));
    expect(enroll.steps[0].with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
    const preflight = enroll.steps.find(
      (step: {run?: string}) => step.run?.includes("--oracle-workflow-enrollment"),
    );
    expect(preflight.env).toMatchObject({
      UPDATE_CONTROL_EXPECTED_MAIN_SHA: "${{ inputs.expected_main_sha }}",
      UPDATE_CONTROL_ACTUAL_MAIN_SHA: "${{ github.sha }}",
    });
    const serialized = JSON.stringify(enroll);
    expect(Array.from(serialized.matchAll(/wrangler secret put ([A-Z_]+)/gu), (match) => match[1])).toEqual([
      "UPDATE_CONTROL_ORACLE_WORKFLOW_PROVIDER_TOKEN",
      "UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY",
    ]);
    expect(serialized).not.toContain("wrangler deploy");
    expect(serialized).not.toContain("UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED");
  });

  it("diagnoses and applies reprovision using the same operation id without replacement credentials", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    expect(await diagnoseOAuthReprovisionStatus({
      env: reproEnv({ UPDATE_CONTROL_OAUTH_CONFIRM: undefined }),
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), init });
        return response({ operationId: OPERATION_ID, status: "not_executed" });
      },
    })).toEqual({
      operationId: OPERATION_ID,
      httpStatus: 200,
      status: "not_executed",
      error: null,
    });

    expect(await preflightOAuthReprovision({
      env: reproEnv(),
      fetchImpl: async () => response({ operationId: OPERATION_ID, status: "not_executed" }),
    })).toEqual({ operationId: OPERATION_ID, status: "not_executed" });

    const sequence = [
      response({ operationId: OPERATION_ID, status: "not_executed" }),
      response({ operationId: OPERATION_ID, status: "in_progress" }, 202),
      response({ operationId: OPERATION_ID, status: "completed" }),
    ];
    expect(await executeOAuthReprovision({
      env: reproEnv(),
      fetchImpl: async () => sequence.shift()!,
      sleep: async () => {},
    })).toEqual({ operationId: OPERATION_ID, status: "completed" });

    expect(requests[0]?.init.headers).toMatchObject({
      authorization: expect.stringMatching(/^HMAC-SHA256 v1=/u),
    });
  });

  it("stops reprovision on outcome_unknown instead of blindly retrying", async () => {
    const requests: RequestInit[] = [];
    await expect(executeOAuthReprovision({
      env: reproEnv(),
      fetchImpl: async (_url, init) => {
        requests.push(init);
        if (init.method === "GET") return response({ operationId: OPERATION_ID, status: "in_progress" });
        return response({ operationId: OPERATION_ID, status: "outcome_unknown" }, 503);
      },
      sleep: async () => {},
    })).rejects.toThrow("outcome_unknown");
    expect(requests.map((item) => item.method)).toEqual(["GET", "POST"]);
  });

  it("activates first-admin bootstrap using functional mode and operation ID without a confirmation phrase", async () => {
    const definition = workflow("../../../../.github/workflows/update-control-admin-bootstrap.yml");
    const inputs = definition.on.workflow_dispatch.inputs;
    expect(inputs.operation_id).toMatchObject({ required: true, type: "string" });
    expect(definition.jobs.diagnose.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(definition.jobs.diagnose.if).toContain("github.ref == 'refs/heads/main'");
    expect(definition.jobs.bootstrap.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(definition.jobs.bootstrap.if).toContain("github.ref == 'refs/heads/main'");
    expect(definition.concurrency).toEqual({
      group: "update-control-production",
      "cancel-in-progress": false,
    });
    expect(definition.jobs.bootstrap.environment.name).toBe("update-control-production");
    const serialized = JSON.stringify(definition);
    expect(serialized).toContain("UPDATE_CONTROL_ADMIN_HMAC_KEY");
    expect(serialized).not.toContain("MCP_OWNER_TOKEN");

    expect(inputs.confirm_bootstrap).toBeUndefined();
    expect(inputs).toMatchObject({
      mode: { required: true, type: "choice", options: ["diagnose", "bootstrap"] },
    });
    expect(definition.jobs.diagnose.if).toContain("inputs.mode == 'diagnose'");
    expect(definition.jobs.bootstrap.if).toContain("inputs.mode == 'bootstrap'");
    expect(serialized).not.toMatch(/confirm_bootstrap|BOOTSTRAP_UPDATE_CONTROL_ADMIN|UPDATE_CONTROL_ADMIN_BOOTSTRAP_CONFIRM/u);

    expect(await diagnoseAdminBootstrap({
      env: bootstrapEnv({ UPDATE_CONTROL_ADMIN_BOOTSTRAP_MODE: undefined }),
      fetchImpl: async () => response({ operationId: OPERATION_ID, status: "not_executed" }),
    })).toEqual({
      operationId: OPERATION_ID,
      httpStatus: 200,
      status: "not_executed",
      error: null,
    });

    const methods: string[] = [];
    expect(await activateAdminBootstrap({
      env: bootstrapEnv(),
      fetchImpl: async (_url, init) => {
        methods.push(String(init.method));
        return methods.length === 1
          ? response({ operationId: OPERATION_ID, status: "not_executed" })
          : response({ operationId: OPERATION_ID, status: "ready" });
      },
    })).toEqual({ operationId: OPERATION_ID, status: "ready" });
    expect(methods).toEqual(["GET", "POST"]);
  });

  it("rejects malformed admin HMAC configuration before network access", async () => {
    const fetchImpl = async () => {
      throw new Error("network must not be reached");
    };
    for (const override of [
      { UPDATE_CONTROL_ADMIN_HMAC_KEY: undefined },
      { UPDATE_CONTROL_ADMIN_HMAC_KEY: "short" },
      { UPDATE_CONTROL_ADMIN_HMAC_KEY: "A".repeat(64) },
    ]) {
      await expect(preflightOAuthReprovision({
        env: reproEnv(override),
        fetchImpl,
      })).rejects.toThrow();
      await expect(activateAdminBootstrap({
        env: bootstrapEnv(override),
        fetchImpl,
      })).rejects.toThrow();
    }
  });
});
