/**
 * The lease a device holds while it fetches a mailbox.
 *
 * One device fetches at a time. The server gives the lease to the first
 * device that asks, for a short time; the holder asks again to keep it,
 * and lets go when it is done. A device that stops without letting go
 * loses the lease when its time is over.
 */

import { api, ApiError } from "../api";

/** How long one acquire asks for. The holder asks again every minute. */
export const LEASE_MS = 120_000;

/**
 * The server is from before leases. Without a lease two devices could
 * fetch one mailbox at the same time, so nothing is fetched.
 */
export class OldServer extends Error {
  constructor() {
    super("the server has no leases");
    this.name = "OldServer";
  }
}

const DEVICE_KEY = "engram-device";
let deviceForNow: string | undefined;

/**
 * This device's name for a lease: 16 random hex characters, made once and
 * kept on the device. It says nothing about the device or the account.
 * Where nothing can be stored, the name holds for as long as the app runs.
 */
export function leaseDevice(): string {
  try {
    const kept = localStorage.getItem(DEVICE_KEY);
    if (kept && /^[0-9a-f]{16}$/.test(kept)) {
      return kept;
    }
  } catch {
    // No storage: the name below is for this run.
  }
  if (!deviceForNow) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    deviceForNow = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  try {
    localStorage.setItem(DEVICE_KEY, deviceForNow);
  } catch {
    // As above.
  }
  return deviceForNow;
}

/** Asks for the lease, or to keep it. `held` is false while another device holds it, until `until`. */
export async function acquireLease(name: string, device: string): Promise<{ held: boolean; until: number }> {
  let answer: unknown;
  try {
    answer = await api.acquireLease(name, device, LEASE_MS);
  } catch (caught) {
    if (caught instanceof ApiError && caught.status === 404) {
      throw new OldServer();
    }
    throw caught;
  }
  const { held, until } = (typeof answer === "object" && answer !== null ? answer : {}) as {
    held?: unknown;
    until?: unknown;
  };
  if (typeof held !== "boolean" || typeof until !== "number" || !Number.isFinite(until)) {
    throw new Error("the server's answer about the lease could not be read");
  }
  return { held, until };
}

/** Lets go of the lease. It never fails the caller: a lease that is not let go ends by itself. */
export async function releaseLease(name: string, device: string): Promise<void> {
  try {
    await api.releaseLease(name, device);
  } catch {
    // The lease's time ends it.
  }
}
