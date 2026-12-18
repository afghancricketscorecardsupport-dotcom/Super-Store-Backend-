import {
  provisioningIdempotencyKey,
  summarizeProvisioningJob,
} from "../domain/provisioning.mjs";

const SAFE_CODES = new Set([
  "PROVIDER_UNAVAILABLE",
  "QUOTA_EXCEEDED",
  "INVALID_CONFIGURATION",
  "MIGRATION_FAILED",
  "HEALTH_CHECK_FAILED",
  "UNKNOWN",
]);

function safeErrorCode(error, fallback = "UNKNOWN") {
  return SAFE_CODES.has(error?.code) ? error.code : fallback;
}

function assertDependency(value, name) {
  if (!value) throw new TypeError(`Missing provisioning dependency: ${name}`);
}

/**
 * Executes one provision job using injected ports. No provider SDK, SQL client,
 * credentials, or environment variables are accessed in this module.
 *
 * Required ports:
 * - repository: getInfrastructure, setCompanyState, saveInfrastructure,
 *   completeJob, failJob
 * - database: createDedicatedDatabase({companyId,idempotencyKey})
 * - secrets: storeDatabaseCredential({companyId,credential})
 * - backend: createDedicatedBackend({companyId,idempotencyKey,databaseSecretRef}),
 *   deploy({serviceRef,release}), checkHealth({url})
 * - migrations: apply({databaseSecretRef,release})
 *
 * Provider implementations must use idempotencyKey as the provider's own
 * idempotency token (or reconcile by immutable tags before creating resources).
 */
export async function runProvisioningJob(job, deps, options = {}) {
  for (const name of ["repository", "database", "secrets", "backend", "migrations"]) {
    assertDependency(deps?.[name], name);
  }
  for (const method of ["getInfrastructure", "setCompanyState", "saveInfrastructure", "completeJob", "failJob"]) {
    assertDependency(deps.repository?.[method], `repository.${method}`);
  }
  for (const method of ["createDedicatedDatabase"]) assertDependency(deps.database?.[method], `database.${method}`);
  for (const method of ["storeDatabaseCredential"]) assertDependency(deps.secrets?.[method], `secrets.${method}`);
  for (const method of ["createDedicatedBackend", "deploy", "checkHealth"]) assertDependency(deps.backend?.[method], `backend.${method}`);
  for (const method of ["apply"]) assertDependency(deps.migrations?.[method], `migrations.${method}`);

  if (!job || job.operation !== "provision" || !job.id || !job.companyId || !job.operationId) {
    throw new TypeError("A provision job with id, companyId, and operationId is required");
  }

  const idempotencyKey = provisioningIdempotencyKey(job.companyId, job.operationId);
  const release = options.release;
  if (typeof release !== "string" || !release.trim()) {
    throw new TypeError("A pinned release identifier is required");
  }

  let stage = "provisioning_database";
  try {
    await deps.repository.setCompanyState(job.companyId, stage);
    let infra = await deps.repository.getInfrastructure(job.companyId) ?? {};

    if (!infra.databaseInstanceRef || !infra.databaseSecretRef) {
      const database = await deps.database.createDedicatedDatabase({
        companyId: job.companyId,
        idempotencyKey: `${idempotencyKey}:database`,
      });
      if (!database?.instanceRef || !database?.credential) {
        const error = new Error("Database provider returned incomplete resource metadata");
        error.code = "PROVIDER_UNAVAILABLE";
        throw error;
      }
      const databaseSecretRef = await deps.secrets.storeDatabaseCredential({
        companyId: job.companyId,
        credential: database.credential,
      });
      if (typeof databaseSecretRef !== "string" || !databaseSecretRef) {
        const error = new Error("Secret manager did not return a secret reference");
        error.code = "PROVIDER_UNAVAILABLE";
        throw error;
      }
      infra = {
        ...infra,
        databaseProvider: database.provider,
        databaseInstanceRef: database.instanceRef,
        databaseName: database.databaseName,
        databaseSecretRef,
      };
      await deps.repository.saveInfrastructure(job.companyId, infra);
    }

    stage = "provisioning_backend";
    await deps.repository.setCompanyState(job.companyId, stage);
    if (!infra.backendServiceRef || !infra.backendPublicUrl) {
      const backend = await deps.backend.createDedicatedBackend({
        companyId: job.companyId,
        idempotencyKey: `${idempotencyKey}:backend`,
        databaseSecretRef: infra.databaseSecretRef,
      });
      if (!backend?.serviceRef || !backend?.url) {
        const error = new Error("Backend provider returned incomplete resource metadata");
        error.code = "PROVIDER_UNAVAILABLE";
        throw error;
      }
      infra = {
        ...infra,
        backendProvider: backend.provider,
        backendServiceRef: backend.serviceRef,
        backendPublicUrl: backend.url,
      };
      await deps.repository.saveInfrastructure(job.companyId, infra);
    }

    stage = "migrating";
    await deps.repository.setCompanyState(job.companyId, stage);
    await deps.backend.deploy({ serviceRef: infra.backendServiceRef, release });
    await deps.migrations.apply({ databaseSecretRef: infra.databaseSecretRef, release });

    stage = "verifying";
    await deps.repository.setCompanyState(job.companyId, stage);
    const health = await deps.backend.checkHealth({ url: infra.backendPublicUrl });
    if (health?.status !== "ready" || health?.database !== "available") {
      const error = new Error("Company backend health verification failed");
      error.code = "HEALTH_CHECK_FAILED";
      throw error;
    }

    await deps.repository.saveInfrastructure(job.companyId, {
      ...infra,
      deploymentStatus: "ready",
      schemaVersion: release,
      lastHealthCheckAt: new Date().toISOString(),
      lastErrorCode: null,
    });
    await deps.repository.setCompanyState(job.companyId, "active");
    await deps.repository.completeJob(job.id);
    return Object.freeze({
      job: summarizeProvisioningJob({ ...job, status: "succeeded" }),
      companyState: "active",
      apiUrl: infra.backendPublicUrl,
    });
  } catch (error) {
    const errorCode = safeErrorCode(error, stage === "migrating" ? "MIGRATION_FAILED" : "UNKNOWN");
    const retryable = error?.retryable !== false && errorCode !== "INVALID_CONFIGURATION";
    await deps.repository.setCompanyState(job.companyId, retryable ? "retryable_failed" : "failed");
    await deps.repository.failJob(job.id, {
      retryable,
      errorCode,
    });
    return Object.freeze({
      job: summarizeProvisioningJob({
        ...job,
        status: retryable ? "retryable_failed" : "failed",
        errorCode,
      }),
      companyState: retryable ? "retryable_failed" : "failed",
      apiUrl: null,
    });
  }
}
