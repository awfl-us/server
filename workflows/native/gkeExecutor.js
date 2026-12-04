// Finite native execution Jobs. The persisted execution is authoritative;
// Kubernetes is a transport, not a second workflow state machine.
import { runK8sJob, readK8sJob } from '../../jobs/producer/gke.js';

const ID = /^native_[a-f0-9]{32}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const IMAGE = /^[a-z0-9.-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+:[a-f0-9]{40}$/;
// Only trusted server configuration is passed to the pod. No user arguments,
// API keys, or Cloud Run environment dump.
const CONFIG = [
  'GCP_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'WORKFLOWS_LOCATION', 'WORKFLOW_ENV',
  'WORKFLOWS_BASE_URL', 'AWFL_NATIVE_JOBS_URL', 'AWFL_NATIVE_ARTIFACT_BUCKET',
  'AWFL_DOCUMENT_STORAGE_BACKEND', 'AWFL_NATIVE_DOCUMENT_STORE_ENABLED',
  'AWFL_NATIVE_MEMORY_EXECUTION_ENABLED', 'AWFL_NATIVE_EXECUTION_ENABLED',
  'AWFL_CLOUD_SQL_INSTANCE', 'AWFL_POSTGRES_DB', 'AWFL_POSTGRES_IAM_USER',
  'AWFL_FIRESTORE_TRACE_ENABLED', 'AWFL_FIRESTORE_TRACE_SAMPLE_RATE',
];
export function nativeGkeEnabled(env = process.env) {
  return env.AWFL_NATIVE_GKE_EXECUTION_ENABLED === '1';
}
export function nativeJobName(executionId) {
  if (!ID.test(executionId || '')) throw new Error('invalid native execution ID');
  return executionId.replace('_', '-');
}
export function createNativeGkeExecutor({
  store, env = process.env, createJob = runK8sJob, readJob = readK8sJob,
} = {}) {
  const namespace = env.AWFL_NATIVE_GKE_NAMESPACE || 'awfl';
  const image = env.AWFL_NATIVE_GKE_IMAGE;
  if (!store?.get || !IMAGE.test(image || '') || !/^[a-z0-9-]+$/.test(namespace) ||
      env.AWFL_NATIVE_DOCUMENT_STORE_ENABLED !== '1' ||
      env.AWFL_NATIVE_MEMORY_EXECUTION_ENABLED !== '1') {
    throw new Error('native GKE requires immutable image and provider-neutral memory store');
  }
  const serviceAccountName = 'native-jobs';
  const options = executionId => ({ namespace, jobName: nativeJobName(executionId) });
  function isExpected(job, executionId) {
    const spec = job?.spec?.template?.spec;
    const container = spec?.containers?.find(c => c.name === 'native');
    return job?.metadata?.name === nativeJobName(executionId) &&
      job.metadata.labels?.['app.kubernetes.io/name'] === 'awfl-native-execution' &&
      spec?.serviceAccountName === serviceAccountName &&
      container?.env?.some(e => e.name === 'AWFL_NATIVE_EXECUTION_ID' && e.value === executionId);
  }
  return {
    transport: 'gke',
    async enqueue({ executionId, userId, projectId }) {
      const jobName = nativeJobName(executionId);
      const state = await store.get(executionId);
      if (!state || state.userId !== userId || state.projectId !== projectId ||
          state.executionMode !== 'memory' || state.executionTransport !== 'gke') {
        throw new Error('native GKE execution scope or transport mismatch');
      }
      if (TERMINAL.has(state.status)) return;
      // An existing running execution is never started from scratch. The
      // deterministic Job name handles duplicate ready-state deliveries.
      const envPairs = CONFIG.filter(k => env[k] !== undefined)
        .map(name => ({ name, value: env[name] }));
      for (const [name, value] of Object.entries({
        NODE_ENV: 'production', AWFL_NATIVE_EXECUTION_ID: executionId,
        AWFL_NATIVE_GKE_EXECUTION_ENABLED: '1', AWFL_NATIVE_GKE_NAMESPACE: namespace,
        AWFL_NATIVE_GKE_IMAGE: image, AWFL_NATIVE_DETACHED_GKE_ENABLED: '1',
        AWFL_POSTGRES_POOL_SIZE: '1', ALLOW_SKIP_AUTH: '0',
      })) envPairs.push({ name, value });
      let createStatus;
      if (state.status === 'ready') {
        const created = await createJob({
          namespace, jobName, image, serviceAccountName, envPairs,
          containerName: 'native', command: ['node'],
          args: ['workflows/native/gkeWorker.js'],
          ttlSecondsAfterFinished: 300, backoffLimit: 0,
          labels: { 'app.kubernetes.io/name': 'awfl-native-execution' },
          resources: { requests: { cpu: '1000m', memory: '2Gi', 'ephemeral-storage': '1Gi' },
            limits: { cpu: '2000m', memory: '4Gi', 'ephemeral-storage': '1Gi' } },
        });
        if (created.ok) return;
        createStatus = created.status;
      }
      // Resolve 409 and ambiguous network failures by inspecting the existing
      // Job, rather than accepting an unrelated Job or blindly retrying.
      const existing = await readJob(options(executionId));
      if (existing.ok && isExpected(existing.data, executionId) &&
          !existing.data.metadata.deletionTimestamp) return;
      // A definitive rejection plus a confirmed absent Job can be recorded
      // immediately. Ambiguous transport failure is reconciled on status reads.
      if (existing.status === 404 && [400, 401, 403, 422].includes(createStatus) && state.status === 'ready' && state.epoch === 0) {
        await store.failGkeExecution({ executionId, userId, projectId,
          expectedEpoch: 0, error: { code: 'GKE_LAUNCH_FAILED', message: 'Native Job was not created' } });
      }
      throw new Error('native Kubernetes Job creation could not be confirmed');
    },
    async reconcile(state) {
      if (!state || state.executionTransport !== 'gke' || TERMINAL.has(state.status)) return state;
      const job = await readJob(options(state.executionId));
      const terminal = job.ok && isExpected(job.data, state.executionId) &&
        job.data.status?.conditions?.some(c => c.status === 'True' && ['Failed', 'Complete'].includes(c.type));
      // Never infer a failed execution from transient Kubernetes API errors.
      // A missing Job is only conclusive after launch grace and lease expiry.
      const missing = job.status === 404 && Date.now() - state.createdAt > 120_000 &&
        (!state.owner || state.leaseUntil <= Date.now());
      if (terminal || missing) {
        return await store.failGkeExecution({
          executionId: state.executionId, userId: state.userId, projectId: state.projectId,
          expectedEpoch: state.epoch,
          error: { code: 'GKE_EXECUTION_LOST', message: 'Native Job ended without a terminal workflow result' },
        });
      }
      return state;
    },
  };
}
