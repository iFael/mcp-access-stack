import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolSecurityScheme } from "./chatgpt-tools-list.js";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);

export function registerCredentialQualificationTool(server: McpServer, securitySchemes: ToolSecurityScheme[]): void {
  server.registerTool("credential_qualification", {
    title: "Qualify isolated credential handoff",
    description: "Owner only. Synthetic qualification, not credential issuance or real provider access. issue requires operationId (reuse the same UUID after uncertain delivery); status, execute and cancel require ticketId. The owner enters only the synthetic fixture on the unshared authenticated admin page. Never send secrets, envelopes, arbitrary commands or destinations through this tool. Execution is limited to the fixed synthetic consumer. Unavailable until separately enrolled and enabled.",
    inputSchema: z.strictObject({
      action: z.enum(["issue", "status", "execute", "cancel"]),
      operationId: uuid.optional(),
      ticketId: uuid.optional(),
    }),
    outputSchema: z.strictObject({
      qualificationOnly: z.literal(true),
      ticketId: uuid,
      operationId: uuid.optional(),
      inputPage: z.literal("/admin/devices/credentials").optional(),
      state: z.enum(["awaiting_input", "ready", "running", "succeeded", "outcome_unknown", "cancelled", "expired"]).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: { securitySchemes },
  }, async () => ({
    isError: true, content: [{ type: "text" as const, text: "CREDENTIAL_QUALIFICATION_EDGE_ONLY" }],
  }));
}
