// Test driver for OpenShell v0.1.10 HTTP hooks: plays the supervisor's side of one
// HttpHooks.EvaluateHttpRequestHook or EvaluateHttpResponseHook stream, in the order OpenShell
// sends it (preflight; then, if the stage inspects, begin and whole_body; best-effort session_end).
import grpc from '@grpc/grpc-js';

export const WHOLE_BODY = 'HTTP_BODY_MODE_WHOLE_BODY';
export const DUPLEX = 'HTTP_BODY_MODE_DUPLEX';
export const MAX = 4 * 1024 * 1024;

/** @param {any} stream */
function reader(stream) {
  /** @type {any[]} */ const results = [];
  /** @type {Array<(v: any) => void>} */ const waiters = [];
  let done = false;
  stream.on('data', (/** @type {any} */ r) => { const w = waiters.shift(); if (w) w(r); else results.push(r); });
  const close = () => { done = true; for (const w of waiters.splice(0)) w(null); };
  stream.on('end', close);
  stream.on('status', close);
  stream.on('error', close);
  /** @returns {Promise<any>} the next result, or null once the server closed its side */
  return () => (results.length ? Promise.resolve(results.shift()) : done ? Promise.resolve(null) : new Promise((resolve) => waiters.push(resolve)));
}

/** @param {string} [auth] */
function metadata(auth) {
  const md = new grpc.Metadata();
  if (auth) md.add('authorization', auth);
  return md;
}

/**
 * @typedef {object} RequestInput
 * @property {any} context
 * @property {any} [config]
 * @property {any} target
 * @property {Array<{ name: string, value: string }>} [headers]
 * @property {Uint8Array} [body]
 * @property {string[]} [permitted] permitted_body_modes (default WHOLE_BODY and DUPLEX)
 * @property {Array<{ mode: string, reason: string }>} [unavailable]
 * @property {number} [maxWholeBody] limits.max_whole_body_bytes (default 4 MiB)
 * @property {Array<{ name: string, value: string }>} [beginHeaders] the head `begin` carries (default: the preflight's)
 * @property {Array<{ name: string, value: string }>} [trailers]
 * @property {Uint8Array} [wholeBody] bytes sent in whole_body (default: body)
 * @property {Array<any>} [extraEvents] sent after whole_body (e.g. an unexpected input_chunk)
 */

/**
 * Drives one request stream. `decision` and `reason_code` summarise the outcome the way OpenShell applies it:
 * continue_without_body or whole_body_result -> DECISION_ALLOW; deny -> DECISION_DENY with its diagnostics.reason_code.
 * @param {any} client an HttpHooks client
 * @param {RequestInput} input
 * @param {string} [auth]
 */
export async function requestHook(client, input, auth) {
  const stream = client.EvaluateHttpRequestHook(metadata(auth));
  const next = reader(stream);
  const headers = input.headers ?? [];
  const body = input.body ?? new Uint8Array(0);
  stream.write({ preflight: {
    request: { target: input.target, headers },
    phase: 'SUPERVISOR_MIDDLEWARE_PHASE_PRE_CREDENTIALS',
    context: input.context,
    middleware_name: 'metamynd',
    config: input.config,
    permitted_body_modes: input.permitted ?? [WHOLE_BODY, DUPLEX],
    unavailable_body_modes: input.unavailable ?? [],
    limits: { max_chunk_bytes: '65536', max_whole_body_bytes: String(input.maxWholeBody ?? MAX) },
    declared_body_bytes: String(body.length),
  } });
  const first = await next();
  /** @type {any} */ let final = first;
  const inspected = Boolean(first?.preflight_result?.inspect);
  if (inspected) {
    stream.write({ begin: { headers: input.beginHeaders ?? headers } });
    stream.write({ whole_body: { data: input.wholeBody ?? body, trailers: input.trailers ?? [] } });
    for (const e of input.extraEvents ?? []) stream.write(e);
    final = await next();
  }
  stream.write({ session_end: { reason: 'MIDDLEWARE_SESSION_END_REASON_NORMAL' } });
  stream.end();
  const allow = Boolean(final?.preflight_result?.continue_without_body || final?.whole_body_result);
  return {
    first,
    final,
    inspected,
    decision: allow ? 'DECISION_ALLOW' : 'DECISION_DENY',
    reason_code: final?.deny?.diagnostics?.reason_code ?? '',
    header_mutations: allow ? [...(first?.preflight_result?.header_mutations ?? []), ...(final?.whole_body_result?.header_mutations ?? [])] : [],
  };
}

/**
 * @typedef {object} ResponseInput
 * @property {any} context
 * @property {any} [config]
 * @property {any} [target]
 * @property {number} [status]
 * @property {string[]} [permitted] default WHOLE_BODY and DUPLEX
 * @property {Array<{ mode: string, reason: string }>} [unavailable]
 * @property {number} [maxWholeBody]
 * @property {Uint8Array} [body] sent as whole_body when the stage inspects
 */

/**
 * Drives one response stream. Returns the preflight result and, when the stage inspected, the body result.
 * @param {any} client an HttpHooks client
 * @param {ResponseInput} input
 * @param {string} [auth]
 * @returns {Promise<{ preflight: any, body: any }>}
 */
export async function responseHook(client, input, auth) {
  const stream = client.EvaluateHttpResponseHook(metadata(auth));
  const next = reader(stream);
  stream.write({ preflight: {
    response: { target: input.target, status_code: input.status ?? 200, headers: [], request_headers: [] },
    phase: 'SUPERVISOR_MIDDLEWARE_PHASE_PRE_RETURN',
    context: input.context,
    middleware_name: 'metamynd',
    config: input.config,
    permitted_body_modes: input.permitted ?? [WHOLE_BODY, DUPLEX],
    unavailable_body_modes: input.unavailable ?? [],
    limits: { max_chunk_bytes: '65536', max_whole_body_bytes: String(input.maxWholeBody ?? MAX) },
  } });
  const preflight = await next();
  let body = null;
  if (preflight?.preflight_result?.inspect) {
    stream.write({ begin: { headers: [] } });
    stream.write({ whole_body: { data: input.body ?? new Uint8Array(0), trailers: [] } });
    body = await next();
  }
  stream.end();
  return { preflight, body };
}
