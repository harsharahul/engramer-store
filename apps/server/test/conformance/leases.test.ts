import { ready } from "@engramer/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTarget, type Target } from "../helpers/target.js";
import { bearer, register } from "./accounts.js";

/**
 * A lease says which of an account's devices does a job that only one
 * should do at a time (fetching mail). It holds a name, a device and a
 * time, and nothing about the job. The first device to ask holds it until
 * its time is over or it lets go; a change of holder advances the
 * account's change sequence, so the other devices are poked.
 */
let target: Target;
let token: string;

beforeAll(async () => {
  await ready();
  target = await startTarget();
  token = (await register(target, "leases@example.com")).token;
});

afterAll(async () => {
  await target?.close();
});

const MINUTE = 60_000;
const acquire = (name: string, device: unknown, ttlMs: unknown = MINUTE, t = token) =>
  target.inject({ method: "POST", url: `/api/leases/${name}/acquire`, headers: bearer(t), payload: { device, ttlMs } });
const release = (name: string, device: unknown, t = token) =>
  target.inject({ method: "POST", url: `/api/leases/${name}/release`, headers: bearer(t), payload: { device } });
const seq = async (t = token) =>
  (await target.inject({ method: "GET", url: "/api/sync?since=0", headers: bearer(t) })).json().seq as number;

describe("leases", () => {
  it("the first device to ask holds the lease, the second is told until when", async () => {
    const before = Date.now();
    const first = await acquire("mail-first-0001", "mac");
    expect(first.statusCode).toBe(200);
    expect(first.json().held).toBe(true);
    expect(first.json().until).toBeGreaterThanOrEqual(before + MINUTE);
    const second = await acquire("mail-first-0001", "phone");
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ held: false, until: first.json().until });
  });

  it("the holder renews by asking again", async () => {
    const first = await acquire("mail-renew-0001", "mac");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await acquire("mail-renew-0001", "mac", 2 * MINUTE);
    expect(again.json().held).toBe(true);
    expect(again.json().until).toBeGreaterThan(first.json().until);
  });

  it("the time asked for is kept between one and five minutes", async () => {
    const before = Date.now();
    const short = await acquire("mail-short-0001", "mac", 1);
    expect(short.json().until).toBeGreaterThanOrEqual(before + MINUTE);
    const long = await acquire("mail-long-00001", "mac", 60 * MINUTE);
    expect(long.json().until).toBeLessThanOrEqual(Date.now() + 5 * MINUTE);
  });

  it("two devices asking at once: exactly one holds it", async () => {
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => acquire("mail-race-00001", `device-${i}`)));
    expect(answers.every((answer) => answer.statusCode === 200)).toBe(true);
    const holders = answers.filter((answer) => answer.json().held);
    expect(holders).toHaveLength(1);
    // Everyone else is told the same time: the holder's.
    expect(new Set(answers.map((answer) => answer.json().until)).size).toBe(1);
  });

  it("release frees it; releasing another device's lease does nothing", async () => {
    await acquire("mail-free-00001", "mac");
    const notMine = await release("mail-free-00001", "phone");
    expect(notMine.statusCode).toBe(204);
    expect((await acquire("mail-free-00001", "phone")).json().held).toBe(false);
    const mine = await release("mail-free-00001", "mac");
    expect(mine.statusCode).toBe(204);
    expect((await acquire("mail-free-00001", "phone")).json().held).toBe(true);
    // Letting go of a lease nobody holds is no error.
    expect((await release("mail-never-0001", "mac")).statusCode).toBe(204);
  });

  it("a change of holder advances the account's change sequence; a renewal does not", async () => {
    const start = await seq();
    await acquire("mail-seq-000001", "mac");
    expect(await seq()).toBe(start + 1);
    await acquire("mail-seq-000001", "mac");
    await acquire("mail-seq-000001", "phone");
    expect(await seq()).toBe(start + 1);
    await release("mail-seq-000001", "phone");
    expect(await seq()).toBe(start + 1);
    await release("mail-seq-000001", "mac");
    expect(await seq()).toBe(start + 2);
  });

  it("one account's lease is not another's", async () => {
    const other = (await register(target, "other-leases@example.com")).token;
    await acquire("mail-apart-0001", "mac");
    const theirs = await acquire("mail-apart-0001", "mac", MINUTE, other);
    expect(theirs.json().held).toBe(true);
    expect((await release("mail-apart-0001", "mac", other)).statusCode).toBe(204);
    // The first account still holds its own.
    expect((await acquire("mail-apart-0001", "phone")).json().held).toBe(false);
  });

  it("a bad name, device or time is refused with 400", async () => {
    for (const name of ["short", "Mail-UPPER-001", "mail_under_score", "x".repeat(65)]) {
      expect({ name, status: (await acquire(name, "mac")).statusCode }).toEqual({ name, status: 400 });
      expect({ name, status: (await release(name, "mac")).statusCode }).toEqual({ name, status: 400 });
    }
    expect((await acquire("mail-bad-000001", "x".repeat(65))).statusCode).toBe(400);
    expect((await acquire("mail-bad-000001", "")).statusCode).toBe(400);
    expect((await acquire("mail-bad-000001", 7)).statusCode).toBe(400);
    expect((await acquire("mail-bad-000001", "mac", "soon")).statusCode).toBe(400);
    expect((await release("mail-bad-000001", "")).statusCode).toBe(400);
  });

  it("requires a session", async () => {
    const asked = await target.inject({ method: "POST", url: "/api/leases/mail-open-00001/acquire", payload: { device: "mac", ttlMs: MINUTE } });
    expect(asked.statusCode).toBe(401);
    const let_go = await target.inject({ method: "POST", url: "/api/leases/mail-open-00001/release", payload: { device: "mac" } });
    expect(let_go.statusCode).toBe(401);
  });
});
