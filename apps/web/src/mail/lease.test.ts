import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLease, LEASE_MS, leaseDevice, OldServer, releaseLease } from "./lease";

const NAME = "mail-00112233445566aa";
const DEVICE = "device-one";

function answerWith(status: number, body?: unknown) {
  const calls: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit) => {
      calls.push({ path, init });
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("leaseDevice", () => {
  it("names this device the same way every time, in a form the server takes", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    });
    const name = leaseDevice();
    expect(name).toMatch(/^[0-9a-f]{16}$/);
    expect(leaseDevice()).toBe(name);
    expect([...kept.values()]).toEqual([name]);
    // A stored name that is not one is replaced.
    kept.set([...kept.keys()][0]!, "x".repeat(200));
    expect(leaseDevice()).toMatch(/^[0-9a-f]{16}$/);
  });

  it("still names the device for as long as the app runs where nothing can be stored", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("no storage");
      },
      setItem: () => {
        throw new Error("no storage");
      },
    });
    const name = leaseDevice();
    expect(name).toMatch(/^[0-9a-f]{16}$/);
    expect(leaseDevice()).toBe(name);
  });
});

describe("the mail lease", () => {
  it("asks the server for the lease in this device's name", async () => {
    const calls = answerWith(200, { held: true, until: 1_784_256_385_000 });
    expect(await acquireLease(NAME, DEVICE)).toEqual({ held: true, until: 1_784_256_385_000 });
    expect(calls.length).toBe(1);
    expect(calls[0]!.path).toBe(`/api/leases/${NAME}/acquire`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ device: DEVICE, ttlMs: LEASE_MS });
  });

  it("says so when another device holds it", async () => {
    answerWith(200, { held: false, until: 1_784_256_385_000 });
    expect(await acquireLease(NAME, DEVICE)).toEqual({ held: false, until: 1_784_256_385_000 });
  });

  it("holds no lease on a server from before leases, and says which case it is", async () => {
    // Without a lease two devices could fetch one mailbox at once, so
    // this is a refusal, never "held".
    answerWith(404, { error: "Not Found" });
    await expect(acquireLease(NAME, DEVICE)).rejects.toBeInstanceOf(OldServer);
  });

  it("does not take an answer it cannot read for a lease", async () => {
    for (const answer of [{}, { held: "yes", until: 5 }, { held: true }, { held: true, until: "soon" }, "held"]) {
      answerWith(200, answer);
      await expect(acquireLease(NAME, DEVICE)).rejects.toThrow(/lease/);
    }
  });

  it("hands another refusal on as it is", async () => {
    answerWith(429, { error: "slow down" });
    await expect(acquireLease(NAME, DEVICE)).rejects.toThrow(/slow down/);
  });

  it("lets go, and never fails the caller when it cannot", async () => {
    const calls = answerWith(204);
    await releaseLease(NAME, DEVICE);
    expect(calls[0]!.path).toBe(`/api/leases/${NAME}/release`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ device: DEVICE });
    // The lease ends by itself in a few minutes.
    answerWith(500, { error: "broken" });
    await expect(releaseLease(NAME, DEVICE)).resolves.toBeUndefined();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("offline");
      }),
    );
    await expect(releaseLease(NAME, DEVICE)).resolves.toBeUndefined();
  });
});
