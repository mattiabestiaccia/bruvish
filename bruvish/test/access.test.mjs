import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accessProblem } from "../lib/access.mjs";
import { withoutPullRequestReviews } from "../lib/server.mjs";

function remoteEnv(dir, owner) {
  const config = path.join(dir, "remote.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      origin: "https://pc.example.ts.net",
      localPort: 4388,
      stateDirectory: path.join(dir, "state"),
      ...(owner ? { owner } : {}),
    }),
  );
  return { LAVISH_MB_REMOTE_CONFIG: config, LAVISH_AXI_PORT: "4388", LAVISH_AXI_STATE_DIR: path.join(dir, "state") };
}
const proxied = (login, extra = {}) => ({
  method: "GET",
  path: "/session/1234567890abcdef",
  socket: { remoteAddress: "127.0.0.1" },
  headers: { host: "pc.example.ts.net", "x-forwarded-for": "100.64.0.2", ...(login ? { "tailscale-user-login": login } : {}) },
  ...extra,
});

test("requests from this machine are not touched", () => {
  assert.equal(accessProblem({ method: "POST", path: "/api/sessions", socket: {}, headers: { host: "127.0.0.1:4388" } }, {}), null);
});

test("from another device only the owner passes, and only to read, answer and write", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lavish-access-"));
  try {
    const env = remoteEnv(dir, "Owner@Example.com");
    assert.equal(accessProblem(proxied("owner@example.com"), env, "linux"), null);
    assert.equal(accessProblem(proxied("owner@example.com", { method: "POST", path: "/api/1234567890abcdef/prompts" }), env, "linux"), null);
    assert.match(accessProblem(proxied("someone@example.com"), env, "linux"), /not allowed/);
    // A tagged device (a gateway) gets no user login from the proxy.
    assert.match(accessProblem(proxied(null), env, "linux"), /not allowed/);
    for (const [method, route] of [
      ["POST", "/api/sessions"],
      ["POST", "/shutdown"],
      ["GET", "/api/poll"],
      ["POST", "/api/1234567890abcdef/agent-reply"],
      ["POST", "/api/1234567890abcdef/share"],
      ["POST", "/mb/open"],
    ])
      assert.match(accessProblem(proxied("owner@example.com", { method, path: route }), env, "linux"), /only on the machine/);
    assert.match(
      accessProblem(proxied("owner@example.com", { socket: { remoteAddress: "100.64.0.2" } }), env, "linux"),
      /local Tailscale proxy/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("without an owner nobody passes from another device, except on the Mac service", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lavish-access-"));
  try {
    const env = remoteEnv(dir);
    assert.match(accessProblem(proxied("owner@example.com"), env, "linux"), /No owner/);
    assert.equal(accessProblem(proxied("owner@example.com"), env, "darwin"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pull request review pages stay out of the index", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lavish-index-"));
  try {
    const write = (name, html) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, html);
      return { file, available: true, name };
    };
    const rows = [
      write("pr.html", '<!doctype html>\n<html lang="it" data-mb-theme="dark" data-mb-family="revisione"><body></body></html>'),
      write("vibe.html", '<!doctype html>\n<html lang="it" data-mb-theme="dark" data-mb-family="vibe"><body></body></html>'),
      { file: path.join(dir, "missing.html"), available: false, name: "missing" },
    ];
    assert.deepEqual(
      (await withoutPullRequestReviews(rows)).map((row) => row.name),
      ["vibe.html", "missing"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
