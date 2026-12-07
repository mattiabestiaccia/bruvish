import test from "node:test";
import assert from "node:assert/strict";
import {
  createWebappChannel,
  openWebapp,
  setWebappTransparency,
  webappLaunchUrl,
  webappWindowClass,
  localPageProblem,
} from "../lib/webapp.mjs";

const REVIEW = "http://127.0.0.1:4388/session/1234567890abcdef";
const CLASS = "chrome-127.0.0.1__-Default";

// A fake hyprctl and launcher: records every call, answers from `answers`.
function fakeRun(answers = {}) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    const key = [command, ...args].join(" ");
    for (const [prefix, answer] of Object.entries(answers)) if (key.startsWith(prefix)) return { code: 0, stdout: "", stderr: "", ...answer };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

test("the window class matches omarchy-webapp-window-class for the catalog URL", () => {
  assert.equal(webappWindowClass("http://127.0.0.1:4388"), CLASS);
});

test("the launch URL is the catalog, with the review and the gate choice", () => {
  assert.equal(webappLaunchUrl(REVIEW), "http://127.0.0.1:4388/?surface=webapp&open=1234567890abcdef");
  assert.equal(
    webappLaunchUrl(REVIEW + "?no-gate=1"),
    "http://127.0.0.1:4388/?surface=webapp&open=1234567890abcdef&no-gate=1",
  );
  assert.throws(() => webappLaunchUrl("http://127.0.0.1:4388/"), /review URL/);
});

test("without a listening window the server launches the web app on the catalog", async () => {
  const { run, calls } = fakeRun();
  const result = await openWebapp(REVIEW, { channel: createWebappChannel(), env: {}, run });
  assert.deepEqual(result, { status: "opened" });
  assert.deepEqual(calls, [["omarchy-launch-webapp", "http://127.0.0.1:4388/?surface=webapp&open=1234567890abcdef"]]);
});

test("a failed launch is reported with the launcher's words", async () => {
  const { run } = fakeRun({ "omarchy-launch-webapp": { code: 1, stderr: "web apps need a Chromium-based browser" } });
  const result = await openWebapp(REVIEW, { channel: createWebappChannel(), env: {}, run });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Chromium-based/);
});

test("a listening window is told to show the review and is brought to the front", async () => {
  const channel = createWebappChannel();
  const written = [];
  channel.add({ write: (text) => written.push(text) });
  const clients = JSON.stringify([
    { class: "firefox", address: "0x1" },
    { class: CLASS, address: "0xabc" },
  ]);
  const { run, calls } = fakeRun({ "hyprctl -j clients": { stdout: clients } });
  const result = await openWebapp(REVIEW, { channel, env: {}, run });
  assert.deepEqual(result, { status: "opened" });
  assert.deepEqual(written, ['event: navigate\ndata: {"path":"/session/1234567890abcdef"}\n\n']);
  assert.ok(!calls.some(([command]) => command === "omarchy-launch-webapp"));
  assert.deepEqual(calls.at(-1), ["hyprctl", "dispatch", 'hl.dsp.focus({ window = "address:0xabc" })']);
});

test("transparency touches only the focused web app window", async () => {
  const web = fakeRun({ "hyprctl -j activewindow": { stdout: JSON.stringify({ class: CLASS, address: "0xabc" }) } });
  assert.equal(await setWebappTransparency("http://127.0.0.1:4388", false, { run: web.run }), true);
  assert.deepEqual(web.calls.at(-1), [
    "hyprctl",
    "dispatch",
    'hl.dsp.window.set_prop({ window = "address:0xabc", prop = "opaque", value = "true" })',
  ]);
  const other = fakeRun({ "hyprctl -j activewindow": { stdout: JSON.stringify({ class: "kitty", address: "0x9" }) } });
  assert.equal(await setWebappTransparency("http://127.0.0.1:4388", true, { run: other.run }), false);
  assert.equal(other.calls.length, 1);
});

test("only loopback pages without proxy headers take part in the web app", () => {
  const request = (headers, remoteAddress = "127.0.0.1") => ({ headers, socket: { remoteAddress } });
  assert.equal(localPageProblem(request({ host: "127.0.0.1:4388" })), null);
  assert.match(localPageProblem(request({ host: "127.0.0.1:4388" }, "100.64.0.9")), /Only this machine/);
  assert.match(localPageProblem(request({ host: "brumarchy.example.ts.net" })), /loopback host/);
  assert.match(
    localPageProblem(request({ host: "127.0.0.1:4388", "tailscale-user-login": "owner@example.com" })),
    /Proxied/,
  );
});
