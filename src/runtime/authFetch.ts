import { VERSION } from "../version.js";

/**
 * Wrapper around fetch for auth-worker calls. Sets a `User-Agent:
 * ForgetMeNot/<version>` header so requests are identifiable in the auth
 * worker's logs and so any future Cloudflare bot heuristics see something
 * descriptive rather than the raw Node.js default ("node" or empty).
 *
 * Use this for every call to the auth worker. Local-only requests (the
 * loopback health/setup API) don't need it.
 *
 * The custom domain `auth.deutschmark.online` is canonical; URLs are not
 * rewritten to the workers.dev equivalent. If Cloudflare Bot Fight Mode
 * (or an equivalent) is ever enabled on the zone and runtime auth calls
 * start 403'ing with "Just a moment..." pages, rewrite to the workers.dev
 * URL.
 */
export function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", `ForgetMeNot/${VERSION}`);
  }
  return fetch(input, { ...init, headers });
}
