// Secrets kept in the database (the Stripe keys saved from the control panel), sealed with AES-256-GCM.
// The key comes from GATEWAY_GAME_SERVER_SECRET, which the engine and the Gateway both hold, so either can open what
// the other sealed. The Gateway keeps an identical copy of this file (src/modules/secretbox.ts): change both together.

import crypto from "crypto";

/** What a sealed value starts with, so a later way of sealing can be told apart. */
const VERSION = "v1";
/** Mixed into the key, so the shared secret's other uses never yield this key. */
const PURPOSE = "frostfire:stored-secrets:v1";

/** The sealing key made from the shared secret, or null when there is none to make it from. */
export function sealingKey(secret: string | null | undefined = process.env.GATEWAY_GAME_SERVER_SECRET): Buffer | null {
  const shared = String(secret ?? "").trim();
  if (!shared) return null;
  return crypto.createHash("sha256").update(`${PURPOSE}\u0000${shared}`).digest();
}

/** `plain`, sealed: "v1:iv:tag:ciphertext", each part base64. A fresh iv each time unless one is given (the tests). */
export function seal(plain: string, key: Buffer, iv: Buffer = crypto.randomBytes(12)): string {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}

/** What `sealed` holds, or null when it is not a sealed value or was sealed with another key (or changed since). */
export function unseal(sealed: unknown, key: Buffer): string | null {
  if (typeof sealed !== "string") return null;
  const parts = sealed.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const [iv, tag, body] = parts.slice(1).map((part) => Buffer.from(part, "base64"));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
