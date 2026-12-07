/* The hosted app: two data spaces behind one link.

   Demo   the sample backlog (PGlite). Anyone can use it. Writes stay in it.
   Real   Postgres at DATABASE_URL. Reached only with a valid sign-in (an allowlisted Google account),
          an agent's own key, or the deprecated WRITE_KEY header, never by anything the request merely names.
          No sample is ever loaded. What a caller may change is their member role (docs/ROLES.md).

   The space is decided from credentials in one place (`resolve` below). An anonymous request, or one
   with a forged cookie, a bad signature or an address off the list, always gets the demo database;
   there is no path from the demo to the real one. */

import { Hono, type Context } from "hono";
import { createApp, type Space } from "./app.ts";
import { cleanPicture, crossSite, mountAuth, renderSignin, safeEqual, sessionFrom, viewingDemo, type AuthConfig } from "./auth.ts";
import type { Db } from "./db.ts";
import type { BlobStore } from "./files.ts";
import { accessForEmail, legacyAccess, memberByKey } from "./member-auth.ts";
import { signinAccentCss, signinPathsHtml, signinQueueHtml } from "./signin-queue.ts";
import { accessView, type Access } from "../shared/roles.ts";
import { accentError, normalizeHex } from "../shared/settings.ts";

export interface HostedDeps {
  demoDb: Db;
  /** Opens the real database (migrated). Null when DATABASE_URL is not set. Called per request, so it should cache. */
  realDb: (() => Promise<Db>) | null;
  auth: AuthConfig | null;
  writeKey?: string;
  /** ANTHROPIC_API_KEY: proposed scores for the real space only. */
  anthropicKey?: string;
  /** The ACCENT variable: the accent for a space that has not stored one. */
  accent?: string;
  /** GITHUB_TOKEN, for looking up pasted pull requests in the real space. */
  githubToken?: string;
  /** Where attachment bytes live; real space only. Unset turns attachments off. */
  files?: BlobStore;
  fetch?: typeof fetch;
  now?: () => number;
  /** dist/signin.html, with a `<!--message-->` slot. */
  signinHtml: string;
}

const refuse = (message: string, status: 401 | 403 | 503) => Response.json({ error: message }, { status });
const REAL_WAIT_MS = 8000;
const UNREACHABLE = "The backlog database is not reachable right now. Try again in a minute.";
const isPage = (path: string) => !path.startsWith("/api/") && !path.startsWith("/auth/") && !path.startsWith("/assets/") && !path.startsWith("/video/") && !/\.[a-z0-9]{2,5}$/i.test(path);

export function createHosted(d: HostedDeps) {
  const now = d.now ?? Date.now;
  const auth = d.auth && d.realDb ? d.auth : null; // signing in is offered only when there is a real space to enter
  const app = new Hono();

  // The page needs no database: the picture is the sample's queue, the accent is the ACCENT variable's (else the stylesheet's own ink).
  const accentHex = normalizeHex(d.accent);
  const accent = signinAccentCss(accentHex && !accentError(accentHex) ? accentHex : null);
  const page = (message?: string) => renderSignin(d.signinHtml, message, { queue: signinQueueHtml(now()), paths: signinPathsHtml(), accent });
  const realReachable = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([d.realDb!().then(() => true, () => false), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), REAL_WAIT_MS); })]); } finally { clearTimeout(timer); }
  };
  mountAuth(app, { cfg: auth, fetch: d.fetch ?? fetch, now, signinPage: page });

  // Visitors who are neither signed in nor in the demo see the sign-in page, wherever they land.
  app.use("*", async (c, next) => {
    if (!auth || (c.req.method !== "GET" && c.req.method !== "HEAD") || !isPage(new URL(c.req.url).pathname)) return next();
    const user = sessionFrom(c, auth, Math.floor(now() / 1000));
    if (user && !viewingDemo(c, auth)) {
      // Signed in, so this page would open the real backlog. If its database cannot be reached, say so on the sign-in page
      // (the demo button still works there); the API keeps answering in JSON.
      const up = await realReachable();
      return up ? next() : c.html(page(UNREACHABLE), 503, { "cache-control": "no-store" });
    }
    if (user || viewingDemo(c, auth)) return next();
    return c.html(page(), 200, { "cache-control": "no-store" });
  });

  const resolve = async (c: Context): Promise<Space | Response> => {
    const real = async (): Promise<Db | Response> => {
      if (!d.realDb) return refuse("The real backlog is not set up on this server.", 503);
      try { return await d.realDb(); } catch (e) { console.error("Real database unavailable:", e); return refuse(UNREACHABLE, 503); }
    };
    const meta = { signIn: Boolean(auth) };

    const realSpace = (db: Db, access: Access, actor: string, user: { name: string; email: string; picture?: string } | null, actorPrefix?: string): Space =>
      ({ db, demo: false, actor: actorPrefix ? undefined : actor, actorPrefix, email: user?.email, access, meta: { ...meta, space: "real", user, access: accessView(access) } });

    // A key reaches the real space. The shared WRITE_KEY (deprecated) is an owner with no member.
    // Any other secret is one agent's own key. A wrong secret is refused, never sent to the demo.
    const memberHeader = (c.req.header("x-member-key") ?? "").trim();
    const writeHeader = (c.req.header("x-write-key") ?? "").trim();
    const agentKey = (raw: string) => raw.startsWith("blm_") && raw.length <= 200;
    if ((memberHeader || writeHeader) && (d.realDb || d.writeKey)) {
      if (!d.realDb) return refuse("The real backlog is not set up on this server.", 503);
      // A secret that is not the shared key and not an agent key (blm_…) is refused before the real database is opened.
      const shared = !memberHeader && Boolean(d.writeKey) && safeEqual(writeHeader, d.writeKey!);
      if (memberHeader ? !agentKey(memberHeader) : (!shared && !agentKey(writeHeader))) return refuse(memberHeader ? "That key is not right." : "That write key is not right.", 401);
      const db = await real();
      if (db instanceof Response) return db;
      if (memberHeader) {
        const access = await memberByKey(db, memberHeader);
        return access ? realSpace(db, access, access.name, null) : refuse("That key is not right.", 401);
      }
      if (shared) return realSpace(db, legacyAccess(), "", null, "script: ");
      const access = await memberByKey(db, writeHeader);
      return access ? realSpace(db, access, access.name, null) : refuse("That write key is not right.", 401);
    }

    const user = sessionFrom(c, auth, Math.floor(now() / 1000));
    if (user && !viewingDemo(c, auth)) {
      if (c.req.method !== "GET" && crossSite(c, auth)) return refuse("That request came from another site, so it was not made.", 403);
      const db = await real();
      if (db instanceof Response) return db;
      const access = await accessForEmail(db, user.email, user.name);
      const name = access?.id ? access.name : user.name;
      const who = { name, email: user.email, picture: cleanPicture(user.picture) };
      // No row, and an owner already exists: they can read, and every write is refused.
      if (!access) return { db, demo: false, actor: user.name, email: user.email, access: null, meta: { ...meta, space: "real", user: who, access: accessView(null) } };
      return realSpace(db, access, name, who);
    }
    return { db: d.demoDb, demo: true, meta: { ...meta, space: "demo", user: user ? { name: user.name, email: user.email, picture: cleanPicture(user.picture) } : null } };
  };

  app.route("/", createApp(() => d.demoDb, { writeKey: d.writeKey, demo: true, resolve, accent: d.accent, githubToken: d.githubToken, anthropicKey: d.anthropicKey, files: d.files, fetch: d.fetch }));
  return app;
}
