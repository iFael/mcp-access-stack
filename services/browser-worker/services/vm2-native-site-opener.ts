import type { Page } from "playwright";
import type { BrowserWorkerConfig } from "../config/browser-worker-config.js";
import { remoteTabIdFor } from "../domain/browser-session-model.js";
import { vm2ProfileSlotKey } from "./vm2-profile-slot.js";
import type { AuthorizedSitePolicy } from "../domain/authorized-site-policy.js";
import { DirectPlaywrightDriver } from "../drivers/direct/direct-playwright-driver.js";
import {
  duringVm2SnapStartup, isVm2SnapChromiumProvider, type Vm2SnapChromiumProvider,
} from "../drivers/direct/vm2-snap-chromium-provider.js";

/** The installed Worker may only compose this port after the protected
 * release and supervisor are read from its local trusted bootstrap. No
 * request-supplied profile, URL, site policy or Page reaches this factory. */
export async function prepareBrowserOnlyLocalSite(
  config: BrowserWorkerConfig, provider: Vm2SnapChromiumProvider,
  releaseRoot: string, lifetime: AbortSignal,
) {
  if (config.host !== "127.0.0.1" || config.headless !== true ||
      lifetime.aborted || !isVm2SnapChromiumProvider(provider)) return null;
  const driver = new DirectPlaywrightDriver(config, "browser-only", provider, releaseRoot);
  const stop = () => { void driver.close().catch(() => {}); };
  lifetime.addEventListener("abort", stop, { once: true });
  try {
    await duringVm2SnapStartup(lifetime, () => driver.connect());
    const composed = driver.readVm2NativeSiteContext();
    if (!composed) throw new Error("No dedicated native browser qualification");
    const { group: nativeGroup, context, qualification } = composed;
    const viewProfileId = vm2ProfileSlotKey(qualification);
    if (!viewProfileId) throw new Error("No dedicated profile identity");
    const scope = AbortSignal.any([lifetime, nativeGroup.ended, qualification.ended]);
    if (scope.aborted) throw new Error("Dedicated native browser closed");
    scope.addEventListener("abort", stop, { once: true });
    const pages = new Map<string, { page: Page; origin: string; isCurrent: () => boolean }>();
    let opening = false;
    let closingMember = false;

    return Object.freeze({
      driver,
      viewProfileId,
      group: Object.freeze({
        ended: scope,
        memberLifecycleVersion: 2 as const,
        member(id: string) {
          const opened = pages.get(id);
          return !scope.aborted && opened?.isCurrent() ? nativeGroup.member(opened.page) : null;
        },
      }),
      // Private, exact-Page lookup for the independently authorized desktop
      // receiver. It confers no permission and never falls back to focus.
      readOwnedPageForDesktop(remoteId: string, signal: AbortSignal, stillAuthorized: () => boolean) {
        if (scope.aborted || signal.aborted || !stillAuthorized()) return null;
        const opened = pages.get(remoteId);
        if (!opened || !opened.isCurrent() || opened.page.context() !== context ||
            !nativeGroup.member(opened.page) || !qualification.isCurrent()) return null;
        try {
          return new URL(opened.page.url()).origin === opened.origin && stillAuthorized() ? opened.page : null;
        } catch { return null; }
      },
      async open(policy: AuthorizedSitePolicy, signal: AbortSignal, stillAuthorized: () => boolean, leaseExpiresAtMs?: number) {
        if (opening || closingMember || pages.size >= 2 || !nativeGroup.authorizeNetwork || leaseExpiresAtMs === undefined ||
            !Number.isSafeInteger(leaseExpiresAtMs) || leaseExpiresAtMs <= Date.now() ||
            scope.aborted || signal.aborted || !qualification.isCurrent() || !stillAuthorized()) return null;
        opening = true;
        const abort = AbortSignal.any([scope, signal]);
        const survivingPage = (remoteId: string) => [...pages].filter(([id]) => id !== remoteId);
        let owned: Page | undefined;
        let remoteId: string | undefined;
        let releaseRules: ((requireReadback?: true) => Promise<void>) | undefined;
        let disableNetwork: (() => void) | undefined;
        let stopOnMembership: (() => void) | undefined;
        let cleanup: Promise<void> | undefined;
        let promoted = false;
        const stillLive = () => !abort.aborted && qualification.isCurrent() &&
          Date.now() < leaseExpiresAtMs && (promoted || stillAuthorized());
        const retire = (proof?: true) => cleanup ??= (async () => {
          abort.removeEventListener("abort", retireOnAbort);
          stopOnMembership?.();
          disableNetwork?.();
          if (remoteId) pages.delete(remoteId);
          const candidate = owned;
          const closePage = () => candidate && !candidate.isClosed() ? candidate.close({ runBeforeUnload: false }) : undefined;
          if (proof) {
            // Last-tab removal retires the native group and observer. Prove
            // its exact DNR cleanup first, before Page.close can remove it.
            try {
              if (!candidate || candidate.isClosed() || !releaseRules || scope.aborted) throw new Error("Native page unavailable");
              await releaseRules(true);
              if (candidate.isClosed() || scope.aborted) throw new Error("Native page changed during retirement");
              await closePage();
              if (!candidate.isClosed()) throw new Error("Native page close not observed");
              return;
            } catch (error) { stop(); throw error; }
          }
          const cleanupResults = await Promise.allSettled([releaseRules?.(), closePage()]);
          if (cleanupResults.some(result => result.status === "rejected") || candidate && !candidate.isClosed()) {
            stop();
            throw new Error("Could not verify dedicated native Page retirement");
          }
        })();
        const retireOnAbort = () => { void retire().catch(() => {}); };
        abort.addEventListener("abort", retireOnAbort, { once: true });
        try {
          const page = await duringVm2SnapStartup(abort, async () => {
            const candidate = await context.newPage();
            if (!stillLive()) {
              void candidate.close({ runBeforeUnload: false }).catch(() => stop());
              throw new Error("Dedicated native Page admission ended");
            }
            owned = candidate;
            return candidate;
          });
          await duringVm2SnapStartup(abort, () => page.goto(nativeGroup.bindUrl, { waitUntil: "domcontentloaded" }));
          if (!stillLive() || page.context() !== context || page.url() !== nativeGroup.bindUrl ||
              !await duringVm2SnapStartup(abort, () => nativeGroup.bind(page))) return null;
          const membership = nativeGroup.member(page);
          if (!membership || !stillLive()) return null;
          membership.addEventListener("abort", retireOnAbort, { once: true });
          stopOnMembership = () => membership.removeEventListener("abort", retireOnAbort);
          const localNow = () => stillLive() && nativeGroup.member(page) === membership;
          const clear = await duringVm2SnapStartup(abort, async () => {
            const result = await nativeGroup.authorizeNetwork!(page, policy, localNow);
            if (result && !localNow()) {
              await result();
              return null;
            }
            return result;
          });
          if (!clear || !localNow()) {
            if (clear) await clear();
            return null;
          }
          releaseRules = clear;
          disableNetwork = driver.startVm2NativePageNetwork(page, policy, leaseExpiresAtMs, localNow) ?? undefined;
          if (!disableNetwork || !localNow()) return null;
          const response = await duringVm2SnapStartup(abort, () =>
            page.goto(policy.entryUrl, { waitUntil: "domcontentloaded" }));
          if (!localNow() || !response || response.status() >= 400 ||
              new URL(page.url()).origin !== policy.allowedOrigins[0]) return null;
          const remote = await driver.readVm2NativeOpenedPage(page);
          if (!remote?.id || !localNow()) return null;
          remoteId = remoteTabIdFor("direct", remote);
          pages.set(remoteId, { page, origin: policy.allowedOrigins[0], isCurrent: localNow });
          promoted = true;
          const confirmMemberRetirement = async (remaining: 0 | 1) => {
            if (opening || closingMember || cleanup || !promoted || !owned || owned.isClosed() ||
                !remoteId || scope.aborted || !localNow()) return false;
            const survivors = survivingPage(remoteId);
            if (survivors.length !== remaining || survivors.some(([, item]) => !item.isCurrent())) return false;
            closingMember = true;
            try {
              await retire(true);
              const survivor = survivors[0];
              const currentSurvivor = () => !!survivor && !scope.aborted &&
                pages.get(survivor[0]) === survivor[1] && survivor[1].isCurrent() &&
                nativeGroup.networkCurrent?.(survivor[1].page) === true;
              // A fresh observer readback after the target closes is required.
              // The local Page/AbortSignal alone can precede a Chrome event.
              const survived = remaining === 0 || (!!survivor && currentSurvivor() &&
                await nativeGroup.confirmNetworkMember?.(survivor[1].page) === true && currentSurvivor());
              if (pages.size !== remaining || pages.has(remoteId) || !page.isClosed() || !survived) {
                stop();
                return false;
              }
              return true;
            } finally { closingMember = false; }
          };
          return { remote, close: () => retire(),
            // The existing one-member IPC still must reap the Worker and
            // verify slot OFF. This proof alone says only what the Page did.
            confirmRetirement: () => confirmMemberRetirement(0),
            confirmMemberRetirement,
          };
        } catch { return null; }
        finally {
          try { if (!promoted) await retire(); }
          catch { stop(); }
          finally { opening = false; }
        }
      },
    });
  } catch {
    lifetime.removeEventListener("abort", stop);
    await driver.close().catch(() => {});
    return null;
  }
}
