import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";

/**
 * Secrets: small items an account keeps apart from its settings, such as
 * the password of a mailbox its devices fetch.
 *
 * Each one is sealed on the client with the account's key; the server
 * stores it under a name, stamps it with its own clock and can read none
 * of it. A write pokes no device: a device reads an item when it needs
 * it. The stamp of a name always moves forward, also when the clock stands
 * still, so a device can tell a newer item from the one it holds.
 */

/** The longest sealed item, in characters. */
export const SECRET_BLOB_MAX = 4096;
/** How many items one account may hold. */
export const SECRETS_MAX = 16;

const NAME = /^[a-z0-9-]{8,64}$/;
const params = z.object({ name: z.string().regex(NAME) });

/**
 * Stores an item, or writes over the one of that name. Answers "full"
 * for a new name when the account holds `SECRETS_MAX` already.
 */
export async function putSecret(
  db: Db,
  userId: number,
  name: string,
  blob: string,
  now: number,
): Promise<{ updatedAt: number } | "full"> {
  return db.tx(async (t) => {
    const before = await t.get<{ updated_ms: number }>(
      "SELECT updated_ms FROM secrets WHERE user_id = ? AND name = ?",
      userId,
      name,
    );
    if (!before) {
      const held = await t.get<{ n: number }>("SELECT COUNT(*) AS n FROM secrets WHERE user_id = ?", userId);
      if (Number(held?.n ?? 0) >= SECRETS_MAX) {
        return "full";
      }
    }
    const updatedAt = before ? Math.max(now, Number(before.updated_ms) + 1) : now;
    await t.run(
      `INSERT INTO secrets (user_id, name, blob, updated_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET blob = excluded.blob, updated_ms = excluded.updated_ms`,
      userId,
      name,
      blob,
      updatedAt,
    );
    return { updatedAt };
  });
}

export function registerSecretRoutes(app: FastifyInstance): void {
  const auth = { preHandler: [app.authenticate] };

  app.get("/api/secrets", auth, async (request) => {
    const rows = await app.db.all<{ name: string; updated_ms: number }>(
      "SELECT name, updated_ms FROM secrets WHERE user_id = ? ORDER BY name",
      request.user.uid,
    );
    return { items: rows.map((row) => ({ name: row.name, updatedAt: Number(row.updated_ms) })) };
  });

  app.get("/api/secrets/:name", auth, async (request) => {
    const { name } = params.parse(request.params);
    const row = await app.db.get<{ blob: string; updated_ms: number }>(
      "SELECT blob, updated_ms FROM secrets WHERE user_id = ? AND name = ?",
      request.user.uid,
      name,
    );
    return { blob: row?.blob ?? null, updatedAt: Number(row?.updated_ms ?? 0) };
  });

  app.put("/api/secrets/:name", auth, async (request, reply) => {
    const { name } = params.parse(request.params);
    const body = z.object({ blob: z.string().min(1).max(SECRET_BLOB_MAX) }).parse(request.body);
    const stored = await putSecret(app.db, request.user.uid, name, body.blob, Date.now());
    if (stored === "full") {
      return reply.code(409).send({ error: `an account holds at most ${SECRETS_MAX} secrets` });
    }
    return stored;
  });

  app.delete("/api/secrets/:name", auth, async (request) => {
    const { name } = params.parse(request.params);
    const gone = await app.db.run("DELETE FROM secrets WHERE user_id = ? AND name = ?", request.user.uid, name);
    return { deleted: gone.changes > 0 };
  });
}
