/**
 * Checks for a wat_formatter update. When there is one, it bumps the
 * dependency and runs the checks, but doesn't commit anything. It's run
 * locally by the daily maintenance automation, which does any fixing, the
 * review, the PR and the release itself.
 */
import { $, CargoToml, getLatestCrateVersion, semver } from "automation";

const crateName = "wat_formatter";
// published from the same workspace as wat_formatter with the same version
const companionCrateNames = ["wat_parser", "wat_syntax"];
const rootDirPath = $.path(import.meta.dirname!).parentOrThrow();
const cargoToml = new CargoToml(rootDirPath.join("Cargo.toml"));
const currentVersion = getWatFormatterCargoTomlVersion(cargoToml.text());

$.logStep("Getting latest version...");
const latestCrate = await getLatestCrateVersion(crateName);
const latestVersion = latestCrate.version;
$.logLight(`Latest ${crateName} version on crates.io:`, latestVersion);
if (semver.compare(semver.parse(currentVersion), semver.parse(latestVersion)) >= 0) {
  $.log("No new update found. Exiting.");
  Deno.exit(0);
}

$.log(`Found new version: ${currentVersion} -> ${latestVersion}`);
$.logStep("Updating rust-toolchain.toml...");
await updateRustToolchain(latestVersion, latestCrate.rustVersion);
$.logStep("Updating Cargo.toml...");
const isPatchBump = semver.parse(currentVersion).major === semver.parse(latestVersion).major
  && semver.parse(currentVersion).minor === semver.parse(latestVersion).minor;
for (const name of [crateName, ...companionCrateNames]) {
  cargoToml.replaceAll(`${name} = { version = "${currentVersion}"`, `${name} = { version = "${latestVersion}"`);
}

// fixing a failure, reviewing a minor bump for new options, and the commit,
// PR and release are done by the maintenance automation that runs this script.
$.logStep("Running checks (test + clippy + wasm build)...");
const checks = await runChecks();
const summary = `Updated wat_formatter ${currentVersion} -> ${latestVersion} (${isPatchBump ? "patch" : "minor"}).`;
if (!checks.passed) {
  $.log(checks.output);
  $.logError(`${summary} Checks failed.`);
  Deno.exit(1);
}
$.log(`${summary} Checks passed.`);

// `inheritPiped` + `captureCombined` streams the output live while also
// capturing it, so a failure can be printed again with the summary.
async function runChecks(): Promise<{ passed: boolean; output: string }> {
  const results = [];
  for (const command of checkCommands()) {
    results.push(await capture(command()));
  }
  const failures = results.filter((r) => r.code !== 0);
  return {
    passed: failures.length === 0,
    output: failures.map((r) => r.combined).join("\n\n"),
  };
}

function capture(command: ReturnType<typeof $>) {
  return command
    .stdout("inheritPiped")
    .stderr("inheritPiped")
    .captureCombined()
    .noThrow();
}

// a function (not a top-level const) so it is hoisted -- `runChecks` is called
// from top-level code above before a const declared here would be initialized.
function checkCommands() {
  return [
    () => $`cargo test`,
    () => $`cargo clippy --all-targets --all-features -- -D warnings`,
    () => $`cargo build --target wasm32-unknown-unknown --features wasm --release`,
  ];
}

function getWatFormatterCargoTomlVersion(text: string) {
  const match = text.match(/^wat_formatter = \{ version = "([^"]+)"/m);
  const version = match?.[1];
  if (version == null) {
    throw new Error(`Could not find ${crateName} version in Cargo.toml.`);
  }
  $.logLight(`Found ${crateName} version in Cargo.toml:`, version);
  return version;
}

async function updateRustToolchain(watFormatterVersion: string, requiredRustVersion: string | undefined) {
  if (requiredRustVersion == null) {
    $.log(`${crateName} ${watFormatterVersion} does not declare a rust_version; leaving rust-toolchain.toml alone.`);
    return;
  }

  const toolchainPath = rootDirPath.join("rust-toolchain.toml");
  const localContent = toolchainPath.readTextSync();
  const localMatch = localContent.match(/channel\s*=\s*"([^"]+)"/);
  if (localMatch == null) {
    throw new Error("Could not find channel in local rust-toolchain.toml.");
  }
  // crates.io rust_version may be "1.89" (no patch), so pad it to
  // MAJOR.MINOR.PATCH for @std/semver to parse it
  const normalize = (v: string) => /^\d+\.\d+$/.test(v) ? `${v}.0` : v;
  const local = semver.parse(normalize(localMatch[1]));
  const required = semver.parse(normalize(requiredRustVersion));
  if (semver.greaterThan(required, local)) {
    $.log(`Updating Rust toolchain: ${localMatch[1]} -> ${requiredRustVersion}`);
    toolchainPath.writeTextSync(localContent.replace(localMatch[0], `channel = "${requiredRustVersion}"`));
  } else {
    $.log(
      `Rust toolchain at ${
        localMatch[1]
      } already satisfies ${crateName} ${watFormatterVersion} (needs >= ${requiredRustVersion}).`,
    );
  }
}
