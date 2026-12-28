/**
 * Decides which plugins a run publishes, and stops a release that can't be right before anything is built.
 *
 *   TARGET=all BETA=false REF=refs/heads/master node .github/scripts/plan-release.mjs
 *
 * Prints `plugins`, the folders to publish, for the workflow. Versions already on npm are left out.
 */

import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";

const target = process.env.TARGET ?? "all";
const isBeta = process.env.BETA === "true";
/** Not for apps: it makes the bridge fail on purpose. */
const NEVER = ["ErrorTest"];

const errors = [];
const packages = new Map(
  readdirSync(".")
    .filter((folder) => existsSync(`${folder}/package.json`))
    .map((folder) => [folder, JSON.parse(readFileSync(`${folder}/package.json`, "utf8"))]),
);

/** The versions of a package on npm, or `null` for a package that isn't there. */
async function publishedVersions(name) {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}`);
  return Object.keys((await response.json()).versions);
}

/** `[major, minor, patch]` of a version or a `^` range. */
const parts = (text) => text.replace(/^\^/, "").split("-")[0].split(".").map(Number);

/** Whether a stable version is in a `^` range of major version 1 or later. */
function satisfies(version, range) {
  const [major, minor, patch] = parts(version);
  const [wantedMajor, wantedMinor, wantedPatch] = parts(range);
  return (
    !version.includes("-") &&
    major === wantedMajor &&
    (minor > wantedMinor || (minor === wantedMinor && patch >= wantedPatch))
  );
}

const folders = target === "all" ? [...packages.keys()].filter((folder) => !NEVER.includes(folder)) : [target];
const plan = [];

for (const folder of folders) {
  const { name, version } = packages.get(folder) ?? {};
  if (!name) {
    errors.push(`There is no plugin in the folder ${folder}.`);
    continue;
  }
  const published = await publishedVersions(name);
  if (published === null) {
    errors.push(
      `${name} is new. npm needs its first version published by hand; see RELEASING.md in the Wefter repository.`,
    );
  } else if (published.includes(version)) {
    console.log(`Skipping ${name}@${version} (already published)`);
  } else if (version.includes("-") !== isBeta) {
    errors.push(
      `${name}@${version} ${isBeta ? "is not a pre-release version" : "is a pre-release version"}; check "beta".`,
    );
  } else {
    plan.push(folder);
  }
}

// The `wefter` range of plugin.json, such as ">=1.1 <2": users must be able to install a CLI that fits.
const cliVersions = plan.length > 0 ? ((await publishedVersions("@wefterjs/cli")) ?? []) : [];
for (const folder of plan) {
  const { wefter } = JSON.parse(readFileSync(`${folder}/plugin.json`, "utf8"));
  const lowest = /^>=(\d+\.\d+(?:\.\d+)?)/.exec(wefter ?? "")?.[1];
  if (!lowest) errors.push(`${folder}/plugin.json needs a "wefter" range such as ">=1.1 <2".`);
  else if (
    !cliVersions.some((version) => satisfies(version, lowest.split(".").length === 2 ? `${lowest}.0` : lowest))
  ) {
    errors.push(
      `${packages.get(folder).name} needs @wefterjs/cli ${wefter}, which is not on npm yet; publish the CLI first.`,
    );
  }
}

// What a plugin needs must be on npm already, or go out in the same run.
for (const folder of plan) {
  const pkg = packages.get(folder);
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!name.startsWith("@wefterjs/")) continue;
    const together = plan.some((other) => packages.get(other).name === name);
    const published = (await publishedVersions(name)) ?? [];
    if (!together && !published.some((version) => satisfies(version, range))) {
      errors.push(`${pkg.name} needs ${name}@${range}, which is not on npm yet; publish that first.`);
    }
  }
}

if (!isBeta && process.env.REF !== "refs/heads/master")
  errors.push("Releases that aren't a beta are published from master.");

if (errors.length > 0) {
  for (const error of errors) console.log(`::error::${error}`);
  process.exit(1);
}

console.log(plan.length > 0 ? `To publish: ${plan.join(", ")}` : "Nothing to publish.");
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `plugins=${plan.join(" ")}\n`);
