import { describe, expect, it } from "@jest/globals";
import {
  UPDATE_CONTROL_DEPLOY_SECRET_INPUTS,
  UPDATE_CONTROL_DEPLOY_VARIABLE_INPUTS,
  validateUpdateControlDeployEnvironment,
  validateOracleWorkflowEnrollmentEnvironment,
} from "../../../../tooling/update-control-deploy-preflight.mjs";

const VALID_ENV = {
  UPDATE_CONTROL_EXPECTED_MAIN_SHA: "a1".repeat(20),
  UPDATE_CONTROL_ACTUAL_MAIN_SHA: "a1".repeat(20),
  UPDATE_CONTROL_CF_API_TOKEN: "cloudflare-deploy-token-test-value",
  UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN: "c".repeat(48),
  UPDATE_CONTROL_ADMIN_HMAC_KEY: "a".repeat(64),
  UPDATE_CONTROL_TOTP_ENCRYPTION_KEY: "d".repeat(64),
  CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
  MCP_UPDATE_CONTROL_PUBLIC_URL: "https://mcp-v3-update-control.mcp-v3-update-control.workers.dev/",
  UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL: "rafael@example.com",
};

describe("Update Control deploy configuration preflight", () => {
  it("requires infrastructure, local TOTP encryption and the single administrative HMAC", () => {
    expect(UPDATE_CONTROL_DEPLOY_SECRET_INPUTS).toEqual([
      "UPDATE_CONTROL_CF_API_TOKEN",
      "UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN",
      "UPDATE_CONTROL_ADMIN_HMAC_KEY",
      "UPDATE_CONTROL_TOTP_ENCRYPTION_KEY",
    ]);
    expect(UPDATE_CONTROL_DEPLOY_VARIABLE_INPUTS).toEqual([
      "CLOUDFLARE_ACCOUNT_ID",
      "MCP_UPDATE_CONTROL_PUBLIC_URL",
      "UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL",
    ]);
    expect(validateUpdateControlDeployEnvironment(VALID_ENV)).toEqual([]);
  });

  it("requires a matching canonical commit even if the manual form was submitted", () => {
    const sha = VALID_ENV.UPDATE_CONTROL_ACTUAL_MAIN_SHA;
    const message = "Deployment must match the approved main commit.";
    for (const invalid of [undefined, "", " ", sha.slice(0, 8), sha + " ", sha.toUpperCase(),
      "z".repeat(40), "0".repeat(40)]) {
      expect(validateUpdateControlDeployEnvironment({
        ...VALID_ENV, UPDATE_CONTROL_EXPECTED_MAIN_SHA: invalid,
      })).toEqual([message]);
      expect(validateUpdateControlDeployEnvironment({
        ...VALID_ENV, UPDATE_CONTROL_ACTUAL_MAIN_SHA: invalid,
      })).toEqual([message]);
    }
    for (const invalid of [undefined, "", sha.slice(0, 8), sha.toUpperCase(), "z".repeat(40)]) {
      expect(validateUpdateControlDeployEnvironment({
        ...VALID_ENV, UPDATE_CONTROL_EXPECTED_MAIN_SHA: invalid, UPDATE_CONTROL_ACTUAL_MAIN_SHA: invalid,
      })).toEqual([message]);
    }
  });

  it("fails every missing setting by name without exposing values", () => {
    for (const name of UPDATE_CONTROL_DEPLOY_SECRET_INPUTS) {
      const errors = validateUpdateControlDeployEnvironment({ ...VALID_ENV, [name]: "" });
      expect(errors.some((error) => error.includes(`secret ${name} is missing`))).toBe(true);
    }
    for (const name of UPDATE_CONTROL_DEPLOY_VARIABLE_INPUTS) {
      const errors = validateUpdateControlDeployEnvironment({ ...VALID_ENV, [name]: "" });
      expect(errors.some((error) => error.includes(`variable ${name} is missing`))).toBe(true);
    }
  });

  it("validates the local TOTP encryption key and bootstrap admin email", () => {
    expect(validateUpdateControlDeployEnvironment({
      ...VALID_ENV,
      UPDATE_CONTROL_TOTP_ENCRYPTION_KEY: "short",
    })).toContain("Required GitHub Environment secret UPDATE_CONTROL_TOTP_ENCRYPTION_KEY is invalid.");
    expect(validateUpdateControlDeployEnvironment({
      ...VALID_ENV,
      UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL: "not-an-email",
    })).toContain("Required GitHub Environment variable UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL is invalid.");
  });

  it("accepts only the canonical workers.dev root origin", () => {
    for (const value of [
      "http://mcp-v3-update-control.example.workers.dev/",
      "https://mcp-v3-update-control.example.test/",
      "https://other-worker.mcp-v3-update-control.workers.dev/",
      "https://mcp-v3-update-control.example.workers.dev/mcp",
      "https://mcp-v3-update-control.example.workers.dev/?unexpected=1",
      "https://user@mcp-v3-update-control.example.workers.dev/",
    ]) {
      expect(validateUpdateControlDeployEnvironment({
        ...VALID_ENV,
        MCP_UPDATE_CONTROL_PUBLIC_URL: value,
      }).some((error) => error.includes("MCP_UPDATE_CONTROL_PUBLIC_URL is invalid"))).toBe(true);
    }
  });

  it("rejects malformed secrets and never includes their values in diagnostics", () => {
    const sentinel = "NEVER-ECHO-THIS-SECRET-8j6Yp1";
    const errors = validateUpdateControlDeployEnvironment({
      ...VALID_ENV,
      UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN: "short",
      UPDATE_CONTROL_ADMIN_HMAC_KEY: sentinel,
      UPDATE_CONTROL_TOTP_ENCRYPTION_KEY: "short",
    });
    const diagnostics = errors.join("\n");
    expect(diagnostics).toContain("UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN");
    expect(diagnostics).toContain("UPDATE_CONTROL_ADMIN_HMAC_KEY");
    expect(diagnostics).toContain("UPDATE_CONTROL_TOTP_ENCRYPTION_KEY");
    expect(diagnostics).not.toContain(sentinel);
    expect(diagnostics).not.toContain("short");
  });

  it("keeps source enrollment optional and requires both independent credentials together", () => {
    const token = "e".repeat(64);
    const hmac = "f".repeat(64);
    expect(validateUpdateControlDeployEnvironment({
      ...VALID_ENV, UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN: token,
      UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY: hmac,
    })).toEqual([]);
    expect(validateUpdateControlDeployEnvironment({
      ...VALID_ENV, UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN: token,
    })).toEqual(["Required GitHub Environment secret UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY is missing."]);
    expect(validateUpdateControlDeployEnvironment({
      ...VALID_ENV, UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY: hmac,
    })).toEqual(["Required GitHub Environment secret UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN is missing."]);
  });

  it("rejects invalid or reused source enrollment credentials by name only", () => {
    const hmac = "f".repeat(64);
    for (const [token, key] of [
      ["invalid-provider-fixture", hmac],
      ["e".repeat(64), "invalid-hmac-fixture"],
      [hmac, hmac],
      ["e".repeat(64), VALID_ENV.UPDATE_CONTROL_ADMIN_HMAC_KEY],
    ]) {
      const errors = validateUpdateControlDeployEnvironment({
        ...VALID_ENV, UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN: token,
        UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY: key,
      });
      expect(errors).not.toEqual([]);
      expect(errors.join("\n")).not.toContain(token);
      expect(errors.join("\n")).not.toContain(key);
    }
  });

  it("enrolls only an independent workflow credential pair on the approved main commit", () => {
    const expected = "1".repeat(40);
    const workflow = {
      ...VALID_ENV,
      UPDATE_CONTROL_EXPECTED_MAIN_SHA: expected,
      UPDATE_CONTROL_ACTUAL_MAIN_SHA: expected,
      UPDATE_CONTROL_ORACLE_WORKFLOW_PROVIDER_TOKEN: "2".repeat(64),
      UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY: "3".repeat(64),
    };
    expect(validateOracleWorkflowEnrollmentEnvironment(workflow)).toEqual([]);
    expect(validateOracleWorkflowEnrollmentEnvironment({
      ...workflow, UPDATE_CONTROL_EXPECTED_MAIN_SHA: "wrong",
    })).toContain("Workflow enrollment must match the approved main commit.");
    expect(validateOracleWorkflowEnrollmentEnvironment({
      ...workflow, UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY: "",
    })).toContain("Required GitHub Environment secret UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY is missing.");
    const reused = validateOracleWorkflowEnrollmentEnvironment({
      ...workflow, UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY: workflow.UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY,
    });
    expect(reused.join("\n")).toContain("UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY");
    expect(reused.join("\n")).not.toContain(workflow.UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY);
    expect(validateOracleWorkflowEnrollmentEnvironment({
      ...workflow, UPDATE_CONTROL_ORACLE_WORKFLOW_PROVIDER_TOKEN: workflow.UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY,
    })).toContain("Oracle workflow provider and signing credentials must be distinct.");
  });

  it("removes legacy human-owner credentials from the deploy contract", () => {
    const names = [...UPDATE_CONTROL_DEPLOY_SECRET_INPUTS, ...UPDATE_CONTROL_DEPLOY_VARIABLE_INPUTS];
    expect(names).not.toContain("MCP_OWNER_TOKEN");
    expect(names).not.toContain("UPDATE_CONTROL_OWNER_TOKEN_NEXT");
    expect(names).not.toContain("UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY");
    expect(names).not.toContain("MICROSOFT_CLIENT_ID");
    expect(names).not.toContain("MICROSOFT_TENANT");
    expect(names).not.toContain("MICROSOFT_CLIENT_SECRET");
  });
});
