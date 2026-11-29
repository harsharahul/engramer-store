import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ready } from "@engramer/crypto";
import { deleteUserCascade } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { putSecret, SECRETS_MAX } from "../src/routes/secrets.js";

/**
 * What a secret does with the clock in the test's hand, and what goes with
 * the account. The conformance suite covers the routes on both backends.
 */
let app: FastifyInstance;
let dataDir: string;

beforeAll(async () => {
  await ready();
  dataDir = mkdtempSync(join(tmpdir(), "engramer-secrets-"));
  app = await buildApp({ dataDir, webDistDir: null });
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const account = async (email: string): Promise<number> => {
  const row = await app.db.get<{ id: number }>(
    "INSERT INTO users (email, login_key_digest, key_attributes, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    email,
    "digest",
    "{}",
    0,
  );
  return Number(row!.id);
};

describe("a secret over time", () => {
  const T0 = 1_800_000_000_000;

  it("the stamp moves forward when the clock stands still or runs back", async () => {
    const uid = await account("secrets-clock@example.com");
    expect(await putSecret(app.db, uid, "mail-clock-0001", "one", T0)).toEqual({ updatedAt: T0 });
    expect(await putSecret(app.db, uid, "mail-clock-0001", "two", T0)).toEqual({ updatedAt: T0 + 1 });
    expect(await putSecret(app.db, uid, "mail-clock-0001", "three", T0 - 5_000)).toEqual({ updatedAt: T0 + 2 });
    expect(await putSecret(app.db, uid, "mail-clock-0001", "four", T0 + 10)).toEqual({ updatedAt: T0 + 10 });
  });

  it("a new name past the cap is refused; an old one is written over", async () => {
    const uid = await account("secrets-cap@example.com");
    for (let i = 0; i < SECRETS_MAX; i++) {
      await putSecret(app.db, uid, `mail-cap-${String(i).padStart(5, "0")}`, "sealed", T0);
    }
    expect(await putSecret(app.db, uid, "mail-cap-99999", "sealed", T0)).toBe("full");
    expect(await putSecret(app.db, uid, "mail-cap-00000", "again", T0)).toEqual({ updatedAt: T0 + 1 });
  });

  it("an account delete removes its secrets", async () => {
    const uid = await account("secrets-gone@example.com");
    await putSecret(app.db, uid, "mail-gone-00001", "sealed", T0);
    await deleteUserCascade(app, uid);
    expect(await app.db.get("SELECT 1 AS one FROM secrets WHERE user_id = ?", uid)).toBeUndefined();
  });
});
