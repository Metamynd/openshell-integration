// MetaMynd OpenShell adapter: SupervisorMiddleware + HttpHooks handlers (design §3.1, §5).
// Pipeline for every request: authenticate the gateway JWT and bind it to the request's
// sandbox_id -> look up the sandbox's agent binding -> match a route -> canonicalise ->
// ask MetaMynd (the `gate`). Every path that is not an explicit MetaMynd permit (or a
// read-only passthrough route) is denied with a stable reason_code; errors never allow.
//
// OpenShell v0.1.10 HTTP hooks (proto/v0.1.11/supervisor_middleware.proto, `HttpHooks`): one bidirectional stream per
// request and per response. The adapter decides what it can from the head at preflight. A route that needs the body (a
// governed action, or an output or access check) asks for it with WHOLE_BODY and decides on the complete body; a route
// that does not continues without it. A body OpenShell cannot offer whole (encoded, over the limit) is refused on a route
// that needs it. The adapter never selects DUPLEX: every decision it makes needs the complete body.
import grpc from '@grpc/grpc-js';
import { accessPrincipal, checkAccessBody } from './access.mjs';
import { canonicalise } from './canon.mjs';
import { checkOutputRequest } from './output.mjs';
import { buildManifest, checkGatewayMetadata, structToObject } from './describe.mjs';
import { ExtensionAuthError } from './jwt.mjs';
import { REASON, isValidReasonCode, mapMetaMyndReason } from './reasons.mjs';
import { matchRoute } from './routes.mjs';

export const ADAPTER_VERSION = '0.5.0-hooks';

const WHOLE_BODY = 'HTTP_BODY_MODE_WHOLE_BODY';
const BODYLESS = 'HTTP_BODY_UNAVAILABLE_REASON_BODYLESS';

/** @param {string} reasonCode @param {string} reason */
const diagnostics = (reasonCode, reason) => ({ reason_code: isValidReasonCode(reasonCode) ? reasonCode : REASON.INTERNAL, reason });

/** Why no whole body is on offer, from the preflight's unavailable_body_modes (e.g. "ENCODED, OVER_LIMIT"). @param {any} preflight */
function unavailableWhy(preflight) {
  const reasons = (preflight.unavailable_body_modes ?? [])
    .filter((/** @type {any} */ u) => u.mode === WHOLE_BODY)
    .map((/** @type {any} */ u) => String(u.reason ?? '').replace('HTTP_BODY_UNAVAILABLE_REASON_', ''));
  return reasons.length ? reasons.join(', ') : 'no body mode offered';
}

/**
 * The largest whole body this stage asks for: the offered limit, capped by our own payload limit. 0 when none is offered.
 * @param {any} preflight @param {number} [cap]
 */
function wholeBodyLimit(preflight, cap = Infinity) {
  if (!(preflight.permitted_body_modes ?? []).includes(WHOLE_BODY)) return 0;
  const offered = Number(preflight.limits?.max_whole_body_bytes ?? 0);
  return Math.max(0, Math.min(offered, cap));
}

/** @param {Array<{ name: string, value: string }>} a @param {Array<{ name: string, value: string }>} b */
const sameHeaders = (a, b) => a.length === b.length && a.every((h, i) => h.name === b[i].name && h.value === b[i].value);

/**
 * Serialises a stream's events: each handler finishes (including any await) before the next event is handled, so
 * results are written in the order OpenShell expects. A handler that throws is answered by `onError`.
 * @param {any} call
 * @param {(event: any) => Promise<any | null>} handle returns the result to write, or null for none
 * @param {(event: any, err: unknown) => any | null} onError
 * @param {(result: any) => boolean} terminal whether a result ends this stage's part in the exchange
 * @param {() => any | null} [onHalfClose] the result to write when OpenShell closes its side before this stage answered
 *   terminally (e.g. after `inspect`, before the body): never left without an explicit denial
 */
function serveStream(call, handle, onError, terminal, onHalfClose = () => null) {
  let chain = Promise.resolve();
  let ended = false;
  /** @param {any} result */
  const write = (result) => {
    if (ended || !result) return;
    call.write(result);
    if (terminal(result)) { ended = true; call.end(); }
  };
  call.on('data', (/** @type {any} */ event) => {
    chain = chain.then(async () => {
      if (ended) return;
      try {
        write(await handle(event));
      } catch (err) {
        write(onError(event, err));
      }
    });
  });
  call.on('end', () => {
    chain = chain.then(() => {
      if (ended) return;
      write(onHalfClose());
      if (!ended) { ended = true; call.end(); }
    });
  });
  call.on('error', () => { ended = true; });
}

/**
 * HttpHooks.EvaluateHttpResponseHook handler (design §3.1 `response`). At preflight it journals the upstream status
 * against the request_id. A route with no `access` then continues without its body, as before: this stage never settles
 * anything (OpenShell does not call it when the upstream fails, so settlement stays with the purchasing gateway).
 *
 * A route with `access` (access.mjs) asks for the whole body of a 2xx answer and blocks its delivery unless every tenant
 * and user field it names holds the principal the sandbox is bound for. The upstream call already ran; what is withheld
 * is its answer, and OpenShell returns its canonical 403 with the reason_code (never the field's value). A bodyless
 * answer is released; one that cannot be read whole (encoded, partial, open-ended, too large) is withheld as uncheckable.
 * @param {object} opts
 * @param {((authorization: unknown) => import('./jwt.mjs').ExtensionClaims) | null} opts.verifyToken
 * @param {{ append(entry: Record<string, unknown>): unknown }} opts.journal
 * @param {Map<string, import('./routes.mjs').Route[]>} [opts.routeSets] route files by name; without them no answer is checked
 * @param {{ lookup(sandboxId: unknown): import('./registry.mjs').Binding | null }} [opts.registry]
 * @param {(entry: Record<string, unknown>) => void} [opts.log]
 */
export function createResponseHandlers({ verifyToken, journal, routeSets, registry, log = () => {} }) {
  /** @param {Record<string, unknown>} entry */
  const record = (entry) => {
    try {
      journal.append(entry);
    } catch (err) {
      log({ event: 'journal_write_failed', error: String(/** @type {Error} */ (err).message) });
    }
  };
  /** @param {string} reasonCode @param {string} reason */
  const block = (reasonCode, reason) => ({ block_delivery: { diagnostics: diagnostics(mapMetaMyndReason(reasonCode), reason) } });
  const release = () => ({ preflight_result: { continue_without_body: {}, header_mutations: [] } });
  // A preflight that fails before its route is known is blocked only when some route could have needed the check.
  const anyAccess = [...(routeSets?.values() ?? [])].some((routes) => routes.some((r) => r.access));

  return {
    /** @param {any} call bidirectional stream of HttpResponseHookEvent / HttpResponseHookResult */
    EvaluateHttpResponseHook(call) {
      let trusted = !verifyToken;
      if (verifyToken) {
        try {
          const claims = verifyToken(call.metadata.get('authorization')[0]);
          trusted = claims.caller_kind === 'supervisor';
        } catch (err) {
          log({ rpc: 'EvaluateHttpResponseHook', auth: err instanceof ExtensionAuthError ? err.code : 'error' });
        }
      }
      /** @type {{ access: import('./access.mjs').RouteAccess, principal: { tenantId?: string | number, userId?: string | number }, entry: Record<string, unknown>, max: number } | null} */
      let pending = null;

      /** @param {any} preflight */
      function onPreflight(preflight) {
        const ctx = preflight.context ?? {};
        const head = preflight.response ?? {};
        /** @type {Record<string, unknown>} */
        const entry = { kind: 'response', requestId: ctx.request_id, sandboxId: ctx.sandbox_id, statusCode: head.status_code };
        const config = structToObject(preflight.config);
        const routes = typeof config.routes === 'string' ? routeSets?.get(config.routes) : undefined;
        const route = routes ? matchRoute(routes, head.target ?? {}) : null;
        const status = Number(head.status_code);
        if (!route?.access || status < 200 || status >= 300) {
          if (trusted) record(entry);
          return release();
        }
        // From here the answer is checked; what happens to it is journaled either way.
        const withhold = (/** @type {string} */ reasonCode, /** @type {string} */ why) => {
          record({ ...entry, access: 'withheld', reasonCode, why });
          return block(reasonCode, why);
        };
        if (!trusted) return withhold('ACCESS_CONTEXT_UNCHECKABLE', 'the response stage caller is not authenticated');
        const principal = accessPrincipal(route.access, registry?.lookup(ctx.sandbox_id) ?? null);
        if (!principal) return withhold('ACCESS_PRINCIPAL_UNAVAILABLE', 'no access principal for this sandbox');
        const max = wholeBodyLimit(preflight);
        if (!max) {
          const bodyless = (preflight.unavailable_body_modes ?? []).some((/** @type {any} */ u) => u.reason === BODYLESS);
          if (bodyless || head.target?.method === 'HEAD') {
            record({ ...entry, access: 'released' });
            return release();
          }
          return withhold('ACCESS_CONTEXT_UNCHECKABLE', `the answer cannot be read whole (${unavailableWhy(preflight)})`);
        }
        pending = { access: route.access, principal, entry, max };
        return { preflight_result: { inspect: { whole_body: { max_body_bytes: String(max) } }, header_mutations: [] } };
      }

      /** @param {any} whole */
      function onWholeBody(whole) {
        const p = pending;
        pending = null;
        if (!p) return block('ACCESS_CONTEXT_UNCHECKABLE', 'a body arrived that was not asked for');
        const data = whole.data ?? new Uint8Array(0);
        const refusal = data.length > p.max
          ? { reasonCode: 'ACCESS_CONTEXT_UNCHECKABLE', path: '', detail: 'the answer is larger than the limit' }
          : checkAccessBody(data, p.access, p.principal);
        if (!refusal) {
          record({ ...p.entry, access: 'released' });
          return { whole_body_result: { unchanged: {}, header_mutations: [], trailer_mutations: [] } };
        }
        const why = `${refusal.reasonCode} at ${refusal.path || '(body)'}${refusal.detail ? `: ${refusal.detail}` : ''}`;
        record({ ...p.entry, access: 'withheld', reasonCode: refusal.reasonCode, path: refusal.path });
        return block(refusal.reasonCode, why);
      }

      serveStream(call,
        async (event) => {
          if (event?.preflight) return onPreflight(event.preflight);
          if (event?.whole_body) return onWholeBody(event.whole_body);
          if (event?.begin || event?.session_end) return null; // no result
          // input_chunk / input_end: DUPLEX was never selected.
          return block('ACCESS_CONTEXT_UNCHECKABLE', 'unexpected event');
        },
        (event, err) => {
          log({ rpc: 'EvaluateHttpResponseHook', event: 'error', error: String(/** @type {Error} */ (err)?.message ?? err) });
          // An answer under an access check that could not be checked is never delivered; one without a check is unaffected.
          if (event?.preflight && !anyAccess) return release();
          return block('ACCESS_CONTEXT_UNCHECKABLE', 'adapter error');
        },
        (result) => Boolean(result.block_delivery || result.whole_body_result || result.preflight_result?.continue_without_body),
        () => {
          const p = pending;
          if (!p) return null;
          pending = null;
          record({ ...p.entry, access: 'withheld', reasonCode: 'ACCESS_CONTEXT_UNCHECKABLE', why: 'the stream ended before the body' });
          return block('ACCESS_CONTEXT_UNCHECKABLE', 'the stream ended before the body');
        });
    },
  };
}

/** @param {number} code @param {string} details */
const rpcError = (code, details) => Object.assign(new Error(details), { code, details });

/**
 * @typedef {object} Verdict
 * @property {boolean} permit
 * @property {string} decision MetaMynd decision (allow/observe/block/escalate/...) or 'error'
 * @property {string} [reasonCode] MetaMynd reason code
 * @property {string} [osReasonCode] adapter-level OpenShell code when MetaMynd was not reached
 * @property {string} [authorizationId]
 * @property {string} [eventId]
 * @property {string} [escalationId]
 * @property {Array<{ write: { name: string, value: string, on_existing: string } }>} [headerMutations]
 */

/** @typedef {{ allow: boolean, osReasonCode: string, headerMutations?: any[] }} Outcome */

/**
 * @param {object} opts
 * @param {((authorization: unknown) => import('./jwt.mjs').ExtensionClaims) | null} opts.verifyToken null only in insecure mode
 * @param {string} opts.audience
 * @param {number} opts.maxPayloadBytes
 * @param {Map<string, import('./routes.mjs').Route[]>} opts.routeSets route files by name
 * @param {{ lookup(sandboxId: unknown): import('./registry.mjs').Binding | null }} opts.registry
 * @param {{ append(entry: Record<string, unknown>): unknown }} opts.journal
 * @param {((ctx: { binding: import('./registry.mjs').Binding, route: import('./routes.mjs').Route, canon: any, requestContext: any }) => Promise<Verdict>) | null} opts.gate
 *   null until the allow path is built (M3): every governed request is then denied
 * @param {boolean} [opts.responseBinding] advertise HTTP_RESPONSE/PRE_RETURN (serve createResponseHandlers too)
 * @param {(entry: Record<string, unknown>) => void} [opts.log]
 */
export function createAdapterHandlers({ verifyToken, audience, maxPayloadBytes, routeSets, registry, journal, gate, responseBinding = false, log = () => {} }) {
  /** @param {any} call @param {Array<'gateway' | 'supervisor'>} allowed */
  function authenticate(call, allowed) {
    if (!verifyToken) return null;
    const claims = verifyToken(call.metadata.get('authorization')[0]);
    if (!allowed.includes(claims.caller_kind)) throw new ExtensionAuthError('caller_not_allowed', `caller_kind ${claims.caller_kind} may not call this RPC`);
    return claims;
  }

  /** @param {unknown} err */
  function authStatus(err) {
    if (err instanceof ExtensionAuthError) {
      return rpcError(err.code === 'caller_not_allowed' ? grpc.status.PERMISSION_DENIED : grpc.status.UNAUTHENTICATED, err.message);
    }
    return rpcError(grpc.status.INTERNAL, 'internal error');
  }

  /** @param {Record<string, unknown>} config @returns {string | null} */
  function configProblem(config) {
    const extra = Object.keys(config).filter((k) => k !== 'routes' && k !== 'mode');
    if (extra.length) return `unknown config keys: ${extra.join(', ')}`;
    if (typeof config.routes !== 'string' || !routeSets.has(config.routes)) return `config.routes must name one of: ${[...routeSets.keys()].join(', ')}`;
    if (config.mode !== undefined && config.mode !== 'enforce') return 'config.mode must be "enforce"';
    return null;
  }

  /** @param {Record<string, unknown>} entry @returns {(osReasonCode: string, why: string) => Outcome} */
  const denier = (entry) => (osReasonCode, why) => {
    Object.assign(entry, { decision: 'deny', osReasonCode, why });
    return { allow: false, osReasonCode };
  };

  /**
   * Everything decidable from the request head: identity, config, binding, route, access principal. Never throws.
   * @param {{ authError: string | null, claims: any, ctx: any, config: any, target: any }} head
   * @param {Record<string, unknown>} entry
   * @returns {{ outcome: Outcome } | { route: import('./routes.mjs').Route, binding: import('./registry.mjs').Binding }}
   */
  function admit({ authError, claims, ctx, config: rawConfig, target }, entry) {
    const deny = denier(entry);
    if (authError) return { outcome: deny(REASON.CALLER_UNAUTHENTICATED, authError) };
    if (claims && claims.sandbox_id !== ctx.sandbox_id) return { outcome: deny(REASON.CALLER_UNAUTHENTICATED, 'token sandbox_id differs from the request context') };

    const config = structToObject(rawConfig);
    const problem = configProblem(config);
    if (problem) return { outcome: deny(REASON.ROUTE_NOT_ALLOWED, problem) };

    const binding = registry.lookup(ctx.sandbox_id);
    if (!binding) return { outcome: deny(REASON.BINDING_UNKNOWN, 'no active binding for this sandbox_id') };
    Object.assign(entry, { agentDid: binding.agentDid, generation: binding.generation });

    const route = matchRoute(/** @type {any} */ (routeSets.get(/** @type {string} */ (config.routes))), target);
    if (!route) return { outcome: deny(REASON.ROUTE_NOT_ALLOWED, 'no route matches this request') };
    // Under an access check the answer is compared with the principal this sandbox is bound for; with none to compare
    // against, nothing is sent (the response stage would only withhold the answer of a call that already ran).
    if (route.access && !accessPrincipal(route.access, binding)) return { outcome: deny(REASON.ACCESS_PRINCIPAL_UNAVAILABLE, 'no access principal for this sandbox') };
    return { route, binding };
  }

  /** A route needs the body when MetaMynd judges it (canonicalise reads it) or an output check reads it. @param {import('./routes.mjs').Route} route */
  const needsBody = (route) => route.action !== null || Boolean(route.output);

  /**
   * The rest of the decision, on the complete body. Never throws; never allows except for a MetaMynd permit or an
   * operator-declared passthrough route.
   * @param {{ route: import('./routes.mjs').Route, binding: import('./registry.mjs').Binding }} admitted
   * @param {{ ctx: any, target: any, headers: any[], body: Uint8Array }} req
   * @param {Record<string, unknown>} entry
   * @returns {Promise<Outcome>}
   */
  async function decide({ route, binding }, { ctx, target, headers, body }, entry) {
    const deny = denier(entry);
    // Under an output check, a request whose body or query string has a forbidden word is never sent, and nothing is asked
    // of MetaMynd (no hold is claimed). The journal names where the word is, never the word.
    if (route.output) {
      const contentType = headers.filter((h) => h.name === 'content-type').map((h) => h.value).join(',') || undefined;
      const refusal = checkOutputRequest(body, String(target.query ?? ''), contentType, route.output, { path: String(target.path ?? ''), headers });
      if (refusal) {
        Object.assign(entry, { output: 'refused', reasonCode: refusal.reasonCode, path: refusal.path });
        return deny(mapMetaMyndReason(refusal.reasonCode), `${refusal.reasonCode} at ${refusal.path || '(body)'}${refusal.detail ? `: ${refusal.detail}` : ''}`);
      }
    }
    if (route.action === null) {
      Object.assign(entry, { decision: 'passthrough' });
      return { allow: true, osReasonCode: '' };
    }
    entry.action = route.action;

    const canon = canonicalise(route, { headers, body }, maxPayloadBytes);
    if (!canon.ok) return deny(REASON.REQUEST_REJECTED, canon.why);
    Object.assign(entry, canon.fields);

    if (!gate) return deny(REASON.GATE_NOT_CONFIGURED, 'the MetaMynd allow path is not enabled');
    /** @type {Verdict} */
    let verdict;
    try {
      verdict = await gate({ binding, route, canon, requestContext: ctx });
    } catch {
      return deny(REASON.UNAVAILABLE, 'gate call failed');
    }
    Object.assign(entry, { decision: verdict.decision, reasonCode: verdict.reasonCode, authorizationId: verdict.authorizationId,
      eventId: verdict.eventId, escalationId: verdict.escalationId });
    if (verdict.permit) return { allow: true, osReasonCode: '', headerMutations: verdict.headerMutations };
    const code = verdict.osReasonCode ?? (verdict.decision === 'escalate' ? REASON.ESCALATION_PENDING : mapMetaMyndReason(verdict.reasonCode));
    entry.osReasonCode = code;
    return { allow: false, osReasonCode: code };
  }

  /**
   * Journals the request's one entry. A permit that cannot be journaled becomes a denial.
   * @param {Record<string, unknown>} entry @param {number} started @param {Outcome} outcome @returns {Outcome}
   */
  function finish(entry, started, outcome) {
    entry.latencyMs = Date.now() - started;
    try {
      journal.append(entry);
    } catch (err) {
      log({ event: 'journal_write_failed', error: String(/** @type {Error} */ (err).message) });
      if (outcome.allow) return { allow: false, osReasonCode: REASON.INTERNAL };
    }
    return outcome;
  }

  /** @param {string} code @param {string} reason */
  const denial = (code, reason) => ({ deny: { diagnostics: diagnostics(code, reason) } });

  return {
    /** @param {any} call @param {any} callback */
    Describe(call, callback) {
      try {
        const claims = authenticate(call, ['gateway', 'supervisor']);
        const refused = checkGatewayMetadata(call.request.gateway);
        log({ rpc: 'Describe', caller: claims?.caller_kind ?? 'unauthenticated', refused });
        if (refused) return callback(rpcError(grpc.status.FAILED_PRECONDITION, refused));
        callback(null, buildManifest({ name: 'metamynd/openshell-adapter', version: ADAPTER_VERSION,
          expectedAudience: verifyToken ? audience : '', maxPayloadBytes, responseBinding }));
      } catch (err) {
        callback(authStatus(err));
      }
    },

    /** @param {any} call @param {any} callback */
    ValidateConfig(call, callback) {
      try {
        authenticate(call, ['gateway']);
        const problem = configProblem(structToObject(call.request.config));
        log({ rpc: 'ValidateConfig', middleware: call.request.middleware_name, valid: !problem, reason: problem });
        callback(null, { valid: !problem, reason: problem ?? '' });
      } catch (err) {
        callback(authStatus(err));
      }
    },

    /**
     * HttpHooks.EvaluateHttpRequestHook: one stream per request. preflight -> continue_without_body | inspect(WHOLE_BODY)
     * | deny; then begin, whole_body -> whole_body_result | deny.
     * @param {any} call
     */
    EvaluateHttpRequestHook(call) {
      /** @type {string | null} */
      let authError = null;
      /** @type {any} */
      let claims = null;
      try {
        claims = authenticate(call, ['supervisor']);
      } catch (err) {
        authError = err instanceof ExtensionAuthError ? err.code : 'token verification failed';
      }
      /** @type {{ admitted: { route: import('./routes.mjs').Route, binding: import('./registry.mjs').Binding }, ctx: any, target: any, headers: any[], beginHeaders: any[] | null, entry: Record<string, unknown>, started: number, max: number } | null} */
      let pending = null;
      let seenPreflight = false;

      /** @param {Record<string, unknown>} entry @param {number} started @param {Outcome} outcome @param {'preflight' | 'body'} at */
      const answer = (entry, started, outcome, at) => {
        const r = finish(entry, started, outcome);
        if (!r.allow) return denial(isValidReasonCode(r.osReasonCode) ? r.osReasonCode : REASON.INTERNAL, 'denied by MetaMynd adapter');
        const header_mutations = r.headerMutations ?? [];
        return at === 'preflight'
          ? { preflight_result: { continue_without_body: {}, header_mutations } }
          : { whole_body_result: { unchanged: {}, header_mutations, trailer_mutations: [] } };
      };

      /** @param {any} preflight */
      async function onPreflight(preflight) {
        const started = Date.now();
        seenPreflight = true;
        const ctx = preflight.context ?? {};
        const head = preflight.request ?? {};
        const target = head.target ?? {};
        const headers = head.headers ?? [];
        /** @type {Record<string, unknown>} */
        const entry = { kind: 'request', requestId: ctx.request_id, sandboxId: ctx.sandbox_id, sandboxName: ctx.sandbox,
          route: `${target.method ?? '?'} ${target.host ?? '?'}:${target.port ?? '?'}${target.path ?? ''}` };
        const admitted = admit({ authError, claims, ctx, config: preflight.config, target }, entry);
        if ('outcome' in admitted) return answer(entry, started, admitted.outcome, 'preflight');
        if (!needsBody(admitted.route)) {
          return answer(entry, started, await decide(admitted, { ctx, target, headers, body: new Uint8Array(0) }, entry), 'preflight');
        }
        // This route is decided on the complete body. A body OpenShell cannot offer whole (content-encoded, longer than
        // the limit, no body mode for this binding) is never let through uninspected.
        const max = wholeBodyLimit(preflight, maxPayloadBytes);
        if (!max) {
          const code = admitted.route.action === null ? REASON.OUTPUT_UNCHECKABLE : REASON.BODY_UNINSPECTABLE;
          return answer(entry, started, denier(entry)(code, `the body cannot be inspected whole (${unavailableWhy(preflight)})`), 'preflight');
        }
        pending = { admitted, ctx, target, headers, beginHeaders: null, entry, started, max };
        return { preflight_result: { inspect: { whole_body: { max_body_bytes: String(max) } }, header_mutations: [] } };
      }

      /** @param {any} whole */
      async function onWholeBody(whole) {
        const p = pending;
        pending = null;
        if (!p) return denial(REASON.INTERNAL, 'a body arrived that was not asked for');
        const deny = denier(p.entry);
        // `begin` carries the head this stage is forwarding. With no preflight mutations of ours it must equal the head
        // the preflight decided on; a header changed after preflight would be judged on one head and sent with another.
        if (!p.beginHeaders) return answer(p.entry, p.started, deny(REASON.INTERNAL, 'the body arrived before begin'), 'body');
        if (!sameHeaders(p.headers, p.beginHeaders)) {
          return answer(p.entry, p.started, deny(REASON.REQUEST_REJECTED, 'the request headers changed after preflight'), 'body');
        }
        const data = whole.data ?? new Uint8Array(0);
        if (data.length > p.max) return answer(p.entry, p.started, deny(REASON.BODY_UNINSPECTABLE, 'the body is larger than the limit'), 'body');
        if ((whole.trailers ?? []).length) return answer(p.entry, p.started, deny(REASON.REQUEST_REJECTED, 'request trailers are not accepted'), 'body');
        return answer(p.entry, p.started, await decide(p.admitted, { ctx: p.ctx, target: p.target, headers: p.beginHeaders, body: data }, p.entry), 'body');
      }

      serveStream(call,
        async (event) => {
          if (event?.preflight) {
            if (seenPreflight) return denial(REASON.INTERNAL, 'a second preflight');
            return onPreflight(event.preflight);
          }
          if (event?.begin) {
            if (pending) pending.beginHeaders = event.begin.headers ?? [];
            return null;
          }
          if (event?.whole_body) return onWholeBody(event.whole_body);
          if (event?.session_end) return null;
          // input_chunk / input_end: DUPLEX was never selected.
          return denial(REASON.INTERNAL, 'unexpected event');
        },
        (_event, err) => {
          log({ rpc: 'EvaluateHttpRequestHook', event: 'error', error: String(/** @type {Error} */ (err)?.message ?? err) });
          return denial(REASON.INTERNAL, 'unexpected adapter error');
        },
        (result) => Boolean(result.deny || result.whole_body_result || result.preflight_result?.continue_without_body),
        () => {
          const p = pending;
          if (!p) return null;
          pending = null;
          return answer(p.entry, p.started, denier(p.entry)(REASON.BODY_UNINSPECTABLE, 'the stream ended before the body'), 'body');
        });
    },
  };
}
