/**
 * Signs the short-lived JWT that authorizes Enable Banking API calls.
 * Uses WebCrypto only, so it runs in Deno (Edge Function) and Bun (tests).
 */

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const jsonPart = (obj: unknown) => base64url(encoder.encode(JSON.stringify(obj)));

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** RS256 token: kid = application ID, valid for one hour from `nowSec`. */
export async function signEbJwt(appId: string, pkcs8Pem: string, nowSec: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(pkcs8Pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const head = jsonPart({ typ: "JWT", alg: "RS256", kid: appId });
  const body = jsonPart({
    iss: "enablebanking.com",
    aud: "api.enablebanking.com",
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(new Uint8Array(sig))}`;
}
