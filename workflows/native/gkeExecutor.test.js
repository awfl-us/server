import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNativeGkeExecutor, nativeJobName } from './gkeExecutor.js';
import { createMemoryDetachedLauncher } from './memoryDetached.js';
import { createNativeAsyncScheduler } from './asyncScheduler.js';

const id = 'native_' + 'a'.repeat(32);
const owner = { userId: 'owner', projectId: 'project' };
const env = {
  AWFL_NATIVE_GKE_IMAGE: 'us-central1-docker.pkg.dev/awfl-us/app/api:' + 'a'.repeat(40),
  AWFL_NATIVE_DOCUMENT_STORE_ENABLED: '1',
  AWFL_NATIVE_MEMORY_EXECUTION_ENABLED: '1',
  GCP_PROJECT: 'awfl-us', AWFL_POSTGRES_POOL_SIZE: '3', SECRET: 'do-not-copy',
};
function fixture({ createStatus = 200, readStatus = 200, job, state = {} } = {}) {
  const saved = { executionId: id, ...owner, status: 'ready', executionMode: 'memory',
    executionTransport: 'gke', epoch: 0, createdAt: Date.now(), ...state };
  const calls = [], failures = [];
  const defaultJob = { metadata: { name: nativeJobName(id),
    labels: { 'app.kubernetes.io/name': 'awfl-native-execution' } },
    spec: { template: { spec: { serviceAccountName: 'native-jobs', containers: [{
      name: 'native', env: [{name: 'AWFL_NATIVE_EXECUTION_ID', value: id}],
    }] } } } };
  const store = { get: async () => saved,
    failGkeExecution: async request => {
      failures.push(request); return { ...saved, status: 'failed', error: request.error };
    },
  };
  return { saved, calls, failures, executor: createNativeGkeExecutor({
    env, store, createJob: async args => {
      calls.push(args); return { ok: createStatus === 200, status: createStatus };
    }, readJob: async () => ({ ok: readStatus === 200, status: readStatus, data: job || defaultJob }),
  }) };
}
test('finite Job uses immutable image, only trusted env, no HTTP execution deadline or blind retries', async () => {
  const f = fixture();
  await f.executor.enqueue({ executionId: id, ...owner });
  const j = f.calls[0];
  assert.equal(j.jobName, nativeJobName(id));
  assert.equal(j.image, env.AWFL_NATIVE_GKE_IMAGE);
  assert.equal(j.backoffLimit, 0);
  assert.equal(j.ttlSecondsAfterFinished, 300);
  assert.equal(j.activeDeadlineSeconds, undefined);
  assert.deepEqual(j.command, ['node']);
  assert.equal(j.envPairs.find(e => e.name === 'AWFL_POSTGRES_POOL_SIZE').value, '1');
  assert.ok(!j.envPairs.some(e => e.name === 'SECRET'));
});
test('duplicate Job accepts only validated existing execution identity', async () => {
  const f = fixture({createStatus:409});
  await f.executor.enqueue({executionId:id,...owner});
  const bad = fixture({createStatus:409,job:{metadata:{name:nativeJobName(id)}}});
  await assert.rejects(bad.executor.enqueue({executionId:id,...owner}), /could not be confirmed/);
});
test('wrong owner and terminal records never launch', async () => {
  const f = fixture();
  await assert.rejects(f.executor.enqueue({executionId:id,...owner,userId:'other'}), /scope/);
  assert.equal(f.calls.length,0);
  const terminal = fixture({state:{status:'completed'}});
  await terminal.executor.enqueue({executionId:id,...owner});
  assert.equal(terminal.calls.length,0);
});
test('definitive create rejection fails the persisted record; ambiguous failure is not assumed', async () => {
  const f = fixture({createStatus:403,readStatus:404});
  await assert.rejects(f.executor.enqueue({executionId:id,...owner}), /could not be confirmed/);
  assert.equal(f.failures[0].error.code,'GKE_LAUNCH_FAILED');
  const uncertain = fixture({createStatus:503,readStatus:404});
  await assert.rejects(uncertain.executor.enqueue({executionId:id,...owner}));
  assert.equal(uncertain.failures.length,0);
});
test('missing Job reconciles after grace; unavailable Kubernetes API does not fail workflow', async () => {
  const state = {createdAt:Date.now()-180_000};
  const f = fixture({readStatus:404,state});
  assert.equal((await f.executor.reconcile(f.saved)).status,'failed');
  const unavailable = fixture({readStatus:503,state});
  assert.equal((await unavailable.executor.reconcile(unavailable.saved)).status,'ready');
});
test('detached launch persists transport and awaits dispatch before acknowledging', async () => {
  let record, release;
  const gate = new Promise(resolve => { release = resolve; });
  const launch = createMemoryDetachedLauncher({
    executionId:id,...owner,
    store:{create:async r=>{record=r;},get:async()=>record},
    releases:{active:async()=>({protocolVersion:2,sha256:'b'.repeat(64),allowedOperations:[]})},
    asyncScheduler:{transport:'gke',enqueue:async()=>gate},
  });
  let done = false;
  const result = launch({name:'Child',args:{argument:{}},path:'root',effectId:'child'}).then(v=>{done=true;return v;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(record.executionTransport,'gke');
  assert.equal(record.detachedParentExecutionId,id);
  assert.equal(done,false);
  release();
  assert.equal((await result).state,'ACTIVE');
});
test('legacy recovery scanner does not execute GKE-owned records', async () => {
  const calls=[];
  const scheduler=createNativeAsyncScheduler({store:{get:async()=>null,listPendingAsync:async()=>[
    {executionId:id,...owner,asyncLaunch:true,executionTransport:'gke',status:'ready'},
    {executionId:'native_'+'b'.repeat(32),...owner,asyncLaunch:true,status:'ready'},
  ]},execute:async request=>calls.push(request)});
  await scheduler.scan();await scheduler.drain();await scheduler.close();
  assert.equal(calls.length,1);
  assert.notEqual(calls[0].executionId,id);
});
