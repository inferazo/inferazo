#!/usr/bin/env node
/**
 * Fails (exit 1) if any production dependency has a licence outside licenses/policy.json that is not
 * listed in licenses/exceptions.json. Sources:
 *   npm:    `pnpm licenses list --json --prod`
 *   python: `pip-licenses --format=json --from=mixed` run in services/parser, services/embedder and services/stt
 * Usage: node scripts/check-licenses.mjs [--npm-only|--python-only]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(path.join(root, "licenses/policy.json"), "utf8"));
const exceptions = JSON.parse(readFileSync(path.join(root, "licenses/exceptions.json"), "utf8"));
const allowed = new Set(policy.allowed);

const ALIASES = [
  [/^mit( license)?$/i, "MIT"],
  [/^apache( software license| 2\.0|-2\.0| license 2\.0| license, version 2\.0)?$/i, "Apache-2.0"],
  [/^bsd license$/i, "BSD-3-Clause"],
  [/^isc license( \(iscl\))?$/i, "ISC"],
  [/^mozilla public license 2\.0 \(mpl 2\.0\)$/i, "MPL-2.0"],
  [/^python software foundation license$/i, "PSF-2.0"],
];

function normalise(token) {
  const t = token.trim().replace(/^\(|\)$/g, "");
  if (/permission is hereby granted, free of charge/i.test(t)) return "MIT";
  for (const [re, id] of ALIASES) if (re.test(t)) return id;
  return t;
}

/** true if the licence string is acceptable under the policy. Handles "A OR B", "A AND B" and "A; B" (same licence twice). */
function acceptable(license) {
  if (!license || /^unknown$/i.test(license.trim())) return false;
  if (/permission is hereby granted, free of charge/i.test(license)) return true;
  const alternatives = license.split(/\s+OR\s+/);
  return alternatives.some((alt) =>
    alt.split(/\s+AND\s+/).every((part) => part.split(/;\s*/).some((p) => allowed.has(normalise(p)))),
  );
}

function exceptionFor(kind, name) {
  const table = exceptions[kind] ?? {};
  for (const [k, v] of Object.entries(table)) {
    if (k.endsWith("*") ? name.startsWith(k.slice(0, -1)) : k === name) return v;
  }
  return null;
}

const failures = [];
const excused = [];

function check(kind, name, version, license) {
  if (acceptable(license)) return;
  const ex = exceptionFor(kind, name);
  if (ex) excused.push(`${kind} ${name}@${version}: ${license} (exception: ${ex.reason.slice(0, 80)}…)`);
  else failures.push(`${kind} ${name}@${version}: ${String(license).slice(0, 80)}`);
}

const only = process.argv[2];
if (only !== "--python-only") {
  const out = execFileSync("pnpm", ["licenses", "list", "--json", "--prod"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  const byLicense = JSON.parse(out);
  let n = 0;
  for (const [license, pkgs] of Object.entries(byLicense)) {
    for (const p of pkgs) {
      n++;
      check("npm", p.name, (p.versions ?? [p.version]).join(","), license);
    }
  }
  console.log(`npm: ${n} production packages checked`);
}
if (only !== "--npm-only") {
  for (const svc of ["services/parser", "services/embedder", "services/stt"]) {
    const out = execFileSync("uv", ["run", "--no-sync", "pip-licenses", "--format=json", "--from=mixed"], {
      cwd: path.join(root, svc),
      encoding: "utf8",
    });
    const pkgs = JSON.parse(out);
    for (const p of pkgs) check("python", p.Name, p.Version, p.License);
    console.log(`python (${svc}): ${pkgs.length} packages checked`);
  }
}

for (const e of excused) console.log(`  allowed by exception  ${e}`);
if (failures.length) {
  console.error(
    `\nLicence check FAILED: ${failures.length} package(s) outside policy and not in licenses/exceptions.json:`,
  );
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("\nLicence check passed.");
