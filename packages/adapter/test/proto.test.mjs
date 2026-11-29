import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadMiddlewareProto } from '../src/proto.mjs';

test('vendored protos expose the middleware services the adapter implements', () => {
  const { SupervisorMiddleware, HttpHooks } = loadMiddlewareProto();

  assert.deepEqual(Object.keys(SupervisorMiddleware.service).sort(), [
    'Describe',
    'EvaluateHttpRequest',
    'EvaluateWebSocketSession',
    'ValidateConfig',
  ]);
  assert.deepEqual(Object.keys(HttpHooks.service).sort(), ['EvaluateHttpRequestHook', 'EvaluateHttpResponseHook']);
  for (const rpc of ['EvaluateHttpRequestHook', 'EvaluateHttpResponseHook']) {
    const m = /** @type {any} */ (HttpHooks.service)[rpc];
    assert.equal(m.path, `/openshell.middleware.v1.HttpHooks/${rpc}`);
    assert.equal(m.requestStream, true);
    assert.equal(m.responseStream, true);
  }
});
