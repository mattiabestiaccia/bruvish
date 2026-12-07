import { fileURLToPath } from "node:url";
import { packageUrl } from "./assets.mjs";
import { openingSurface } from "./surface.mjs";
import { execute, OPENING_TIMEOUT_MS } from "./exec.mjs";
import { openWebapp } from "./webapp.mjs";

// The app opener waits up to 120 s for the app's acknowledgement (LAVISH_APP_ACK_TIMEOUT_MS);
// the server gives it a little more before giving up on the opening (OPENING_TIMEOUT_MS, exec.mjs).
export { execute, OPENING_TIMEOUT_MS };
const REASON_LIMIT = 1000;

// Which program shows a review: the dedicated app or a normal browser tab (the web app surface is
// opened by openWebapp, not by a command line). Only the server calls
// this, with its own environment: the surface comes from its opening configuration, never from
// the caller of a request.
export function openingTarget(url, file, env = process.env, platform = process.platform) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Expected an HTTP review URL");
  if (openingSurface(env) === "app") {
    return {
      command: process.execPath,
      args: [fileURLToPath(packageUrl("app/open.mjs")), url, file],
    };
  }
  if (platform === "darwin") return { command: "/usr/bin/open", args: ["-a", "Google Chrome", url] };
  // Elsewhere a normal tab of the default browser.
  return { command: "xdg-open", args: [url] };
}

function shortReason(text) {
  const trimmed = text.trim();
  return trimmed.length > REASON_LIMIT ? `…${trimmed.slice(-REASON_LIMIT)}` : trimmed;
}

// Opens a registered review in the configured surface. The result is what the CLI reports as
// `opening`: { status: "opened" } or { status: "failed", reason }.
/**
 * @param {string} url
 * @param {string} file
 * @param {{ env?: NodeJS.ProcessEnv, run?: typeof execute,
 *   webapp?: ReturnType<typeof import("./webapp.mjs").createWebappChannel>, platform?: NodeJS.Platform }} [options]
 */
export async function openSurface(
  url,
  file,
  { env = process.env, run = execute, webapp, platform = process.platform } = {},
) {
  try {
    if (openingSurface(env) === "webapp") return await openWebapp(url, { channel: webapp, env, run });
    const target = openingTarget(url, file, env, platform);
    const result = await run(target.command, target.args, { env });
    if (result.code === 0) return { status: "opened" };
    const detail = shortReason(result.stderr || "");
    const reason = result.timedOut
      ? "The opening surface did not finish in time; it was stopped."
      : detail || `The opening surface exited with ${result.signal || `code ${result.code}`}.`;
    return { status: "failed", reason };
  } catch (error) {
    return { status: "failed", reason: `Bruvish could not start the opening surface: ${error.message}` };
  }
}
