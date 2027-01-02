#!/usr/bin/env node

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function aggregateFailures(needs, required) {
  if (!needs || typeof needs !== "object") {
    return required.map((name) => `${name}: missing`);
  }
  return required.flatMap((name) => {
    const result = needs[name]?.result;
    return result === "success" ? [] : [`${name}: ${result ?? "missing"}`];
  });
}

function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf("--required");
  if (index === -1 || index === args.length - 1) {
    console.error("Use --required <job> [job...]");
    process.exitCode = 1;
    return;
  }
  const required = args.slice(index + 1);
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS ?? "");
  } catch {
    console.error("Invalid or missing NEEDS JSON");
    process.exitCode = 1;
    return;
  }
  const failures = aggregateFailures(needs, required);
  if (failures.length) {
    console.error(`Aggregate failed: ${failures.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Aggregate passed: ${required.join(", ")} all succeeded`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
