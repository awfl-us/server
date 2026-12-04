// Memory-first native executor. The workflow author owns caching/idempotency;
// no implicit per-effect Firestore journal or recovery checkpoint is written.
// The existing Rust JSON continuation protocol is sufficient for this path.
import { randomUUID } from 'node:crypto';
import { runNativeArtifact, buildNativeTrustedGlobals } from './runner.js';
import { createNativeLocalRunner } from './localWorkflows.js';
import { createNativeProgressWriter } from './progressWriter.js';
import { createMemoryDetachedLauncher } from './memoryDetached.js';
import { createNativeAsyncScheduler } from './asyncScheduler.js';

const EXECUTION_LEASE_MS = 30 * 60 * 1000; // Legacy HTTP execution only.
const MAX_TRANSITIONS = 10_000;

// Recover provider-neutral detached roots in the persistent GKE Jobs worker.
// Leases fence concurrent claims. On an expired lease memory-mode workflows
// restart from their original input (explicit cache steps handle idempotency).
const memorySchedulers = new WeakMap();
export function nativeMemoryAsyncSchedulerFor({ store, releases, handlers }) {
  if (!store?.get || !store?.listPendingAsync) {
    throw new Error('memory scheduler requires durable native document Storage');
  }
  let scheduler = memorySchedulers.get(store);
  if (!scheduler) {
    scheduler = createNativeAsyncScheduler({
      store, shouldRecover: state => state.executionMode === 'memory',
      execute: ({ executionId, userId, projectId }) => runNativeMemoryWorkflow({
        store, releases, handlers, executionId, userId, projectId,
        asyncScheduler: scheduler,
      }),
    });
    memorySchedulers.set(store, scheduler);
    scheduler.start();
  }
  return scheduler;
}

export async function runNativeMemoryWorkflow({
  store, releases, handlers, executionId, userId, projectId,
  workerId = 'worker_' + randomUUID().replaceAll('-', ''),
  profiler = null, progressIntervalMs = 1500,
  runArtifact = runNativeArtifact, asyncScheduler = null,
  leaseMs = EXECUTION_LEASE_MS, leaseRenewalMs = null, onLeaseLost = null,
}) {
  if (leaseRenewalMs != null && (!Number.isSafeInteger(leaseRenewalMs) ||
      leaseRenewalMs < 1 || leaseRenewalMs >= leaseMs / 2 ||
      typeof onLeaseLost !== 'function' || typeof store.renew !== 'function')) {
    throw new Error('invalid native memory lease renewal configuration');
  }
  // The claim authenticates the owner and pins the execution in one
  // transaction. A second delivery cannot execute during this live lease.
  const state = await store.claim({ executionId, workerId,
    leaseMs, expectedUserId: userId,
    expectedProjectId: projectId, expectedExecutionMode: 'memory' });
  if (state.completed) return state.result;
  if (state.failed) return { status: 'failed', error: state.error };
  if (state.cancelled) return { status: 'cancelled' };
  if (state.executionMode !== 'memory' || state.status !== 'running' ||
      state.userId !== userId || state.projectId !== projectId ||
      state.protocolVersion !== 2 ||
      !Array.isArray(state.allowedOperations) ||
      (state.parallelVersion === 1) !==
        state.allowedOperations.includes('native.parallel') || !state.workflowName) {
    throw new Error('native memory execution does not match pinned release and owner');
  }

  const epoch = state.epoch;
  let artifact;
  try {
    artifact = await releases.materialize(state.artifactSha256);
    if (artifact.sha256 !== state.artifactSha256) {
      throw new Error('native memory artifact digest mismatch');
    }
  } catch (error) {
    await artifact?.cleanup?.();
    const failure = { message: 'native artifact unavailable', code: null };
    await store.fail({ executionId, workerId, epoch, error: failure, effectCount: 0 });
    return { status: 'failed', error: failure };
  }
  const identity = Object.freeze({ userId, projectId });
  const globals = state.trustedGlobalsVersion === 1
    ? buildNativeTrustedGlobals({ state, executionId }) : null;
  const writer = createNativeProgressWriter(
    progress => store.updateMemoryProgress({ executionId, workerId, epoch, progress }),
    { intervalMs: progressIntervalMs });

  // Finite Kubernetes workers may run indefinitely. Renew the lease even
  // when blocked in a long callback or effect. A lost lease must terminate
  // the process rather than allow unfenced effects to continue.
  let renewal = null;
  let heartbeat = null;
  if (leaseRenewalMs != null) {
    heartbeat = setInterval(() => {
      if (renewal) return;
      renewal = Promise.resolve().then(() => store.renew({
        executionId, workerId, epoch, leaseMs,
      })).catch(error => onLeaseLost(error)).finally(() => { renewal = null; });
    }, leaseRenewalMs);
    heartbeat.unref?.();
  }
  const stopHeartbeat = async () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    if (renewal) await renewal;
  };
  let terminalCommitStarted = false;
  let closed = false;
  const close = async () => {
    if (!closed) { closed = true; await writer.close(); }
  };
  // Non-detached tests and fixtures need only materialize(); resolve the
  // durable child launcher on demand if a workflow actually detaches.
  let detachedLauncher;
  const runner = createNativeLocalRunner({
    releases, handlers, rootExecutionId: executionId, identity, profiler,
    runArtifact, onProgress: progress => writer.publish(progress),
    runDetached: request => {
      detachedLauncher ||= createMemoryDetachedLauncher({
        store, releases, handlers, executionId, userId, projectId,
        asyncScheduler: asyncScheduler ||
          nativeMemoryAsyncSchedulerFor({ store, releases, handlers }),
      });
      return detachedLauncher(request);
    },
  });
  try {
    const result = await runner.run({
      workflowName: state.workflowName,
      release: { sha256: state.artifactSha256,
        allowedOperations: state.allowedOperations,
        ...(state.parallelVersion === 1 && { parallelVersion: 1 }),
        ...(state.streamIpcVersion === 1 && { streamIpcVersion: 1 }) },
      artifact, input: state.input, executionId, globals,
    });
    await close(); // Drain any pending snapshot before terminal commit.
    await stopHeartbeat();
    terminalCommitStarted = true;
    await store.complete({ executionId, workerId, epoch,
      result, effectCount: runner.effectCount });
    return result;
  } catch (error) {
    await close();
    await stopHeartbeat();
    if (terminalCommitStarted) throw error;
    const failure = error?.nativeError || {
      message: String(error?.message || 'native execution failed').slice(0, 256),
      code: null,
    };
    // An actual workflow failure is terminal; retrying uncached side effects
    // automatically would defeat the explicit-cache contract.
    await store.fail({ executionId, workerId, epoch,
      error: failure, effectCount: runner.effectCount });
    return { status: 'failed', error: failure };
  } finally {
    await stopHeartbeat();
    await close();
    await runner.close();
    await artifact.cleanup();
  }
}
