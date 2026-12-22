import { expect, it, jest } from "@jest/globals";
import { encodeBrowserOnlyCloseResultV2, readBrowserOnlyCloseSite, readBrowserOnlyCloseSiteV2 } from
  "../../../packages/mcp-core/src/browser-only-lifecycle-close.js";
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

it.each(["oauth-revoked", "deadline-during-commit", "same-site-two-members"] as const)(
  "fences the exact WSS retirement, receipt and publication: %s",
  async scenario => {
    jest.useFakeTimers({ now: new Date("2029-01-02T12:00:00Z") });
    try {
      let receiver: ((message: string) => void) | undefined;
      let attachment: unknown = null;
      let socketClosed = false;
      let sentClose = Promise.withResolvers<string>();
      const multi = scenario === "same-site-two-members";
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
        ...(multi ? { MCP_BROWSER_ONLY_MCP_READ_ENABLED: "true" } : {}),
        MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify({ version: 1, revision: 1, clientId,
          redirectUri: fixtureMcpRedirectUri, sites: [{ siteId, origin: "https://allowed.invalid", mcpClose: true, ...(multi ? { mcpRead: true } : {}) }] }),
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
        ...(multi ? { siteLifecycleVersion: 2 } : {}),
      }));
      const op = crypto.randomUUID(), tabId = crypto.randomUUID(), closeId = crypto.randomUUID();
      const neighbor = crypto.randomUUID(), neighborTab = crypto.randomUUID();
      const tabIds = new Map([[op, tabId], [neighbor, neighborTab]]);
      let closeSends = 0;
      let openSends = 0;
      receiver = message => {
        const packet = JSON.parse(message) as { type: string; requestId?: string; command?: { operationId: string } };
        if (packet.type === "browser-only-tabs" && packet.requestId) {
          // Native discovery can be stale. Only the durable current, authorized
          // aliases may be emitted beyond this internal transport boundary.
          void edge.lane.receiveBrowserOnlyMessage(edge.socket, JSON.stringify({
            type: "browser-only-tabs-result", version: 1, requestId: packet.requestId,
            status: "ok", tabRefs: [tabId, neighborTab, crypto.randomUUID()],
          }));
        }
        if (packet.type === "close-site" || packet.type === "close-site-v2") {
          closeSends++;
          sentClose.resolve(message);
        }
        const operationId = packet.command?.operationId;
        const nativeTab = operationId === undefined ? undefined : tabIds.get(operationId);
        if (packet.type === "open-site" && operationId && nativeTab) {
          openSends++;
          const tab = { tabId: nativeTab, taskId: scope.taskId, purpose: siteId, ownership: "mcp",
            lifecycle: "task-scoped", reusable: false, sticky: true, protected: true,
            createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() };
          void edge.lane.receiveBrowserOnlyMessage(edge.socket, JSON.stringify({
            type: "open-result", operationId, result: { operationId, tabId: nativeTab, selectionRevision: 2, tab },
          }));
        }
      };
      const verify = (token: string): Parameters<typeof edge.lane.requestBrowserOnlyOwnerClose>[4] =>
        (tx, expected) => edge.oauth.authenticatePinnedBrowserOnlyClient(request(token), tx, expected);
      expect(await edge.lane.requestBrowserOnlyOwnerOpen(op, siteId, request(oldBearer).signal, who, verify(oldBearer)))
        .toMatchObject({ receipt: { operationId: op, tabId } });
      const emit = jest.fn((live: () => boolean, _retirement: "member-retired" | "browser-slot-off") => live());
      if (multi) {
        expect(await edge.lane.requestBrowserOnlyOwnerOpen(neighbor, siteId, request(oldBearer).signal, who, verify(oldBearer)))
          .toMatchObject({ receipt: { operationId: neighbor, tabId: neighborTab } });
        expect(await edge.lane.requestBrowserOnlyOwnerOpen(crypto.randomUUID(), siteId, request(oldBearer).signal, who, verify(oldBearer)))
          .toBeNull();
        expect(openSends).toBe(2);
        expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
        const exact = (operationId: string, id: string) => edge.lane.readBrowserOnlyViewerTarget(edge.storage, {
          runtimeId: edge.lease.runtimeId, browserEpoch, taskId: scope.taskId, tabId: id || "vm2-tab:" + operationId,
        }, "fixture-profile");
        const tabA = (await exact(op, ""))?.selection;
        const tabB = (await exact(neighbor, ""))?.selection;
        if (!tabA || !tabB) throw new Error("Missing admitted sibling selection");
        expect(tabA.tabId).toBe(tabId);
        expect(tabB.tabId).toBe(neighborTab);
        expect(edge.lane.isBrowserOnlyViewerScopeSelected(tabA)).toBe(true);
        expect(edge.lane.isBrowserOnlyViewerScopeSelected(tabB)).toBe(false);
        expect(await exact(neighbor, neighborTab)).toBeNull();
        const announced: string[][] = [];
        const list = (member: string) => edge.lane.requestBrowserOnlyOwnerTabs(
          member, request(oldBearer).signal, who, verify(oldBearer), (stillLive, aliases) => {
            if (!stillLive()) return false;
            announced.push([...aliases]);
            return true;
          });
        expect(await list(op)).toBe(true);
        expect(announced.at(-1)).toEqual(["vm2-tab:" + op, "vm2-tab:" + neighbor]);
        const close = (member: string, closeOperationId: string) => edge.lane.requestBrowserOnlyOwnerClose(
          member, closeOperationId, request(oldBearer).signal, who, verify(oldBearer), emit);
        const first = close(op, closeId);
        const firstWire = await Promise.race([sentClose.promise, first.then(() => { throw Error("Missing first close"); })]);
        const firstCommand = readBrowserOnlyCloseSiteV2(firstWire);
        if (firstCommand?.expectedRetirement !== "member-retired") throw Error("Wrong member close proof");
        expect(await exact(op, "")).toBeNull();
        expect((await exact(neighbor, ""))?.selection.tabId).toBe(neighborTab);
        expect(edge.lane.isBrowserOnlyViewerScopeSelected(tabA)).toBe(false);
        expect(edge.lane.isBrowserOnlyViewerScopeSelected(tabB)).toBe(false); // No automatic switch after close.
        await edge.lane.receiveBrowserOnlyMessage(edge.socket, JSON.stringify({
          type: "close-result-v2", version: 2, command: firstCommand, proof: "browser-slot-off",
        }));
        expect(await edge.storage.get(opKey(op))).toMatchObject({ state: "closing" });
        const firstAck = encodeBrowserOnlyCloseResultV2(firstCommand, "member-retired");
        if (!firstAck) throw Error("Missing member-retired ACK");
        await edge.lane.receiveBrowserOnlyMessage(edge.socket, firstAck);
        expect(await first).toBe(true);
        expect(emit).toHaveBeenLastCalledWith(expect.any(Function), "member-retired");
        expect(socketClosed).toBe(false);
        expect((await exact(neighbor, ""))?.selection.tabId).toBe(neighborTab);
        expect(await list(op)).toBe(false);
        expect(await list(neighbor)).toBe(true);
        expect(announced.at(-1)).toEqual(["vm2-tab:" + neighbor]);
        expect(await close(op, closeId)).toBe(true);
        expect(closeSends).toBe(1);
        expect(await close(neighbor, closeId)).toBe(false);
        const endId = crypto.randomUUID();
        sentClose = Promise.withResolvers<string>();
        const end = close(neighbor, endId);
        const endWire = await Promise.race([sentClose.promise, end.then(() => { throw Error("Missing final close"); })]);
        const endCommand = readBrowserOnlyCloseSiteV2(endWire);
        if (endCommand?.expectedRetirement !== "browser-slot-off") throw Error("Wrong final close proof");
        const endAck = encodeBrowserOnlyCloseResultV2(endCommand, "browser-slot-off");
        if (!endAck) throw Error("Missing slot-OFF ACK");
        await edge.lane.receiveBrowserOnlyMessage(edge.socket, endAck);
        expect(await end).toBe(true);
        expect(emit).toHaveBeenLastCalledWith(expect.any(Function), "browser-slot-off");
        expect(socketClosed).toBe(true);
        expect(closeSends).toBe(2);
        expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage, neighbor)).toBeNull();
        return;
      }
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
