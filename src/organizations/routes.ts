import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const scrypt = promisify(scryptCallback);
const COOKIE_NAME = "super_store_tenant_session";
const SESSION_DAYS = 14;

type Registration = { organizationName: string; slug: string; email: string; password: string };
type Login = { slug: string; email: string; password: string };
type TenantOwner = { id: string; organization_id: string; email: string; password_hash: string };
type TenantSession = {
  organization_id: string; organization_name: string; slug: string;
  status: string; subscription_status: string; owner_id: string; email: string;
};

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
  if (algorithm !== "scrypt" || !saltHex || !keyHex || !/^[a-f0-9]{32}$/i.test(saltHex) || !/^[a-f0-9]{128}$/i.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = (await scrypt(password, Buffer.from(saltHex, "hex"), expected.length)) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseRegistration(body: unknown): Registration | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  if (typeof value.organization_name !== "string" || typeof value.slug !== "string" ||
      typeof value.email !== "string" || typeof value.password !== "string") return null;
  const organizationName = value.organization_name.trim();
  const slug = value.slug.trim().toLowerCase();
  const email = value.email.trim().toLowerCase();
  if (organizationName.length < 2 || organizationName.length > 160 ||
      !/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(slug) ||
      email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      value.password.length < 12 || value.password.length > 256) return null;
  return { organizationName, slug, email, password: value.password };
}

function parseLogin(body: unknown): Login | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  if (typeof value.slug !== "string" || typeof value.email !== "string" || typeof value.password !== "string") return null;
  const slug = value.slug.trim().toLowerCase();
  const email = value.email.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(slug) ||
      email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      value.password.length < 1 || value.password.length > 256) return null;
  return { slug, email, password: value.password };
}

async function setTenantSession(reply: FastifyReply, owner: TenantOwner): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await pool.query(
    "INSERT INTO organization_sessions(token_hash, organization_id, owner_id, expires_at) VALUES ($1,$2,$3,$4)",
    [hashToken(token), owner.organization_id, owner.id, expiresAt],
  );
  reply.setCookie(COOKIE_NAME, token, {
    path: "/", httpOnly: true, secure: process.env.NODE_ENV === "production",
    sameSite: "strict", expires: expiresAt,
  });
}

async function getTenantSession(request: FastifyRequest): Promise<TenantSession | null> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return null;
  const result = await pool.query<TenantSession>(
    `SELECT o.id AS organization_id, o.name AS organization_name, o.slug,
            o.status, o.subscription_status, a.id AS owner_id, a.email
       FROM organization_sessions s
       JOIN organizations o ON o.id = s.organization_id
       JOIN organization_owners a
         ON a.id = s.owner_id AND a.organization_id = s.organization_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const session = result.rows[0];
  return session?.status === "active" ? session : null;
}

export async function registerOrganizationRoutes(app: FastifyInstance): Promise<void> {
  const authLimit = { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } };

  app.post("/api/v1/organizations/register", authLimit, async (request, reply) => {
    const input = parseRegistration(request.body);
    if (!input) return reply.code(400).send({
      error: "invalid_registration",
      message: "د شرکت نوم، ځانګړی لینک، سم ایمیل او لږ تر لږه ۱۲ توري پټنوم ولیکئ.",
    });

    const passwordHash = await hashPassword(input.password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const organization = await client.query<{ id: string; name: string; slug: string; status: string; subscription_status: string }>(
        `INSERT INTO organizations(name, slug) VALUES ($1,$2)
         RETURNING id, name, slug, status, subscription_status`,
        [input.organizationName, input.slug],
      );
      const owner = await client.query<TenantOwner>(
        `INSERT INTO organization_owners(organization_id, email, password_hash)
         VALUES ($1,$2,$3) RETURNING id, organization_id, email, password_hash`,
        [organization.rows[0].id, input.email, passwordHash],
      );
      await client.query("COMMIT");
      await setTenantSession(reply, owner.rows[0]);
      return reply.code(201).send({
        organization: organization.rows[0],
        owner: { email: owner.rows[0].email },
        session: { expires_in_days: SESSION_DAYS },
      });
    } catch (error) {
      await client.query("ROLLBACK");
      const code = (error as { code?: string }).code;
      if (code === "23505") return reply.code(409).send({ error: "organization_or_owner_already_exists" });
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/v1/organizations/login", authLimit, async (request, reply) => {
    const input = parseLogin(request.body);
    if (!input) return reply.code(400).send({ error: "invalid_credentials" });
    const result = await pool.query<TenantOwner & { organization_status: string }>(
      `SELECT a.id, a.organization_id, a.email, a.password_hash,
              o.status AS organization_status
         FROM organization_owners a
         JOIN organizations o ON o.id = a.organization_id
        WHERE o.slug = $1 AND a.email = $2`,
      [input.slug, input.email],
    );
    const owner = result.rows[0];
    if (!owner || owner.organization_status !== "active" || !(await verifyPassword(input.password, owner.password_hash))) {
      return reply.code(401).send({ error: "invalid_login", message: "د شرکت پېژند، ایمیل یا پټنوم ناسم دی." });
    }
    await setTenantSession(reply, owner);
    return { success: true, organization: { slug: input.slug }, owner: { email: owner.email } };
  });

  app.get("/api/v1/organizations/me", async (request, reply) => {
    const session = await getTenantSession(request);
    if (!session) return reply.code(401).send({ error: "unauthenticated" });
    return {
      organization: {
        id: session.organization_id, name: session.organization_name, slug: session.slug,
        status: session.status, subscription_status: session.subscription_status,
      },
      owner: { id: session.owner_id, email: session.email },
    };
  });

  app.post("/api/v1/organizations/logout", async (request, reply) => {
    const token = request.cookies[COOKIE_NAME];
    if (token && token.length <= 128) {
      await pool.query("DELETE FROM organization_sessions WHERE token_hash = $1", [hashToken(token)]);
    }
    reply.clearCookie(COOKIE_NAME, { path: "/" });
    return { success: true };
  });
}
