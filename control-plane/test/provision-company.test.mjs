import test from "node:test";
import assert from "node:assert/strict";
import { runProvisioningJob } from "../src/workers/provision-company.mjs";

function makeDeps(overrides = {}) {
  const calls = [];
  const infra = {};
  const repository = {
    async getInfrastructure() { calls.push("getInfrastructure"); return { ...infra }; },
    async setCompanyState(_id, state) { calls.push(`state:${state}`); },
    async saveInfrastructure(_id, value) { Object.assign(infra, value); calls.push("saveInfrastructure"); },
    async completeJob() { calls.push("completeJob"); },
    async failJob(_id, details) { calls.push(`failJob:${details.errorCode}`); },
  };
  const database = {
    async createDedicatedDatabase() {
      calls.push("createDatabase");
      return { provider: "test", instanceRef: "db-1", databaseName: "company_1", credential: "secret-value" };
    },
  };
  const secrets = {
    async storeDatabaseCredential({ credential }) {
      assert.equal(credential, "secret-value");
      calls.push("storeSecret");
      return "secret-ref-1";
    },
  };
  const backend = {
    async createDedicatedBackend({ databaseSecretRef }) {
      assert.equal(databaseSecretRef, "secret-ref-1");
      calls.push("createBackend");
      return { provider: "test", serviceRef: "service-1", url: "https://company.example.test" };
    },
    async deploy() { calls.push("deploy"); },
    async checkHealth() { calls.push("health"); return { status: "ready", database: "available" }; },
  };
  const migrations = { async apply() { calls.push("migrate"); } };
  return {
    calls,
    deps: {
      repository, database, secrets, backend, migrations,
      ...overrides,
    },
  };
}

const job = { id: "job-1", companyId: "company-1", operationId: "op-1", operation: "provision", status: "running" };

test("provisions database and backend, migrates, verifies, then activates", async () => {
  const { deps, calls } = makeDeps();
  const result = await runProvisioningJob(job, deps, { release: "release-sha-123" });
  assert.equal(result.companyState, "active");
  assert.equal(result.apiUrl, "https://company.example.test");
  assert.ok(calls.indexOf("createDatabase") < calls.indexOf("createBackend"));
  assert.ok(calls.indexOf("migrate") < calls.indexOf("health"));
  assert.equal(calls.at(-1), "completeJob");
});

test("does not activate a company when health check fails", async () => {
  const { deps, calls } = makeDeps();
  deps.backend.checkHealth = async () => ({ status: "not_ready", database: "unavailable" });
  const result = await runProvisioningJob(job, deps, { release: "release-sha-123" });
  assert.equal(result.companyState, "retryable_failed");
  assert.equal(result.apiUrl, null);
  assert.ok(calls.includes("failJob:HEALTH_CHECK_FAILED"));
  assert.ok(!calls.includes("completeJob"));
});

test("provider error text is not returned or persisted as an error code", async () => {
  const { deps, calls } = makeDeps();
  deps.database.createDedicatedDatabase = async () => {
    const error = new Error("postgres://user:password@host/database");
    error.code = "SENSITIVE_PROVIDER_DETAIL";
    throw error;
  };
  const result = await runProvisioningJob(job, deps, { release: "release-sha-123" });
  assert.equal(result.job.errorCode, "UNKNOWN");
  assert.ok(calls.includes("failJob:UNKNOWN"));
  assert.equal(JSON.stringify(result).includes("password"), false);
});

test("requires a pinned release identifier", async () => {
  const { deps } = makeDeps();
  await assert.rejects(() => runProvisioningJob(job, deps), /pinned release identifier/);
});
