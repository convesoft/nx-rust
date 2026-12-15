"use strict";

// Node fallback for log-cargo.sh: logs the call, prepends realCargo's dir to PATH
// (so cargo finds its matching rustc ahead of nx:run-commands's Node dir), and handles
// NX_RUST_TEST_CARGO_VERSION (fake old Cargo without build_directory) and
// NX_RUST_TEST_HOLD_CARGO (`<subcommand>|<folder>[|before|after][|<NAME>=<value>]`).

const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const { delimiter, dirname, join } = require("node:path");

// The variables of this call's environment that the log records, each null
// where it is unset. cargo-wrapper.ts and log-cargo.sh name the same ones.
const recordedVariables = ["RUSTUP_AUTO_INSTALL"];

const [realCargo, logFile, ...args] = process.argv.slice(2);
const recorded = Object.fromEntries(
  recordedVariables.map((name) => [name, process.env[name] ?? null]),
);
appendFileSync(logFile, `${JSON.stringify({ cwd: process.cwd(), args, env: recorded })}\n`);

const env = {
  ...process.env,
  PATH: [dirname(realCargo), process.env.PATH].filter(Boolean).join(delimiter),
};
const fakeVersion = process.env.NX_RUST_TEST_CARGO_VERSION;
if (fakeVersion && args.length === 1 && ["--version", "-V", "version"].includes(args[0])) {
  // Exits once the output is written: writes to a pipe can be asynchronous.
  process.stdout.write(`cargo ${fakeVersion} (0000000 2025-01-01)\n`, () => process.exit(0));
} else {
  holdIfAsked(() => runCargo(Boolean(fakeVersion) && args[0] === "metadata"));
}

// The hold that NX_RUST_TEST_HOLD_CARGO asks of this call, if any.
function askedHold() {
  const [subcommand, folder, when, filter] = (process.env.NX_RUST_TEST_HOLD_CARGO ?? "").split("|");
  if (!subcommand || !folder || args[0] !== subcommand) {
    return undefined;
  }
  if (filter) {
    const at = filter.indexOf("=");
    if (process.env[filter.slice(0, at)] !== filter.slice(at + 1)) {
      return undefined;
    }
  }
  return { folder, after: when === "after" };
}

// Waits as NX_RUST_TEST_HOLD_CARGO asks before cargo runs, then calls `next`.
function holdIfAsked(next) {
  const hold = askedHold();
  if (hold === undefined || hold.after) {
    next();
    return;
  }
  waitForRelease(hold.folder, next);
}

// Writes `<folder>/held` and calls `next` once `<folder>/release` exists.
function waitForRelease(folder, next) {
  writeFileSync(join(folder, "held"), "");
  const wait = setInterval(() => {
    if (existsSync(join(folder, "release"))) {
      clearInterval(wait);
      next();
    }
  }, 50);
}

function runCargo(rewriteReport) {
  const child = spawn(realCargo, args, {
    stdio: ["inherit", rewriteReport ? "pipe" : "inherit", "inherit"],
    env,
  });
  const stdout = [];
  if (rewriteReport) {
    child.stdout.on("data", (chunk) => stdout.push(chunk));
  }
  const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of forwardedSignals) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(`cargo wrapper: cannot run ${realCargo}: ${error.message}`);
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    const exit = () => {
      if (signal) {
        for (const forwarded of forwardedSignals) {
          process.removeAllListeners(forwarded);
        }
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 1);
    };
    const hold = askedHold();
    const finish = () =>
      hold !== undefined && hold.after ? waitForRelease(hold.folder, exit) : exit();
    if (rewriteReport) {
      process.stdout.write(withoutBuildDirectory(Buffer.concat(stdout).toString("utf8")), finish);
    } else {
      finish();
    }
  });
}

// The report without `build_directory`, or the output as it is where it is no
// report.
function withoutBuildDirectory(output) {
  try {
    const report = JSON.parse(output);
    delete report.build_directory;
    return `${JSON.stringify(report)}\n`;
  } catch {
    return output;
  }
}
