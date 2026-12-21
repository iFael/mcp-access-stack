import {createHash} from "node:crypto";

// SHA-256 of the two approved service template files. This module contains
// only template verification, never legacy root staging/installation code.
const READ_SERVICE_DIGEST = "9f95358d24f8d6e9141acc5601e14e79a6f644f1c7097bded7f2c522b5ed4fa9";
const CHANNEL_SERVICE_DIGEST = "71a3b6466cfa9adb3545ec41b3814d2d0aef5c1db4ff1fd46c34ed069a743f62";
const pins = new Map([
  ["mcp-v3-oracle-read-api.service", READ_SERVICE_DIGEST],
  ["mcp-v3-update-control-oracle-channel.service", CHANNEL_SERVICE_DIGEST],
]);

export function assertOracleRuntimeUnitPins(manifest) {
  for (const [unit, approved] of pins) {
    const entries = manifest.files.filter(entry=>entry.path==="deploy/linux/"+unit);
    if(entries.length!==1 || entries[0].sha256!==approved) refuse();
  }
}

export function assertOracleRuntimeUnitBytes(unit, bytes) {
  if(!pins.has(unit) || createHash("sha256").update(bytes).digest("hex")!==pins.get(unit)) refuse();
}

function refuse() { throw Error("Oracle runtime unit is outside the approved template policy."); }
