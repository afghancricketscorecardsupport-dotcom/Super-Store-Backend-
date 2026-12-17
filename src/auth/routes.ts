import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const scrypt = promisify(scryptCallback);
const COOKIE_NAME = "super_store_session";
const SESSION_DAYS = 14;

type Credentials = { email: string; password: string };
type OwnerRow = { id: number; email: string; password_hash: string };
type SessionRow = { id: string; email: string };

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, saltHex, keyHex] = stored.split("$");
  if (algorithm !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = (await scrypt(password, Buffer.from(saltHex, "hex"), expected.length)) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseCredentials(body: unknown): Credentials | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  if (typeof value.email !== "string" || typeof value.password !== "string") return null;
  const email = value.email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (value.password.length < 12 || value.password.length > 256) return null;
  return { email, password: value.password };
}

async function createSession(reply: FastifyReply, owner: OwnerRow): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await pool.query(
    "INSERT INTO owner_sessions(token_hash, expires_at) VALUES ($1, $2)",
    [hashToken(token), expiresAt],
  );
  reply.setCookie(COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    expires: expiresAt,
  });
}

async function getOwner(request: FastifyRequest): Promise<SessionRow | null> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return null;
  const result = await pool.query<SessionRow>(
    `SELECT owner_account.id::text, owner_account.email
       FROM owner_sessions
       JOIN owner_account ON owner_account.id = 1
      WHERE owner_sessions.token_hash = $1
        AND owner_sessions.expires_at > now()`,
    [hashToken(token)],
  );
  return result.rows[0] ?? null;
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  const authLimit = { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } };

  app.post("/api/v1/auth/setup", authLimit, async (request, reply) => {
    const setupSecret = process.env.OWNER_SETUP_SECRET;
    const suppliedSecret = request.headers["x-owner-setup-secret"];
    if (!setupSecret || typeof suppliedSecret !== "string" ||
        Buffer.byteLength(setupSecret) !== Buffer.byteLength(suppliedSecret) ||
        !timingSafeEqual(Buffer.from(setupSecret), Buffer.from(suppliedSecret))) {
      return reply.code(403).send({ error: "setup_not_authorized" });
    }
    const credentials = parseCredentials(request.body);
    if (!credentials) {
      return reply.code(400).send({ error: "invalid_credentials", message: "ایمیل سم او پټنوم لږ تر لږه ۱۲ توري ولري." });
    }
    const passwordHash = await hashPassword(credentials.password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        "INSERT INTO owner_account(id, email, password_hash) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING RETURNING id, email, password_hash",
        [credentials.email, passwordHash],
      );
      if (inserted.rowCount !== 1) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "setup_completed", message: "د مالک حساب مخکې جوړ شوی دی." });
      }
      await client.query("INSERT INTO store_settings(id) VALUES (1) ON CONFLICT (id) DO NOTHING");
      await client.query("COMMIT");
      await createSession(reply, inserted.rows[0] as OwnerRow);
      return reply.code(201).send({ owner: { email: credentials.email } });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/v1/auth/login", authLimit, async (request, reply) => {
    const credentials = parseCredentials(request.body);
    if (!credentials) return reply.code(400).send({ error: "invalid_credentials" });
    const result = await pool.query<OwnerRow>(
      "SELECT id, email, password_hash FROM owner_account WHERE id = 1 AND email = $1",
      [credentials.email],
    );
    const owner = result.rows[0];
    if (!owner || !(await verifyPassword(credentials.password, owner.password_hash))) {
      return reply.code(401).send({ error: "invalid_login", message: "ایمیل یا پټنوم ناسم دی." });
    }
    await createSession(reply, owner);
    return { owner: { email: owner.email } };
  });

  app.get("/api/v1/auth/me", async (request, reply) => {
    const owner = await getOwner(request);
    if (!owner) return reply.code(401).send({ error: "unauthenticated" });
    return { owner: { email: owner.email } };
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    const token = request.cookies[COOKIE_NAME];
    if (token) {
      await pool.query("DELETE FROM owner_sessions WHERE token_hash = $1", [hashToken(token)]);
    }
    reply.clearCookie(COOKIE_NAME, { path: "/" });
    return { success: true };
  });
}
