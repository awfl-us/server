// One Kubernetes Job, one execution. Do not start the HTTP service or a
// recovery scanner. Arguments and identity come from the persisted record.
import '../../jobs/initFirebaseAdmin.js';
import { Storage } from '@google-cloud/storage';
import { configuredNativeComponents } from '../../storage/nativeMemory.js';
import { NativeGcsReleases } from './gcsReleases.js';
import { createJobsEffectHandlers } from './jobsEffects.js';
import { runNativeMemoryWorkflow } from './memoryWorker.js';
import { createNativeGkeExecutor, nativeJobName } from './gkeExecutor.js';

async function main() {
  const executionId = process.env.AWFL_NATIVE_EXECUTION_ID;
  nativeJobName(executionId);
  const components = await configuredNativeComponents();
  const { store, storage: callbackStorage } = components;
  try {
    const state = await store.get(executionId);
    if (!state || state.executionTransport !== 'gke' || state.executionMode !== 'memory') {
      throw new Error('native GKE worker requires a persisted memory execution');
    }
    const storage = new Storage();
    const releases = new NativeGcsReleases({
      storage, bucket: process.env.AWFL_NATIVE_ARTIFACT_BUCKET,
    });
    const handlers = createJobsEffectHandlers({
      jobsOrigin: process.env.AWFL_NATIVE_JOBS_URL, storage, callbackStorage,
    });
    const asyncScheduler = createNativeGkeExecutor({ store });
    console.info(JSON.stringify({ event: 'awfl_native_gke_started', executionId }));
    await runNativeMemoryWorkflow({
      store, releases, handlers, executionId, userId: state.userId,
      projectId: state.projectId, asyncScheduler,
      leaseMs: 300_000, leaseRenewalMs: 30_000,
      onLeaseLost: error => {
        console.error('Native GKE execution lost ownership:', error?.message || error);
        process.exit(1);
      },
    });
    console.info(JSON.stringify({ event: 'awfl_native_gke_finished', executionId }));
  } finally {
    await components.close();
  }
}
main().then(() => process.exit(0), error => {
  console.error('Native GKE worker failed:', error?.message || error);
  process.exit(1);
});
