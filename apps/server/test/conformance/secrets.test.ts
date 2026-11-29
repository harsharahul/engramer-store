import { ready } from "@engramer/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTarget, type Target } from "../helpers/target.js";
import { bearer, register } from "./accounts.js";

/**
 * Secrets: small items an account keeps apart from its settings, sealed on
 * the client (a mailbox's password). The server stores and stamps them and
 * can read none. A write pokes no device: a device reads an item when it
 * needs it.
 */
let target: Target;
let token: string;

beforeAll(async () => {
  await ready();
  target = await startTarget();
  token = (await register(target, "secrets@example.com")).token;
});

afterAll(async () => {
  await target?.close();
});

const put = (name: string, blob: unknown, t = token) =>
  target.inject({ method: "PUT", url: `/api/secrets/${name}`, headers: bearer(t), payload: { blob } });
const read = (name: string, t = token) => target.inject({ method: "GET", url: `/api/secrets/${name}`, headers: bearer(t) });
const list = (t = token) => target.inject({ method: "GET", url: "/api/secrets", headers: bearer(t) });
const remove = (name: string, t = token) =>
  target.inject({ method: "DELETE", url: `/api/secrets/${name}`, headers: bearer(t) });
const seq = async (t = token) =>
  (await target.inject({ method: "GET", url: "/api/sync?since=0", headers: bearer(t) })).json().seq as number;

describe("secrets", () => {
  it("an item is put, read, listed and deleted", async () => {
    const stored = await put("mail-round-0001", "sealed-bytes");
    expect(stored.statusCode).toBe(200);
    const updatedAt = stored.json().updatedAt as number;
    expect(typeof updatedAt).toBe("number");
    expect((await read("mail-round-0001")).json()).toEqual({ blob: "sealed-bytes", updatedAt });
    const listed = (await list()).json().items as { name: string; updatedAt: number }[];
    expect(listed).toContainEqual({ name: "mail-round-0001", updatedAt });
    expect(listed.every((item) => !("blob" in item))).toBe(true);
    const gone = await remove("mail-round-0001");
    expect(gone.statusCode).toBe(200);
    expect(gone.json()).toEqual({ deleted: true });
    expect((await read("mail-round-0001")).json()).toEqual({ blob: null, updatedAt: 0 });
    expect((await remove("mail-round-0001")).json()).toEqual({ deleted: false });
  });

  it("the stamp moves forward on every put", async () => {
    const first = (await put("mail-stamp-0001", "one")).json().updatedAt as number;
    const second = (await put("mail-stamp-0001", "two")).json().updatedAt as number;
    expect(second).toBeGreaterThan(first);
    expect((await read("mail-stamp-0001")).json()).toEqual({ blob: "two", updatedAt: second });
  });

  it("a write does not poke the other devices", async () => {
    const start = await seq();
    await put("mail-quiet-0001", "sealed");
    await put("mail-quiet-0001", "sealed again");
    await remove("mail-quiet-0001");
    expect(await seq()).toBe(start);
  });

  it("another account sees none of it", async () => {
    const other = (await register(target, "other-secrets@example.com")).token;
    await put("mail-apart-0001", "mine");
    expect((await read("mail-apart-0001", other)).json()).toEqual({ blob: null, updatedAt: 0 });
    expect((await list(other)).json()).toEqual({ items: [] });
    expect((await remove("mail-apart-0001", other)).json()).toEqual({ deleted: false });
    expect((await read("mail-apart-0001")).json().blob).toBe("mine");
  });

  it("bad input is refused with 400", async () => {
    for (const name of ["short", "Mail-Upper-01", "mail_under_score", "x".repeat(65)]) {
      expect({ name, status: (await put(name, "sealed")).statusCode }).toEqual({ name, status: 400 });
      expect({ name, status: (await read(name)).statusCode }).toEqual({ name, status: 400 });
      expect({ name, status: (await remove(name)).statusCode }).toEqual({ name, status: 400 });
    }
    expect((await put("mail-large-0001", "x".repeat(4097))).statusCode).toBe(400);
    expect((await put("mail-large-0001", "x".repeat(4096))).statusCode).toBe(200);
    expect((await put("mail-empty-0001", "")).statusCode).toBe(400);
    expect((await put("mail-type-00001", 7)).statusCode).toBe(400);
  });

  it("requires a session", async () => {
    expect((await target.inject({ method: "GET", url: "/api/secrets" })).statusCode).toBe(401);
    expect((await target.inject({ method: "GET", url: "/api/secrets/mail-open-00001" })).statusCode).toBe(401);
    expect(
      (await target.inject({ method: "PUT", url: "/api/secrets/mail-open-00001", payload: { blob: "sealed" } })).statusCode,
    ).toBe(401);
    expect((await target.inject({ method: "DELETE", url: "/api/secrets/mail-open-00001" })).statusCode).toBe(401);
  });

  it("an account holds at most 16", async () => {
    const full = (await register(target, "full-secrets@example.com")).token;
    for (let i = 0; i < 16; i++) {
      expect((await put(`mail-full-${String(i).padStart(4, "0")}`, "sealed", full)).statusCode).toBe(200);
    }
    const past = await put("mail-full-0016", "sealed", full);
    expect(past.statusCode).toBe(409);
    expect(typeof past.json().error).toBe("string");
    // Writing over one of the sixteen is not a new one.
    expect((await put("mail-full-0003", "sealed again", full)).statusCode).toBe(200);
    expect((await list(full)).json().items).toHaveLength(16);
    // Room made, a new one fits.
    await remove("mail-full-0000", full);
    expect((await put("mail-full-0016", "sealed", full)).statusCode).toBe(200);
  });
});
