import { describe, expect, it } from "@jest/globals";
import { prepareInstalledVm2SnapSupervisor, readVm2SnapSupervisorRecord } from "../../services/vm2-snap-supervisor-client.js";

const record = {
  state: "leased", slotId: "auxiliary", snapId: "A".repeat(32), revision: "3620", version: "159.0.8154.107",
};
describe("installed VM2 supervisor inherited pipe", () => {
  it("accepts only exact bounded lease/observation/reaping records", () => {
    expect(readVm2SnapSupervisorRecord(JSON.stringify(record))).toEqual(record);
    expect(readVm2SnapSupervisorRecord('{"state":"observed"}')).toEqual({ state: "observed" });
    expect(readVm2SnapSupervisorRecord('{"state":"reaped"}')).toEqual({ state: "reaped" });
    for (const refused of [
      JSON.stringify({ ...record, ownerUserId: "fake", pid: 42, path: "/" }),
      JSON.stringify({ ...record, slotId: "other" }),
      JSON.stringify({ ...record, revision: "03620" }),
      JSON.stringify({ ...record, version: "n" }),
      JSON.stringify({ ...record, snapId: "".padEnd(600, "A") }),
      '{"state":"observed","state":"observed"}', '{"state":"observed","pid":7}', '{"state":"reaped"} ',
      '{"state":"verified_off"}', "VM2_SNAP_SLOT_PREFLIGHT_OFF_OK", '{"state":"leased"}',
    ]) expect(readVm2SnapSupervisorRecord(refused)).toBeNull();
  });

  it("accepts only an exact formatted supervisor renewal acknowledgment", () => {
    expect(readVm2SnapSupervisorRecord('{"state":"renewed","leaseRevision":2,"leaseExpiresAtMs":1780000000000}'))
      .toEqual({ state: "renewed", leaseRevision: 2, leaseExpiresAtMs: 1780000000000 });
    for (const refused of [
      '{"state":"renewed","leaseRevision":0,"leaseExpiresAtMs":1780000000000}',
      '{"state":"renewed","leaseRevision":2,"leaseExpiresAtMs":"1780000000000"}',
      '{"state":"renewed","leaseRevision":2,"leaseExpiresAtMs":1780000000000,"marker":true}',
      '{"state":"renewed","leaseRevision":1,"leaseRevision":2,"leaseExpiresAtMs":1780000000000}',
    ]) expect(readVm2SnapSupervisorRecord(refused)).toBeNull();
  });

  it("cannot qualify an arbitrary owner or use a checkout as a protected helper", async () => {
    const signal = new AbortController().signal;
    await expect(prepareInstalledVm2SnapSupervisor("https://example.test/", signal)).resolves.toBeNull();
    await expect(prepareInstalledVm2SnapSupervisor("usr_861facf8-e130-4d92-98fa-ababfcf5bced", signal)).resolves.toBeNull();
  });
});
