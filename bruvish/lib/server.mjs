import { open, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parse } from "parse5";
import { renderCatalog } from "./catalog-page.mjs";
import { assetUrl, readAsset } from "./assets.mjs";
import { registerControlRoutes } from "./control.mjs";
import { isBruvishRuntime } from "./env.mjs";
import { runtimeIdentity } from "./identity.mjs";
import { registerAccessGuard } from "./access.mjs";
import { createWebappChannel, registerWebappRoutes } from "./webapp.mjs";

export const ARTIFACT_SCRIPT = '<script src="/mb-artifact.js"></script>';

// connect-src: the web app window listens for the reviews to show and sets its own transparency.
const CATALOG_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";
const CATALOG_UNAVAILABLE =
  '<!doctype html><html lang="it"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lavish</title><h1>Catalogo non disponibile</h1><p>Non è stato possibile leggere il catalogo. Nessun dato è stato modificato. Riprova fra poco.</p></html>';
// The interface addon follows the upstream chrome file after a newline, as in the former overlay's
// derived files, so the served bytes stay comparable with them.
/** @type {Array<[string, string, string[]]>} */
const CHROME_ADDONS = [
  ["chrome-client.js", "application/javascript", ["chrome-addon.js", "mb-webapp.js"]],
  ["chrome.css", "text/css", ["chrome-addon.css", "mb-webapp.css"]],
];
const CATALOG_ASSETS = [
  ["mb-catalog.css", "text/css"],
  ["mb-catalog-fonts.css", "text/css"],
  ["mb-catalog.js", "application/javascript"],
  ["mb-webapp.js", "application/javascript"],
  ["mb-webapp.css", "text/css"],
];

// The catalog reader is CommonJS because the Electron app requires it too. Bundled ESM cannot
// require node builtins, so it is loaded at runtime from its own file (copied into dist/).
function loadCatalog() {
  return createRequire(import.meta.url)(fileURLToPath(assetUrl("mb-catalog.cjs")));
}

// Registered in src/server.js before the upstream landing route, after the Host and Origin guards,
// so the catalog replaces the landing page and stays behind the same host allowlist. It also comes
// before the upstream chrome routes: `chromeAssets` names the upstream files this server serves.
// `store` is the upstream session store, read by the server-side opening routes (control.mjs);
// `control` lets tests replace the opening and the remote check.
/**
 * @param {any} app
 * @param {{ stateFile: string, version: string, chromeAssets: Record<string, any>, store: any,
 *   env?: NodeJS.ProcessEnv, control?: Record<string, any> }} options
 */
export function registerBruvishRoutes(
  app,
  { stateFile, version, chromeAssets, store, env = process.env, control = {} },
) {
  if (!isBruvishRuntime(env)) return;
  const identity = runtimeIdentity();
  const stateDirectory = path.dirname(stateFile);
  // First of all: requests from other devices pass only with the owner's identity (access.mjs).
  registerAccessGuard(app, { env });
  const webapp = control.webapp || createWebappChannel();
  registerWebappRoutes(app, { channel: webapp, run: control.run });
  registerControlRoutes(app, {
    store,
    identity,
    env,
    webapp,
    metadata: {
      normalize: (input) => loadCatalog().normalizeMetadata(input),
      record: (key, input) => loadCatalog().recordMetadata(stateDirectory, key, input),
    },
    ...control,
  });
  for (const [name, type, addon] of CHROME_ADDONS) {
    app.get(`/${name}`, async (_req, res, next) => {
      try {
        const parts = await Promise.all(addon.map((asset) => readAsset(asset)));
        res.type(type).send(`${await readFile(chromeAssets[name], "utf8")}\n${parts.join("\n")}`);
      } catch (error) {
        next(error);
      }
    });
  }
  app.get("/mb-info", (_req, res) => {
    res.json({ app: "lavish-mb", product: "bruvish", identity, upstreamVersion: version });
  });
  app.get("/mb-artifact.js", async (_req, res, next) => {
    try {
      res.type("application/javascript").send(await readAsset("mb-artifact.js"));
    } catch (error) {
      next(error);
    }
  });
  app.get("/", async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-security-policy", CATALOG_CSP);
    try {
      const { Preferences } = createRequire(import.meta.url)(fileURLToPath(assetUrl("mb-catalog-preferences.cjs")));
      const root = env.LAVISH_APP_STATE_DIR || path.join(os.homedir(), ".local/state/lavish-mb/app-personal");
      let organization = {};
      try {
        organization = new Preferences(root).snapshot();
      } catch {}
      const reviews = await withoutPullRequestReviews(await loadCatalog().listReviews(stateDirectory));
      const html = renderCatalog(reviews, organization);
      res.setHeader("x-lavish-catalog", "1");
      res.type("html").send(html);
    } catch {
      res.status(503).type("html").send(CATALOG_UNAVAILABLE);
    }
  });
  for (const [name, type] of CATALOG_ASSETS) {
    app.get(`/${name}`, async (_req, res, next) => {
      try {
        res.setHeader("cache-control", "no-cache");
        res.type(type).send(await readAsset(name));
      } catch (error) {
        next(error);
      }
    });
  }
}

// Pull request review pages (theme «revisione», written by pr-revisione-ai) are opened from the
// Reviews panel of brudr, never from the index (Mattia, 7 December 2026). The theme is on the root
// element, at the start of the file.
const REVIEW_FAMILY = /<html\b[^>]*\bdata-mb-family="revisione"/i;
async function isPullRequestReview(file) {
  let handle;
  try {
    handle = await open(file, "r");
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(2048), position: 0 });
    return REVIEW_FAMILY.test(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

export async function withoutPullRequestReviews(reviews) {
  const flags = await Promise.all(reviews.map((row) => (row.available ? isPullRequestReview(row.file) : false)));
  return reviews.filter((_row, index) => !flags[index]);
}

// Same body lookup as upstream src/html-transform.js (not exported there).
function findBodyElement(node) {
  if (node.tagName === "body") return node;
  if (!Array.isArray(node.childNodes)) return null;
  for (const child of node.childNodes) {
    const found = findBodyElement(child);
    if (found) return found;
  }
  return null;
}

function bodyCloseIndex(html) {
  const body = findBodyElement(parse(html, { sourceCodeLocationInfo: true }));
  const endTag = body && body.sourceCodeLocation && body.sourceCodeLocation.endTag;
  return endTag ? endTag.startOffset : -1;
}

// Takes the HTML that upstream `injectLavishSdk` returned and puts the Bruvish artifact bridge
// directly after the SDK tag: upstream inserts the SDK right before the body end tag (or appends
// it), so the body end tag of its output, or the end of the output, is the spot after the SDK.
export function injectBruvishArtifactScript(html, env = process.env) {
  if (!isBruvishRuntime(env)) return html;
  const index = bodyCloseIndex(html);
  if (index === -1) return `${html}${ARTIFACT_SCRIPT}`;
  return `${html.slice(0, index)}${ARTIFACT_SCRIPT}${html.slice(index)}`;
}
