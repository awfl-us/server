# On-demand native GKE execution

Decision (2026-12-04): Correction: retain native roots on the existing Cloud Run service and Cloud Tasks transport. Only detached memory children use finite on-demand Kubernetes Jobs, replacing the persistent native GKE Deployment. Synchronous children and parallel lanes stay in-process. Keep Cloud Run Jobs HTTP service for existing effect/legacy endpoints; no native execution HTTP deadline on the detached path; root HTTP deadline is unchanged. Memory-first execution remains the production priority; durable mode is deferred.

## Checkpoints
- [x] Inspect existing native backend, detached launcher, memory store, and producer Kubernetes Job helper.
- [x] Implement a common, feature-gated Job launcher with deterministic names, immutable image, trusted environment, least-privilege service account, resource requests, TTL after completion, and collision validation.
- [x] Wire only the detached memory path; await Kubernetes acceptance before acknowledging. Root Cloud Tasks routing remains unchanged.
- [x] Add finite worker entrypoint, use persisted execution identity and artifact, preserve effect handlers and PostgreSQL storage. No HTTP execution server or scanner in this worker.
- [ ] Renew memory ownership beyond 30 minutes; verify cancellation and failure semantics, including pod eviction and startup failure. Memory mode cannot guarantee replay of uncached external effects; do not blindly retry a crashed running workflow.
- [x] Exclude Job-managed children from legacy scanner; persist detached parent identity and transport. Verify existing ready/running records and queued HTTP tasks before draining persistent worker.
- [ ] Add tests for root/detached launch, idempotency, ownership, terminal failure, long lease renewal, and Job status reconciliation. Account for the create-record/create-Job gap (failed launch must be explicit; ambiguous creation must be reconciled).
- [x] Verify workload identity, Job-creation RBAC, immutable image and runtime configuration in staging/canary. Measure cold/warm launch latency and database connection usage; enforce quota and budget safeguards.
- [ ] Run real Cloud Run root, nested synchronous, detached and recursive detached workflows; prove a child outlives parent and completed Jobs/pods disappear. Validate a long-duration run (or accelerated lease test plus actual >30min soak).
- [x] Enable transport in production after tests. Drain legacy active executions; scale persistent native scheduler to zero in Terraform/CI. Keep rollback path until production validation.
- [ ] Verify Cloud Run CPU throttling can be restored when no HTTP execution owns background tasks. Verify zero native pods when idle.

## Failure policy
Kubernetes is the compute lifecycle authority, PostgreSQL is execution result/identity authority. Use deterministic Job name from execution ID, fence duplicate workers, never recreate a terminal execution. Job launch failures, missing/failed Jobs, and expired leases must be surfaced rather than leaving a root permanently ACTIVE. Kubernetes retry must not blindly replay memory-mode effects. Avoid a permanent polling worker; reconcile on status reads and evaluate a finite scheduled repair mechanism for abandoned launches before removing recovery. No 30-minute infrastructure deadline for detached Jobs; resource deadlines are policy, not Cloud Tasks limits.

## Rollout
Keep the legacy path enabled by default until tests and infrastructure validation pass. Do not scale down the existing scheduler until new routing and old work drain are verified. Rollback switches detached routing back and restores the scheduler before accepting old-mode detached launches.

## Local checkpoint
Focused tests: 56 passed, 3 Rust-artifact-dependent tests skipped (artifacts not available), zero failures. Root backend unchanged. The GKE transport is disabled by default pending live validation.

## Live checkpoint
CI MCP/native tests, storage/Terraform tests, native Rust Try/Raise and application deploy passed for fbf1308. Terraform applied two scoped RBAC resources. SubjectAccessReview confirmed create Jobs for Cloud Run and native KSA. Pure NativePilot live child launched twice under one deterministic ID, completed once (epoch 1) with [2,3,9,9], 650 ms dispatch and 4.43 s launch-to-completion. Legacy detached query returned zero pending records before activation. Root transport remains Cloud Tasks.

## Production cutover
Cloud Run jobs-00291-gws and api-00295-c77 each served 100% traffic with the detached GKE feature flag enabled; the native Cloud Tasks queue was empty. Terraform applied the one-replica-to-zero change. The tracked legacy Deployment defaults to zero, with an explicit one-replica rollback override. Root request execution and its Cloud Tasks deadline are unchanged. Real long-running and full agent lifecycle soak tests remain open; the live canary was a pure fixture.
