import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { nextSeq, type Db } from "../db.js";

/**
 * Leases: which of an account's devices does a job that only one should
 * do at a time, such as fetching mail.
 *
 * A lease is a name, a device and a time. The server knows nothing about
 * the job: no host, no address, no content. The first device to ask holds
 * the lease until its time is over or it lets go; asking again renews it.
 * A device that stops asking (asleep, locked, closed) loses it when the
 * time runs out, and another device may take over. A change of holder
 * advances the account's change sequence, so the change feed pokes the
 * account's other devices; a renewal does not.
 */

/** The shortest and the longest time one acquire may ask for. */
export const LEASE_MIN_MS = 60_000;
export const LEASE_MAX_MS = 300_000;

const NAME = /^[a-z0-9-]{8,64}$/;
const params = z.object({ name: z.string().regex(NAME) });
const device = z.string().min(1).max(64);

/**
 * Gives the lease to `device` when it is free, over, or already this
 * device's. One statement decides, so two devices asking in the same
 * instant can never both hold it, on either database.
 */
export async function acquireLease(
  db: Db,
  userId: number,
  name: string,
  holder: string,
  ttlMs: number,
  now: number,
): Promise<{ held: boolean; until: number }> {
  const until = now + Math.min(LEASE_MAX_MS, Math.max(LEASE_MIN_MS, Math.floor(ttlMs)));
  return db.tx(async (t) => {
    const before = await t.get<{ device: string }>("SELECT device FROM leases WHERE user_id = ? AND name = ?", userId, name);
    const taken = await t.get<{ until_ms: number }>(
      `INSERT INTO leases (user_id, name, device, until_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET device = excluded.device, until_ms = excluded.until_ms
       WHERE leases.until_ms < ? OR leases.device = excluded.device
       RETURNING until_ms`,
      userId,
      name,
      holder,
      until,
      now,
    );
    if (!taken) {
      const held = await t.get<{ until_ms: number }>("SELECT until_ms FROM leases WHERE user_id = ? AND name = ?", userId, name);
      return { held: false, until: Number(held?.until_ms ?? now) };
    }
    if (before?.device !== holder) {
      await nextSeq(t, userId);
    }
    return { held: true, until };
  });
}

/** Lets go of a lease this device holds; another device's lease is left alone. */
export async function releaseLease(db: Db, userId: number, name: string, holder: string): Promise<void> {
  await db.tx(async (t) => {
    const gone = await t.run("DELETE FROM leases WHERE user_id = ? AND name = ? AND device = ?", userId, name, holder);
    if (gone.changes > 0) {
      await nextSeq(t, userId);
    }
  });
}

export function registerLeaseRoutes(app: FastifyInstance): void {
  const auth = { preHandler: [app.authenticate] };

  app.post("/api/leases/:name/acquire", auth, async (request) => {
    const { name } = params.parse(request.params);
    const body = z.object({ device, ttlMs: z.number().finite() }).parse(request.body);
    return acquireLease(app.db, request.user.uid, name, body.device, body.ttlMs, Date.now());
  });

  app.post("/api/leases/:name/release", auth, async (request, reply) => {
    const { name } = params.parse(request.params);
    const body = z.object({ device }).parse(request.body);
    await releaseLease(app.db, request.user.uid, name, body.device);
    return reply.code(204).send();
  });
}
