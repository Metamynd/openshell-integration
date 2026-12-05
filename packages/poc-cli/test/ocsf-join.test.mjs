import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byCorrelationUid, exactJoin, parseOcsfJson, parseShorthand, windowJoin } from '../src/ocsf-join.mjs';

const allowed = { class_uid: 4002, action_id: 1, metadata: { correlation_uid: 'req-1' }, unmapped: { http_event_kind: 'decision' } };
const denied = {
  class_uid: 4002, action_id: 2, metadata: { correlation_uid: 'req-2' },
  status_detail: 'middleware_denied:metamynd:metamynd_merchant_not_allowed',
};
const stderr = [
  '2026-12-05T10:00:00.000Z OCSF HTTP:POST [INFO] ALLOWED ...',
  `2026-12-05T10:00:00.000Z OCSF-JSON ${JSON.stringify(allowed)}`,
  `2026-12-05T10:00:01.000Z OCSF-JSON ${JSON.stringify(denied)}`,
  '2026-12-05T10:00:02.000Z OCSF-JSON {"class_uid":4002,"metadata":', // truncated
  `2026-12-05T10:00:03.000Z OCSF-JSON ${JSON.stringify({ class_uid: 4001, metadata: {} })}`, // no correlation_uid
].join('\n');

test('parseOcsfJson keeps only complete OCSF-JSON records, and accepts bare JSON lines', () => {
  assert.equal(parseOcsfJson(stderr).length, 3);
  assert.equal(parseOcsfJson(JSON.stringify(allowed)).length, 1);
  assert.equal(parseOcsfJson('not json\n').length, 0);
});

test('byCorrelationUid indexes only events that carry a request ID', () => {
  const index = byCorrelationUid(parseOcsfJson(stderr));
  assert.deepEqual([...index.keys()], ['req-1', 'req-2']);
});

test('exactJoin: an allowed request needs an allowed HTTP Activity event with its request ID', () => {
  const index = byCorrelationUid(parseOcsfJson(stderr));
  assert.equal(exactJoin({ requestId: 'req-1' }, index).joined, true);
  assert.equal(exactJoin({ requestId: 'req-1' }, index).method, 'correlation_uid');
  assert.equal(exactJoin({ requestId: 'req-9' }, index).joined, false, 'no event with that request ID');
  assert.equal(exactJoin({ requestId: 'req-2' }, index).joined, false, 'the event with that ID was a denial');
});

test('exactJoin: a middleware denial needs an event naming the reason, under the same request ID', () => {
  const index = byCorrelationUid(parseOcsfJson(stderr));
  assert.equal(exactJoin({ requestId: 'req-2', osReasonCode: 'metamynd_merchant_not_allowed' }, index).joined, true);
  assert.equal(exactJoin({ requestId: 'req-2', osReasonCode: 'metamynd_sop_spend_cap' }, index).joined, false);
  assert.equal(exactJoin({ requestId: 'req-1', osReasonCode: 'metamynd_merchant_not_allowed' }, index).joined, false,
    'a denial reason on another request does not count');
});

test('windowJoin still joins shorthand lines by time window (OpenShell v0.1.10)', () => {
  const lines = parseShorthand([
    '[1764928800.100] [sandbox] [OCSF ] [ocsf] HTTP:POST engine:l7 ALLOWED https://host.openshell.internal:8443/purchase-requests',
    '[1764928900.000] [sandbox] [OCSF ] [ocsf] HTTP:POST engine:l7 ALLOWED later',
  ].join('\n'));
  const r = { ts: new Date(1764928800.5 * 1000).toISOString(), latencyMs: 300 };
  assert.deepEqual({ ...windowJoin(r, lines), events: undefined },
    { method: 'window', events: undefined, l7: true, middlewareDenial: null, joined: true });
  assert.equal(windowJoin({ ...r, ts: new Date(1764928700 * 1000).toISOString() }, lines).joined, false);
});
