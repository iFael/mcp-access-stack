import { expect, it, jest } from "@jest/globals";
import { readBrowserOnlyCloseSite } from "../../../packages/mcp-core/src/browser-only-lifecycle-close.js";
import {
  BrowserOnlyEnrollmentRoute, readBrowserOnlyEnrollmentRoutePolicy,
} from "../src/control-plane/browser-only-enrollment-route.js";
import {
  fixtureMcpBearer, fixtureMcpRedirectUri, prepareComposedBrowserOnlyConnection, registerFixtureMcpClient,
} from "./browser-only-composed-viewer-fixture.js";

const origin = "https://mcp-b-close.fixture.invalid";
const password = "TEST isolated fixture owner password";
const siteId = "fixture-close";
const opKey = (operationId: string) => "browser-only:open-operation:v1:" + operationId;

it.each(["oauth-revoked", "deadline-during-commit"] as const)(
  "records exact WSS retirement but does not publish when %s; same ID only reads after reauth",
  async scenario => {
    jest.useFakeTimers({ now: new Date("2029-01-02T12:00:00Z") });
    try {
      let receiver: ((message: string) => void) | undefined;
      let attachment: unknown = null;
      let socketClosed = false;
      const sentClose = Promise.withResolvers<string>();
      const socket = {
        get readyState() { return socketClosed ? 3 : 1; },
        close() { socketClosed = true; },
        send(message: string) { receiver?.(message); },
        serializeAttachment(value: unknown) { attachment = value; },
        deserializeAttachment() { return attachment; },
      } as unknown as Parameters<typeof prepareComposedBrowserOnlyConnection>[3];
      const edge = await prepareComposedBrowserOnlyConnection(origin, password, undefined, socket, true);
      const clientId = await registerFixtureMcpClient(edge.oauth, origin);
      Object.assign(edge.config, {
        MCP_BROWSER_ONLY_SITE_OPEN_ENABLED: "true",
        MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify({ version: 1, revision: 1, clientId,
          redirectUri: fixtureMcpRedirectUri, sites: [{ siteId, origin: "https://allowed.invalid", mcpClose: true }] }),
      });
      const setup = new BrowserOnlyEnrollmentRoute(edge.storage, {
        authenticate: req => edge.oauth.authenticateViewer(req),
        credentialVersion: () => edge.oauth.viewerCredentialVersion(),
        runBrowserOnlyAuthorityMutation: work => edge.lane.runAuthorityMutation(work),
      }, () => readBrowserOnlyEnrollmentRoutePolicy(edge.config));
      const setupPath = origin + "/setup/vm2";
      let cookie = "";
      const post = (body: Record<string, string>) => setup.handle(new Request(setupPath, {
        method: "POST", headers: { origin, "sec-fetch-site": "same-origin", cookie },
        body: new URLSearchParams(body),
      }));
      const login = await post({ action: "login", owner_password: password });
      cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).not.toBe("");
      const decision = await post({ action: "begin_sites" });
      expect(decision.status).toBe(200);
      const form = await decision.text();
      expect(form).toContain("fechar a própria aba da VM2 pelo chat");
      const field = (name: string) => new RegExp('name="' + name + '" value="([^"]+)"', "u").exec(form)?.[1] ?? "";
      const confirmed = await post({ action: "confirm_sites", operation_id: field("operation_id"),
        confirmation_digest: field("confirmation_digest"), owner_password: password });
      expect(confirmed.status).toBe(303);
      const location = confirmed.headers.get("location");
      if (!location) throw new Error("Expected status readback");
      const status = await setup.handle(new Request(origin + location, {
        headers: { cookie, "sec-fetch-site": "same-origin" },
      }));
      expect(status.status).toBe(200);

      const oldBearer = await fixtureMcpBearer(edge.oauth, origin, password, clientId);
      const request = (token: string) => new Request(origin + "/mcp", {
        method: "POST", headers: { authorization: "Bearer " + token },
      });
      const who = await edge.oauth.authenticate(request(oldBearer));
      const scope = { ownerUserId: edge.lease.ownerUserId, taskId: "task-" + crypto.randomUUID(), sessionId: crypto.randomUUID() };
      const { attemptId, browserEpoch, connectionGeneration, slotRevision } = edge.lease;
      await edge.lane.receiveBrowserOnlyMessage(edge.socket, JSON.stringify({
        type: "scope-ready", ...scope, attemptId, browserEpoch, connectionGeneration, slotRevision,
      }));
      const op = crypto.randomUUID(), tabId = crypto.randomUUID(), closeId = crypto.randomUUID();
      let closeSends = 0;
      receiver = message => {
        const packet = JSON.parse(message) as { type: string; command?: { operationId: string } };
        if (packet.type === "close-site") {
          closeSends++;
          sentClose.resolve(message);
        }
        if (packet.type === "open-site" && packet.command?.operationId === op) {
          const tab = { tabId, taskId: scope.taskId, purpose: siteId, ownership: "mcp",
            lifecycle: "task-scoped", reusable: false, sticky: true, protected: true,
            createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() };
          void edge.lane.receiveBrowserOnlyMessage(edge.socket, JSON.stringify({
            type: "open-result", operationId: op, result: { operationId: op, tabId, selectionRevision: 2, tab },
          }));
        }
      };
      const verify = (token: string): Parameters<typeof edge.lane.requestBrowserOnlyOwnerClose>[4] =>
        (tx, expected) => edge.oauth.authenticatePinnedBrowserOnlyClient(request(token), tx, expected);
      expect(await edge.lane.requestBrowserOnlyOwnerOpen(op, siteId, request(oldBearer).signal, who, verify(oldBearer)))
        .toMatchObject({ receipt: { operationId: op, tabId } });
      const emit = jest.fn((live: () => boolean) => live());
      const run = (token: string) => edge.lane.requestBrowserOnlyOwnerClose(
        op, closeId, request(token).signal, who, verify(token), emit);
      const pending = run(oldBearer);
      const wire = await Promise.race([sentClose.promise, pending.then(() => { throw new Error("No close dispatched"); })]);
      const command = readBrowserOnlyCloseSite(wire);
      if (!command) throw new Error("No exact B close command");
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      if (scenario === "oauth-revoked") {
        expect((await edge.lane.runAuthorityMutation(() => edge.oauth.handle(new Request(origin + "/revoke", {
          method: "POST", body: new URLSearchParams({ token: oldBearer }),
        }))))?.status).toBe(200);
      } else {
        edge.storage.onStagedPut((key, row) => {
          if (key === opKey(op) && (row as { state: string })?.state === "closed") jest.setSystemTime(command.deadlineAtMs);
        });
      }
      await edge.lane.receiveBrowserOnlyMessage(edge.socket,
        JSON.stringify({ type: "close-result", version: 1, command, state: "browser-slot-off" }));
      expect(await pending).toBe(false);
      expect(emit).not.toHaveBeenCalled();
      expect(await edge.storage.get(opKey(op))).toMatchObject({ state: "closed", close: { closeOperationId: closeId } });
      if (scenario === "oauth-revoked") {
        expect(await run(oldBearer)).toBe(false);
        expect(emit).not.toHaveBeenCalled();
      }
      const current = scenario === "oauth-revoked" ? await fixtureMcpBearer(edge.oauth, origin, password, clientId) : oldBearer;
      expect(await run(current)).toBe(true);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(closeSends).toBe(1);
    } finally { jest.useRealTimers(); }
  },
);
