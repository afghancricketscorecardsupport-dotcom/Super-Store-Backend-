/**
 * Pure provisioning state machine for the platform control plane.
 *
 * This module deliberately has no provider SDK, database connection, or secret
 * access. A worker must persist transitions transactionally and use provider
 * idempotency keys before performing external side effects.
 */

export const COMPANY_STATES = Object.freeze([
  "pending",
  "provisioning_database",
  "provisioning_backend",
  "migrating",
  "verifying",
  "active",
  "retryable_failed",
  "failed",
  "cancelled",
]);

export const JOB_STATES = Object.freeze([
  "queued",
  "running",
  "retryable_failed",
  "succeeded",
  "failed",
  "cancelled",
]);

const COMPANY_TRANSITIONS = Object.freeze({
  pending: ["provisioning_database", "cancelled"],
  provisioning_database: ["provisioning_backend", "retryable_failed", "failed", "cancelled"],
  provisioning_backend: ["migrating", "retryable_failed", "failed", "cancelled"],
  migrating: ["verifying", "retryable_failed", "failed", "cancelled"],
  verifying: ["active", "retryable_failed", "failed", "cancelled"],
  retryable_failed: ["provisioning_database", "provisioning_backend", "migrating", "verifying", "failed", "cancelled"],
  active: [],
  failed: [],
  cancelled: [],
});

const JOB_TRANSITIONS = Object.freeze({
  queued: ["running", "cancelled"],
  running: ["retryable_failed", "succeeded", "failed", "cancelled"],
  retryable_failed: ["running", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
});

export class ProvisioningStateError extends Error {
  constructor(message, code = "INVALID_STATE_TRANSITION") {
    super(message);
    this.name = "ProvisioningStateError";
    this.code = code;
  }
}

function assertKnownState(state, allowed, label) {
  if (!allowed.includes(state)) {
    throw new ProvisioningStateError(`Unknown ${label} state: ${String(state)}`);
  }
}

export function transitionCompany(currentState, nextState) {
  assertKnownState(currentState, COMPANY_STATES, "company");
  assertKnownState(nextState, COMPANY_STATES, "company");
  if (!COMPANY_TRANSITIONS[currentState].includes(nextState)) {
    throw new ProvisioningStateError(`Company cannot move from ${currentState} to ${nextState}`);
  }
  return nextState;
}

export function transitionJob(currentState, nextState) {
  assertKnownState(currentState, JOB_STATES, "job");
  assertKnownState(nextState, JOB_STATES, "job");
  if (!JOB_TRANSITIONS[currentState].includes(nextState)) {
    throw new ProvisioningStateError(`Job cannot move from ${currentState} to ${nextState}`);
  }
  return nextState;
}

/**
 * Stable idempotency key for a single company provisioning operation.
 * The caller supplies a durable operation UUID; never generate a new UUID on retry.
 */
export function provisioningIdempotencyKey(companyId, operationId) {
  if (typeof companyId !== "string" || !companyId.trim()) {
    throw new ProvisioningStateError("companyId is required", "INVALID_INPUT");
  }
  if (typeof operationId !== "string" || !operationId.trim()) {
    throw new ProvisioningStateError("operationId is required", "INVALID_INPUT");
  }
  return `company-provision:${companyId.trim()}:${operationId.trim()}`;
}

/**
 * Build a safe public job summary. Provider errors and secret values must never
 * be copied into this object; persist only a bounded, allow-listed error code.
 */
export function summarizeProvisioningJob(job) {
  if (!job || typeof job !== "object") {
    throw new ProvisioningStateError("job is required", "INVALID_INPUT");
  }
  const allowedErrorCodes = new Set([
    "PROVIDER_UNAVAILABLE",
    "QUOTA_EXCEEDED",
    "INVALID_CONFIGURATION",
    "MIGRATION_FAILED",
    "HEALTH_CHECK_FAILED",
    "UNKNOWN",
  ]);
  const errorCode = allowedErrorCodes.has(job.errorCode) ? job.errorCode : null;
  return Object.freeze({
    id: String(job.id ?? ""),
    companyId: String(job.companyId ?? ""),
    status: JOB_STATES.includes(job.status) ? job.status : "queued",
    attempts: Number.isInteger(job.attempts) && job.attempts >= 0 ? job.attempts : 0,
    errorCode,
  });
}
