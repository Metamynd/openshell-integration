// Compares what the adapter pins about the gateway's extension JWTs (issuer, kid, Ed25519 public key) with what the
// gateway itself publishes at /.well-known/openid-configuration and /.well-known/jwks.json (OpenShell v0.1.11+).
// Used by tools/fresh-install-check.sh. A mismatch means every middleware call would be refused as bad_issuer,
// bad_kid or bad_signature, and the gateway would not start with the adapter registered.
import { createPublicKey } from 'node:crypto';

/**
 * @typedef {{ ok: boolean, check: string, detail: string }} TrustResult
 */

/**
 * @param {object} opts
 * @param {unknown} opts.discovery parsed /.well-known/openid-configuration
 * @param {unknown} opts.jwks parsed /.well-known/jwks.json
 * @param {string} opts.expectedIssuer the issuer the adapter verifies (OPENSHELL_JWT_ISSUER or its default)
 * @param {string} opts.kid the kid file the adapter reads
 * @param {string} opts.publicKeyPem the public key file the adapter reads
 * @returns {TrustResult[]}
 */
export function compareGatewayTrust({ discovery, jwks, expectedIssuer, kid, publicKeyPem }) {
  /** @type {TrustResult[]} */
  const out = [];
  const issuer = /** @type {any} */ (discovery)?.issuer;
  out.push(issuer === expectedIssuer
    ? { ok: true, check: 'issuer', detail: `the gateway publishes iss ${issuer}, which the adapter expects` }
    : { ok: false, check: 'issuer', detail: `the gateway publishes iss ${JSON.stringify(issuer)}, the adapter expects ${expectedIssuer}: set OPENSHELL_JWT_ISSUER` });

  const keys = /** @type {any} */ (jwks)?.keys;
  const list = Array.isArray(keys) ? keys : [];
  const jwk = list.find((k) => k?.kid === kid);
  if (!jwk) {
    out.push({ ok: false, check: 'kid', detail: `no published key has kid ${kid} (published: ${list.map((k) => k?.kid).join(', ') || 'none'})` });
    return out;
  }
  out.push({ ok: true, check: 'kid', detail: `the pinned kid is published (${list.length} key${list.length === 1 ? '' : 's'} in the JWKS)` });

  let pinnedX;
  try {
    const pinned = createPublicKey(publicKeyPem);
    if (pinned.asymmetricKeyType !== 'ed25519') throw new Error(`a ${pinned.asymmetricKeyType} key`);
    pinnedX = /** @type {any} */ (pinned.export({ format: 'jwk' })).x;
  } catch (err) {
    out.push({ ok: false, check: 'key', detail: `the pinned public key is not usable: ${/** @type {Error} */ (err).message}` });
    return out;
  }
  out.push(jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && jwk.x === pinnedX
    ? { ok: true, check: 'key', detail: 'the published key for that kid is the pinned Ed25519 key' }
    : { ok: false, check: 'key', detail: `the published key for kid ${kid} differs from the pinned public.pem` });
  return out;
}
