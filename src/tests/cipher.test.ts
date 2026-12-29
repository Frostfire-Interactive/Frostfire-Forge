import { describe, expect, test } from "bun:test";
import crypto from "crypto";
import { decryptPrivateKey, decryptRsa, generateKeyPair } from "../modules/cipher";

describe("the key pair chat is encrypted with", () => {
  test("is made off the main thread, and opens what its public half locked", async () => {
    let longest = 0, last = performance.now();
    const look = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    const asked = performance.now(), making = generateKeyPair("a passphrase");
    // (asking for it does not wait for it)
    expect(performance.now() - asked).toBeLessThan(80);
    const { publicKey, privateKey } = await making;
    const took = performance.now() - asked;
    longest = Math.max(longest, performance.now() - last);
    clearInterval(look);
    expect(longest).toBeLessThan(Math.max(80, took / 2));
    const locked = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("hello"));
    expect(decryptRsa(locked, decryptPrivateKey(privateKey, "a passphrase") as string)).toBe("hello");
  });

  test("is not made without a passphrase", async () => {
    expect(await generateKeyPair(undefined)).toBeUndefined();
  });
});
