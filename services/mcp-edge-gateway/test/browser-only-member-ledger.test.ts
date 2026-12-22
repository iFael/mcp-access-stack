import { expect, it } from "@jest/globals";
import { moveVm2Member, readVm2MemberGroup, reserveVm2Member } from "../src/control-plane/browser-only-member-ledger.js";

const op = (n: number) => "8c000000-0000-4000-8000-" + String(n).padStart(12, "0");
const scope = "test-only-exact-site-owner-lease";
const move = (prior: unknown, id: number, transition: "opened" | "closing" | "closed") =>
  moveVm2Member(prior, scope, op(id), transition);
const claim = (prior: unknown, id: number) => reserveVm2Member(prior, scope, op(id));

it("retains a single transition and exact member aliases on a bounded scope", () => {
  const first = claim(undefined, 1);
  expect(first).not.toBeNull();
  expect(claim(first, 2)).toBeNull();
  const firstLive = move(first, 1, "opened");
  expect(reserveVm2Member(firstLive, "different-site-or-lease", op(2))).toBeNull();
  expect(move(firstLive, 1, "closed")).toBeNull();
  const second = claim(firstLive, 2);
  expect(move(second, 1, "closing")).toBeNull();
  expect(move(second, 1, "opened")).toBeNull();
  const both = move(second, 2, "opened");
  expect(claim(both, 3)).toBeNull();
  const closing = move(both, 1, "closing");
  expect(claim(closing, 3)).toBeNull();
  expect(move(closing, 2, "closed")).toBeNull();
  const neighbor = move(closing, 1, "closed");
  expect(neighbor?.members).toEqual([{ operationId: op(1), state: "closed" }, { operationId: op(2), state: "opened" }]);
  expect(claim(neighbor, 1)).toBeNull();
  expect(claim(neighbor, 3)).not.toBeNull();
});

it("never downgrades, rewinds a full ledger, or reopens a retired slot", () => {
  expect(claim(op(1), 2)).toBeNull(); // Old v1 attempt.
  const first = move(claim(undefined, 1), 1, "opened");
  const ended = move(move(first, 1, "closing"), 1, "closed");
  expect(claim(ended, 2)).toBeNull();
  const both = move(claim(first, 2), 2, "opened");
  const secondOnly = move(move(both, 1, "closing"), 1, "closed");
  const third = move(claim(secondOnly, 3), 3, "opened");
  const thirdOnly = move(move(third, 2, "closing"), 2, "closed");
  const fourth = move(claim(thirdOnly, 4), 4, "opened");
  const fourthOnly = move(move(fourth, 3, "closing"), 3, "closed");
  expect(fourthOnly?.members).toHaveLength(4);
  expect(claim(fourthOnly, 5)).toBeNull();
  expect(readVm2MemberGroup({ ...both, members: [...both!.members, { operationId: op(1), state: "closed" }] })).toBeNull();
  expect(readVm2MemberGroup({ ...first, members: [{ operationId: op(1) + "\n", state: "opened" }] })).toBeNull();
});
