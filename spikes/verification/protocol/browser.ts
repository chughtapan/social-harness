/** @file Validates Cloudflare's public Turnstile test widget for the local walkthrough. */
export function testWidget(challengeId: string, automated: boolean) {
  return {
    sitekey: automated
      ? "1x00000000000000000000AA"
      : "3x00000000000000000000FF",
    action: "salon_review",
    cData: challengeId,
  };
}

/** Test credentials exercise Siteverify but cannot establish human presence or bind a token to a host. */
export async function checkBrowser(response: string, signal: AbortSignal) {
  if (!response || response.length > 2048) return false;
  const result = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      body: new URLSearchParams({
        secret: "1x0000000000000000000000000000000AA",
        response,
      }),
    },
  );
  if (!result.ok) throw new Error("Siteverify was unavailable.");
  const body = (await result.json()) as {
    success?: boolean;
    hostname?: string;
  };
  return body.success === true && body.hostname === "example.com";
}
