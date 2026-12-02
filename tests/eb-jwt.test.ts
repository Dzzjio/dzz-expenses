import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";

import { signEbJwt } from "../supabase/functions/_shared/eb-jwt";

const APP_ID = "2a897d52-9dde-4a14-b094-b31e2f232b58";
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

describe("signEbJwt", () => {
  test("signs an RS256 token Enable Banking accepts", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const token = await signEbJwt(APP_ID, pem, 1_700_000_000);
    const parts = token.split(".");
    expect(parts).toHaveLength(3);

    expect(decode(parts[0])).toEqual({ typ: "JWT", alg: "RS256", kid: APP_ID });
    expect(decode(parts[1])).toEqual({
      iss: "enablebanking.com",
      aud: "api.enablebanking.com",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });

    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      Buffer.from(parts[2], "base64url"),
    );
    expect(ok).toBe(true);
  });
});
