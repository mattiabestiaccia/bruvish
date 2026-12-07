import { execute } from "./exec.mjs";

// The Omarchy web app surface (Linux). A review opens in one Chromium `--app` window on this
// machine: if that window is already open and listening, the server tells it to show the new
// review and brings it to the front; otherwise it launches the window on the catalog, which then
// moves to the review. Only pages served on loopback to this machine take part: a phone reaches
// the server through the Tailscale proxy and is never navigated or asked about the window.
export const WEBAPP_EVENTS_ROUTE = "/mb/webapp/events";
export const WEBAPP_APPEARANCE_ROUTE = "/mb/webapp/appearance";
export const WEBAPP_LAUNCHER = "omarchy-launch-webapp";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PROXY_HEADER = /^(?:x-forwarded-|forwarded$|x-real-ip$|tailscale-)/;
const REVIEW_PATH = /^\/session\/([a-f0-9]{16})$/;
const KEEPALIVE_MS = 25_000;

// The window class Chromium gives an `--app` window, as omarchy-webapp-window-class prints it:
// host and path of the launch URL, query and fragment dropped. The window is always launched on the
// catalog (`/`), so its class does not depend on the review it shows first.
export function webappWindowClass(origin) {
  const url = new URL(origin);
  return `chrome-${url.hostname.toLowerCase()}_${url.pathname || "/"}-Default`.replaceAll("/", "_");
}

// The catalog URL that launches the window; the catalog moves to `open` once it has loaded.
export function webappLaunchUrl(reviewUrl) {
  const url = new URL(reviewUrl);
  const match = REVIEW_PATH.exec(url.pathname);
  if (!match) throw new Error("Expected a review URL");
  const launch = new URL("/", url.origin);
  launch.searchParams.set("surface", "webapp");
  launch.searchParams.set("open", match[1]);
  if (url.searchParams.get("no-gate") === "1") launch.searchParams.set("no-gate", "1");
  return launch.toString();
}

function loopbackHost(value) {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${value}`).hostname);
  } catch {
    return false;
  }
}

// A page of the web app window: served on loopback to a loopback client, with no proxy header.
export function localPageProblem(req) {
  if (!LOOPBACK_ADDRESSES.has(req.socket?.remoteAddress || "")) return "Only this machine takes part in the web app.";
  if (!loopbackHost(req.headers.host || "")) return "The web app answers only on the loopback host.";
  if (Object.keys(req.headers).some((name) => PROXY_HEADER.test(name))) return "Proxied requests do not take part.";
  return null;
}

// Writes from a page must also come from this server's own pages.
function sameOriginProblem(req) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin !== `http://${req.headers.host}`)
    return "The web app accepts changes only from its own pages.";
  return null;
}

/** Windows of the web app that are listening, the most recent last. */
export function createWebappChannel() {
  /** @type {Set<{ write: (text: string) => unknown }>} */
  const listeners = new Set();
  return {
    listeners,
    add(res) {
      listeners.add(res);
      return () => listeners.delete(res);
    },
    // Tells the most recently connected window to show `path`; false when no window listens.
    navigate(path) {
      const target = [...listeners].pop();
      if (!target) return false;
      target.write(`event: navigate\ndata: ${JSON.stringify({ path })}\n\n`);
      return true;
    },
  };
}

async function hyprJson(run, args) {
  const result = await run("hyprctl", ["-j", ...args], { timeoutMs: 5_000 });
  if (result.code !== 0) throw new Error((result.stderr || "").trim() || "hyprctl failed");
  return JSON.parse(result.stdout);
}

async function dispatch(run, lua, legacy) {
  const result = await run("hyprctl", ["dispatch", lua], { timeoutMs: 5_000 });
  if (result.code === 0 && !/error|invalid/i.test(result.stdout || "")) return;
  const fallback = await run("hyprctl", ["dispatch", ...legacy], { timeoutMs: 5_000 });
  if (fallback.code !== 0) throw new Error((fallback.stderr || "").trim() || "hyprctl dispatch failed");
}

async function focusWindow(run, windowClass) {
  const clients = await hyprJson(run, ["clients"]);
  const window = Array.isArray(clients) ? clients.find((client) => client.class === windowClass) : null;
  if (!window) return false;
  const address = String(window.address);
  if (!/^0x[0-9a-f]+$/i.test(address)) return false;
  await dispatch(run, `hl.dsp.focus({ window = "address:${address}" })`, ["focuswindow", `address:${address}`]);
  return true;
}

// Opens a review in the web app. The result has the CLI's `opening` shape.
/**
 * @param {string} reviewUrl
 * @param {{ channel?: ReturnType<typeof createWebappChannel>, env?: NodeJS.ProcessEnv, run?: typeof execute }} [options]
 */
export async function openWebapp(reviewUrl, { channel, env = process.env, run = execute } = {}) {
  const url = new URL(reviewUrl);
  const windowClass = webappWindowClass(url.origin);
  const path = url.pathname + url.search;
  if (channel?.navigate(path)) {
    try {
      await focusWindow(run, windowClass);
    } catch {
      // The window already shows the review; failing to raise it is not a failed opening.
    }
    return { status: "opened" };
  }
  const launcher = env.LAVISH_MB_WEBAPP_LAUNCHER || WEBAPP_LAUNCHER;
  const result = await run(launcher, [webappLaunchUrl(reviewUrl)], { env, timeoutMs: 30_000 });
  if (result.code === 0) return { status: "opened" };
  const detail = (result.stderr || "").trim().slice(-1000);
  return {
    status: "failed",
    reason: result.timedOut
      ? "The web app launcher did not finish in time; it was stopped."
      : detail || `The web app launcher exited with ${result.signal || `code ${result.code}`}.`,
  };
}

// Window transparency of the web app (Hyprland). The window rule makes the web app see-through by
// default; the switch in the bar sets it opaque or back. Only the focused window is touched, and
// only when it is the web app: the click that asks for it happened in that window.
export async function setWebappTransparency(origin, transparent, { run = execute } = {}) {
  const active = await hyprJson(run, ["activewindow"]);
  if (!active || active.class !== webappWindowClass(origin)) return false;
  const address = String(active.address);
  if (!/^0x[0-9a-f]+$/i.test(address)) return false;
  const value = transparent ? "false" : "true";
  await dispatch(
    run,
    `hl.dsp.window.set_prop({ window = "address:${address}", prop = "opaque", value = "${value}" })`,
    ["setprop", `address:${address}`, "opaque", transparent ? "0" : "1"],
  );
  return true;
}

/**
 * @param {any} app
 * @param {{ channel: ReturnType<typeof createWebappChannel>, run?: typeof execute }} options
 */
export function registerWebappRoutes(app, { channel, run = execute }) {
  app.get(WEBAPP_EVENTS_ROUTE, (req, res) => {
    const problem = localPageProblem(req);
    if (problem) return res.status(403).json({ status: "error", code: "FORBIDDEN_CALLER", error: problem });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(": listening\n\n");
    const remove = channel.add(res);
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
    req.on("close", () => {
      clearInterval(keepalive);
      remove();
    });
  });

  app.post(WEBAPP_APPEARANCE_ROUTE, async (req, res, next) => {
    try {
      const problem = localPageProblem(req) || sameOriginProblem(req);
      if (problem) return res.status(403).json({ status: "error", code: "FORBIDDEN_CALLER", error: problem });
      const body = req.body;
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || typeof body.transparent !== "boolean")
        return res
          .status(400)
          .json({ status: "error", code: "INVALID_REQUEST", error: 'Expected only "transparent" (boolean).' });
      const applied = await setWebappTransparency(`http://${req.headers.host}`, body.transparent, { run });
      res.json({ transparent: body.transparent, applied });
    } catch (error) {
      next(error);
    }
  });
}
