import test from "node:test";
import assert from "node:assert/strict";
import {
  transitionCompany,
  transitionJob,
  provisioningIdempotencyKey,
  summarizeProvisioningJob,
  ProvisioningStateError,
} from "./provisioning.mjs";

test("company can only activate after verification", () => {
  assert.equal(transitionCompany("verifying", "active"), "active");
  assert.throws(() => transitionCompany("pending", "active"), ProvisioningStateError);
});

test("company retry resumes only at an explicit provisioning stage", () => {
  assert.equal(transitionCompany("retryable_failed", "provisioning_backend"), "provisioning_backend");
  assert.throws(() => transitionCompany("retryable_failed", "active"), ProvisioningStateError);
});

test("terminal job states cannot be reopened", () => {
  assert.equal(transitionJob("running", "succeeded"), "succeeded");
  assert.throws(() => transitionJob("succeeded", "running"), ProvisioningStateError);
});

test("idempotency key is stable and validates identifiers", () => {
  assert.equal(
    provisioningIdempotencyKey("co-123", "op-456"),
    provisioningIdempotencyKey("co-123", "op-456"),
  );
  assert.throws(() => provisioningIdempotencyKey("", "op-456"), ProvisioningStateError);
});

test("public job summary excludes arbitrary provider error text", () => {
  const summary = summarizeProvisioningJob({
    id: "job-1",
    companyId: "co-1",
    status: "retryable_failed",
    attempts: 2,
    errorCode: "password=do-not-leak",
    providerMessage: "secret connection string",
  });
  assert.equal(summary.errorCode, null);
  assert.equal("providerMessage" in summary, false);
});
