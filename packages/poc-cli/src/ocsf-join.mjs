// Join an adapter-journal decision to OpenShell's OCSF events.
//
// Exact join (OpenShell v0.1.11 and later): with the sandbox setting ocsf_json_enabled, the supervisor writes each
// OCSF event as an `OCSF-JSON {...}` line on its stderr. Every event of an inspected request carries the request's
// ID in metadata.correlation_uid, the same request_id the middleware receives and the adapter journals.
//
// Window join (fallback, OpenShell v0.1.10 and earlier, or no JSON collected): the shorthand log lines carry no
// request ID, so a decision is matched to the sandbox's events within its latency plus 2 s on either side.

const HTTP_ACTIVITY = 4002;
const ACTION_ALLOWED = 1;

/**
 * Parse `OCSF-JSON {...}` lines (or bare JSON lines) into events, skipping anything else.
 * @param {string} text
 * @returns {any[]}
 */
export function parseOcsfJson(text) {
  const events = [];
  for (const line of text.split('\n')) {
    const at = line.indexOf('OCSF-JSON ');
    const json = at >= 0 ? line.slice(at + 'OCSF-JSON '.length) : line.trimStart().startsWith('{') ? line : '';
    if (!json) continue;
    try {
      events.push(JSON.parse(json));
    } catch {
      // a truncated or interleaved line: not evidence
    }
  }
  return events;
}

/**
 * Index events by metadata.correlation_uid.
 * @param {any[]} events
 * @returns {Map<string, any[]>}
 */
export function byCorrelationUid(events) {
  /** @type {Map<string, any[]>} */
  const index = new Map();
  for (const e of events) {
    const uid = e?.metadata?.correlation_uid;
    if (typeof uid !== 'string' || !uid) continue;
    const list = index.get(uid) ?? [];
    list.push(e);
    index.set(uid, list);
  }
  return index;
}

/**
 * Exact join of one journaled request.
 * An allowed request needs an HTTP Activity event the supervisor recorded as allowed; a request the middleware denied
 * needs an event naming `middleware_denied:metamynd:<code>`.
 * @param {{ requestId: string, osReasonCode?: string }} r
 * @param {Map<string, any[]>} index
 */
export function exactJoin(r, index) {
  const events = index.get(r.requestId) ?? [];
  const decisions = events.filter((e) => e?.class_uid === HTTP_ACTIVITY);
  const l7 = decisions.some((e) => e?.action_id === ACTION_ALLOWED);
  const middlewareDenial = r.osReasonCode
    ? events.some((e) => JSON.stringify(e).includes(`middleware_denied:metamynd:${r.osReasonCode}`))
    : null;
  return {
    method: 'correlation_uid',
    events: events.length,
    l7,
    middlewareDenial,
    joined: r.osReasonCode ? Boolean(middlewareDenial) : l7,
  };
}

/**
 * Window join of one journaled request against shorthand lines ("[<epoch>] ... [ocsf] HTTP:POST ...").
 * @param {{ ts: string, latencyMs?: number, osReasonCode?: string }} r
 * @param {Array<{ t: number, line: string }>} lines
 */
export function windowJoin(r, lines) {
  const end = Date.parse(r.ts) / 1000;
  const start = end - (r.latencyMs ?? 0) / 1000 - 2;
  const window = lines.filter((e) => e.t >= start && e.t <= end + 2);
  const l7 = window.some((e) => /engine:l7/.test(e.line) && /ALLOWED/.test(e.line));
  const middlewareDenial = r.osReasonCode
    ? window.some((e) => e.line.includes(`middleware_denied:metamynd:${r.osReasonCode}`))
    : null;
  return { method: 'window', events: window.length, l7, middlewareDenial, joined: l7 && (middlewareDenial ?? true) };
}

/**
 * Parse shorthand log text into timestamped HTTP:POST lines.
 * @param {string} text
 * @returns {Array<{ t: number, line: string }>}
 */
export function parseShorthand(text) {
  return text.split('\n').filter((l) => /\[ocsf\] HTTP:POST/.test(l))
    .map((line) => ({ t: Number(/^\[(\d+\.\d+)\]/.exec(line)?.[1] ?? 0), line }));
}
