/** @file Validates the browser check for this origin. A pass grants no access to the salon. */
interface Settings {
  SHARNESS_TURNSTILE_SITE_KEY: string;
  SHARNESS_TURNSTILE_SECRET: string;
}

const origin = "https://verify.social-harness.org";
const action = "browser_check";
const cookie = "__Host-sh-check";

function reply(status: number, body: object = {}, session?: string) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (session !== undefined) {
    const lifetime = session ? 600 : 0;
    headers.set(
      "Set-Cookie",
      cookie +
        "=" +
        session +
        "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" +
        lifetime,
    );
  }
  return Response.json(body, { status, headers });
}

async function verify(request: Request, secret: string) {
  if (
    request.headers.get("Origin") !== origin ||
    request.headers.get("Content-Type") !== "text/plain"
  )
    return reply(403);
  const session = request.headers
    .get("Cookie")
    ?.split(/;\s*/)
    .find((item) => item.startsWith(cookie + "="))
    ?.slice(cookie.length + 1);
  if (!session || !/^[a-f\d-]{36}$/.test(session)) return reply(403);
  const length = Number(request.headers.get("Content-Length"));
  if (!Number.isInteger(length) || length < 1 || length > 2048)
    return reply(400);
  const token = await request.text();
  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
        body: new URLSearchParams({ secret, response: token }),
      },
    );
    if (!response.ok) return reply(503);
    const result = await response.json();
    if (
      result?.success !== true ||
      result.hostname !== new URL(origin).hostname ||
      result.action !== action ||
      result.cdata !== session
    )
      return reply(403, {}, "");
    return reply(200, { passed: true }, "");
  } catch {
    return reply(503);
  }
}

export default {
  async fetch(request: Request, settings: Settings) {
    const url = new URL(request.url);
    if (url.pathname !== "/check") return reply(404);
    const sitekey = settings.SHARNESS_TURNSTILE_SITE_KEY;
    const secret = settings.SHARNESS_TURNSTILE_SECRET;
    if (url.origin !== origin || !sitekey || !secret) return reply(503);
    if (request.method === "GET") {
      const session = crypto.randomUUID();
      return reply(200, { sitekey, action, cData: session }, session);
    }
    if (request.method === "POST") return verify(request, secret);
    return reply(405);
  },
};
