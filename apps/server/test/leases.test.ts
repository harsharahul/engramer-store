import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ready } from "@engramer/crypto";
import { buildApp } from "../src/app.js";
import { acquireLease, LEASE_MAX_MS, LEASE_MIN_MS, releaseLease } from "../src/routes/leases.js";

/**
 * What a lease does over time, with the clock in the test's hand: the
 * conformance suite covers the routes on both backends in real time, and
 * cannot wait a minute for a lease to run out.
 */
let app: FastifyInstance;
let dataDir: string;
let uid: number;

beforeAll(async () => {
  await ready();
  dataDir = mkdtempSync(join(tmpdir(), "engramer-leases-"));
  app = await buildApp({ dataDir, webDistDir: null });
  const owner = await app.db.get<{ id: number }>(
    "INSERT INTO users (email, login_key_digest, key_attributes, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    "leases-clock@example.com",
    "digest",
    "{}",
    0,
  );
  uid = Number(owner!.id);
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const seq = async () => Number((await app.db.get<{ last_seq: number }>("SELECT last_seq FROM users WHERE id = ?", uid))!.last_seq);

describe("a lease over time", () => {
  const T0 = 1_800_000_000_000;

  it("a lease past its time is free, and taking it over pokes the account", async () => {
    expect(await acquireLease(app.db, uid, "mail-clock-0001", "mac", LEASE_MIN_MS, T0)).toEqual({ held: true, until: T0 + LEASE_MIN_MS });
    // One millisecond before the end it is still the Mac's.
    expect(await acquireLease(app.db, uid, "mail-clock-0001", "phone", LEASE_MIN_MS, T0 + LEASE_MIN_MS - 1)).toEqual({
      held: false,
      until: T0 + LEASE_MIN_MS,
    });
    // At its last millisecond it is held; past it, free.
    expect((await acquireLease(app.db, uid, "mail-clock-0001", "phone", LEASE_MIN_MS, T0 + LEASE_MIN_MS)).held).toBe(false);
    const before = await seq();
    const later = T0 + LEASE_MIN_MS + 1;
    expect(await acquireLease(app.db, uid, "mail-clock-0001", "phone", LEASE_MIN_MS, later)).toEqual({ held: true, until: later + LEASE_MIN_MS });
    expect(await seq()).toBe(before + 1);
  });

  it("the holder that asks again after its time is still the holder: nobody is poked", async () => {
    await acquireLease(app.db, uid, "mail-clock-0002", "mac", LEASE_MIN_MS, T0);
    const before = await seq();
    const late = T0 + 10 * LEASE_MIN_MS;
    expect((await acquireLease(app.db, uid, "mail-clock-0002", "mac", LEASE_MIN_MS, late)).held).toBe(true);
    expect(await seq()).toBe(before);
  });

  it("the time asked for is clamped, whatever is asked", async () => {
    expect((await acquireLease(app.db, uid, "mail-clock-0003", "mac", -5, T0)).until).toBe(T0 + LEASE_MIN_MS);
    expect((await acquireLease(app.db, uid, "mail-clock-0003", "mac", 9e12, T0)).until).toBe(T0 + LEASE_MAX_MS);
    expect((await acquireLease(app.db, uid, "mail-clock-0003", "mac", 90_000.7, T0)).until).toBe(T0 + 90_000);
  });

  it("a released lease is free at once, whatever its time", async () => {
    await acquireLease(app.db, uid, "mail-clock-0004", "mac", LEASE_MAX_MS, T0);
    await releaseLease(app.db, uid, "mail-clock-0004", "mac");
    expect((await acquireLease(app.db, uid, "mail-clock-0004", "phone", LEASE_MIN_MS, T0 + 1)).held).toBe(true);
  });

  it("deleting the account takes its leases with it", async () => {
    const { deleteUserCascade } = await import("../src/accounts.js");
    const gone = await app.db.get<{ id: number }>(
      "INSERT INTO users (email, login_key_digest, key_attributes, created_at) VALUES (?, ?, ?, ?) RETURNING id",
      "leases-gone@example.com",
      "digest",
      "{}",
      0,
    );
    const goneId = Number(gone!.id);
    await acquireLease(app.db, goneId, "mail-clock-0005", "mac", LEASE_MIN_MS, T0);
    await deleteUserCascade(app, goneId);
    expect(await app.db.get("SELECT 1 AS one FROM leases WHERE user_id = ?", goneId)).toBeUndefined();
  });
});
