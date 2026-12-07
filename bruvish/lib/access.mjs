import { remoteSettings } from "./remote.mjs";

// Who may use the server from another device. The server listens on loopback only; the other
// devices of the tailnet reach it through the Tailscale HTTPS proxy (`tailscale serve`), which
// connects from loopback and adds the caller's identity: `Tailscale-User-Login` for a device of a
// user, nothing for a tagged device (a server such as a gateway). Proxied requests pass only with
// the owner's login from the personal remote configuration (`owner` in remote.json). Without an
// owner there, no proxied request passes, except on macOS, where the existing Mac service keeps its
// former behavior until its configuration names the owner. Requests from this machine itself carry no proxy header
// and are not touched here.
//
// From another device the reader reads, answers and writes in the conversation. Creating, ending
// or polling sessions from the command line, replying as the agent, publishing and stopping the server stay with the
// agents on this machine.
const PROXY_HEADER = /^(?:x-forwarded-|forwarded$|x-real-ip$|tailscale-)/;
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOGIN = /^[^\s@]+@[^\s@]+$/;
/** @type {Array<[string | null, RegExp]>} */
const LOCAL_ONLY = [
  ["POST", /^\/shutdown$/],
  ["POST", /^\/api\/sessions$/],
  [null, /^\/api\/poll$/],
  ["POST", /^\/api\/end$/],
  ["POST", /^\/api\/[^/]+\/(?:agent-reply|share)$/],
  [null, /^\/mb\//],
];

export function isProxied(req) {
  return Object.keys(req.headers).some((name) => PROXY_HEADER.test(name));
}

export function remoteOwner(env) {
  const settings = remoteSettings(env);
  if (settings.status !== "configured") return null;
  return typeof settings.owner === "string" && LOGIN.test(settings.owner) ? settings.owner.toLowerCase() : null;
}

// The reason a request is refused, or null when it may go on.
export function accessProblem(req, env = process.env, platform = process.platform) {
  if (!isProxied(req)) return null;
  if (!LOOPBACK_ADDRESSES.has(req.socket?.remoteAddress || ""))
    return "Proxied requests are accepted only from the local Tailscale proxy.";
  const owner = remoteOwner(env);
  if (owner) {
    const login = req.headers["tailscale-user-login"];
    if (typeof login !== "string" || login.toLowerCase() !== owner) return "This device is not allowed to open Lavish.";
  } else if (platform !== "darwin") return "No owner is configured for access from other devices.";
  if (LOCAL_ONLY.some(([method, path]) => (!method || method === req.method) && path.test(req.path)))
    return "This action is available only on the machine that runs Lavish.";
  return null;
}

export function registerAccessGuard(app, { env = process.env } = {}) {
  app.use((req, res, next) => {
    const problem = accessProblem(req, env);
    if (!problem) return next();
    res.status(403).json({ status: "error", code: "FORBIDDEN_DEVICE", error: problem });
  });
}
