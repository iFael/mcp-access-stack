import test from "node:test";
import assert from "node:assert/strict";
import { preferUbuntuArchive } from "./prefer-ubuntu-archive.mjs";

test("prefers the existing official HTTPS archive and preserves fallback metadata", () => {
  const input = [
    "# runner mirrors",
    "http://us-west-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:1 arch:amd64",
    "https://archive.ubuntu.com/ubuntu/\tpriority:2",
    "https://security.ubuntu.com/ubuntu/\tpriority:3 suite:resolute-security",
    "",
  ].join("\n");
  const expected = [
    "# runner mirrors",
    "http://us-west-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:2 arch:amd64",
    "https://archive.ubuntu.com/ubuntu/\tpriority:1",
    "https://security.ubuntu.com/ubuntu/\tpriority:3 suite:resolute-security",
    "",
  ].join("\n");
  assert.equal(preferUbuntuArchive(input), expected);
  assert.equal(preferUbuntuArchive(expected), expected);
});

test("prioritizes unranked HTTPS archive without removing unranked fallbacks", () => {
  const input = "http://regional.example/ubuntu/\nhttps://archive.ubuntu.com/ubuntu\n";
  assert.equal(preferUbuntuArchive(input), "http://regional.example/ubuntu/\nhttps://archive.ubuntu.com/ubuntu\tpriority:1\n");
});

test("preserves other sources when the official HTTPS archive is absent", () => {
  const input = "https://ports.ubuntu.com/ubuntu-ports/\nhttps://archive.ubuntu.com.example/ubuntu/\tpriority:1\n";
  assert.equal(preferUbuntuArchive(input), input);
});
