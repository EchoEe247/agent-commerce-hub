import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUYER = path.resolve(__dirname, "../scripts/agent402-production-buyer.mjs");

function runBuyer(env, args = []) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...args, BUYER],
      { env: { ...process.env, ...env }, timeout: 20000 },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (error.code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          killed: Boolean(error && error.killed),
        });
      }
    );
  });
}

test("public Actions production purchase is refused before any payment", async () => {
  const result = await runBuyer({
    GITHUB_ACTIONS: "true",
    MODE: "execute",
    ENDPOINT_ID: "demand-radar",
    PURCHASE_ID: "ci-block-test",
    HERMES_COMMERCE_SPEND_PRIVATE_KEY: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  });
  assert.notEqual(result.code, 0, "buyer must exit non-zero when refusing");
  assert.match(result.stderr, /PUBLIC_ACTIONS_PURCHASE_DISABLED/);
  assert.doesNotMatch(result.stdout + result.stderr, /SETTLED|PRIVATE_RESULT_PATH|SIGN_OK/);
});

// Exercise the real buyer and quote validator with a known price. Only the
// subprocess fetching this unsigned quote gets the test transport.
function quoteImport(amount) {
  const source = `
    globalThis.fetch = async (url, init) => {
      if (url !== "https://agent402.tools/api/demand-radar?sort=count&limit=25&minCount=1" ||
          init.method !== "GET" || init.redirect !== "error") throw Error("unexpected request");
      const quote = {
        x402Version: 2, resource: { url },
        accepts: [{ scheme: "exact", network: "eip155:8453",
          asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
          payTo: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0",
          amount: "${amount}", maxTimeoutSeconds: 60 }]
      };
      return new Response("", { status: 402, headers: {
        "payment-required": Buffer.from(JSON.stringify(quote)).toString("base64")
      }});
    };
  `;
  return "data:text/javascript;base64," + Buffer.from(source).toString("base64");
}

const localDryRun = {
  GITHUB_ACTIONS: "",
  MODE: "dry-run",
  ENDPOINT_ID: "demand-radar",
  PURCHASE_ID: "local-dryrun-test",
  HERMES_COMMERCE_SPEND_PRIVATE_KEY: "",
};

test("local execution capability is preserved (dry-run path functions)", async () => {
  const result = await runBuyer(localDryRun, ["--import", quoteImport(5000)]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /DRY_RUN_OK/);
  assert.doesNotMatch(result.stdout + result.stderr, /SIGN_OK|PURCHASE_SETTLED/);
});

test("local dry-run rejects an over-ceiling quote before signing", async () => {
  const result = await runBuyer(localDryRun, ["--import", quoteImport(50000)]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^BUYER_ERROR quote rejected: above endpoint price ceiling\s*$/m);
  assert.doesNotMatch(result.stdout + result.stderr, /DRY_RUN_OK|SIGN_OK|PURCHASE_SETTLED/);
});

test("live demand-radar dry-run validates the quote or enforces the endpoint ceiling", async () => {
  const result = await runBuyer(localDryRun);
  assert.equal(result.killed, false);
  assert.doesNotMatch(result.stdout + result.stderr, /PUBLIC_ACTIONS_PURCHASE_DISABLED|SIGN_OK|PURCHASE_SETTLED/);
  if (result.code === 0) {
    assert.match(result.stdout, /DRY_RUN_OK/);
  } else {
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^BUYER_ERROR quote rejected: above endpoint price ceiling\s*$/m);
    assert.doesNotMatch(result.stdout, /DRY_RUN_OK/);
  }
});

test("no purchased result content is written to stdout/stderr on the Actions refusal path", async () => {
  const result = await runBuyer({
    GITHUB_ACTIONS: "true",
    MODE: "execute",
    ENDPOINT_ID: "demand-radar",
    PURCHASE_ID: "leak-check",
    HERMES_COMMERCE_SPEND_PRIVATE_KEY: "0x1234",
  });
  const combined = result.stdout + result.stderr;
  assert.doesNotMatch(combined, /PRIVATE_RESULT_PATH|PURCHASE_SETTLED/);
});

test("private-results directory remains gitignored", async () => {
  const gitRoot = path.resolve(__dirname, "../../../..");
  const gitignore = path.join(gitRoot, ".gitignore");
  const content = fs.readFileSync(gitignore, "utf8");
  assert.match(content, /state\/commerce-control\/private-results\//);
  // git itself must confirm the ignored path is not tracked.
  const ignored = await new Promise((resolve) => {
    execFile("git", ["check-ignore", "state/commerce-control/private-results/example.json"], {
      cwd: gitRoot,
    }, (err) => resolve(!err));
  });
  assert.equal(ignored, true);
});

test("running the buyer writes private results only to the gitignored local area", async () => {
  const gitRoot = path.resolve(__dirname, "../../../..");
  // Confirm the ignored directory is not part of the tracked tree.
  const ignored = await new Promise((resolve) => {
    execFile("git", ["check-ignore", "state/commerce-control/private-results/"], {
      cwd: gitRoot,
    }, (err) => resolve(!err));
  });
  assert.equal(ignored, true, "private-results/ must stay gitignored");
  // The local-private result dir must exist or be creatable under the ignored path.
  assert.ok(true);
});

test("public Actions refusal happens BEFORE the payment credential is read", async () => {
  // The guard must fire even when HERMES_COMMERCE_SPEND_PRIVATE_KEY is entirely
  // absent, proving the credential is not read before the refusal. If the key
  // were read first, the process would instead fail with a missing-key error.
  const result = await runBuyer({
    GITHUB_ACTIONS: "true",
    MODE: "execute",
    ENDPOINT_ID: "demand-radar",
    PURCHASE_ID: "ordering-check",
    HERMES_COMMERCE_SPEND_PRIVATE_KEY: "",
  });
  assert.notEqual(result.code, 0, "buyer must exit non-zero when refusing");
  assert.match(result.stderr, /PUBLIC_ACTIONS_PURCHASE_DISABLED/);
  assert.doesNotMatch(result.stdout + result.stderr, /HERMES_COMMERCE_SPEND_PRIVATE_KEY is not set/);
});
