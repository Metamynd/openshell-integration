// gRPC server for OpenShell supervisor middleware handlers (TLS in deployment; plaintext in tests).
// OpenShell reaches SupervisorMiddleware (Describe, ValidateConfig) and HttpHooks (the request and response hooks) on the
// same endpoint over one channel. The legacy EvaluateHttpRequest and HttpResponsePreReturn RPCs are not served.
import grpc from '@grpc/grpc-js';
import { loadMiddlewareProto } from './proto.mjs';

/**
 * @param {object} opts
 * @param {string} opts.bind host:port
 * @param {{ certPem: Buffer, keyPem: Buffer } | null} opts.tls
 * @param {Record<string, unknown>} opts.handlers SupervisorMiddleware handlers plus EvaluateHttpRequestHook (unimplemented RPCs answer UNIMPLEMENTED)
 * @param {Record<string, unknown>} [opts.responseHandlers] EvaluateHttpResponseHook
 * @returns {Promise<{ server: grpc.Server, port: number }>}
 */
export function startMiddlewareServer({ bind, tls, handlers, responseHandlers }) {
  const { SupervisorMiddleware, HttpHooks } = loadMiddlewareProto();
  // OpenShell sends bodies up to 4 MiB plus headers and context.
  const server = new grpc.Server({ 'grpc.max_receive_message_length': 5 * 1024 * 1024, 'grpc.max_send_message_length': 5 * 1024 * 1024 });
  const { Describe, ValidateConfig, EvaluateHttpRequestHook } = /** @type {any} */ (handlers);
  server.addService(SupervisorMiddleware.service, /** @type {any} */ ({ ...(Describe ? { Describe } : {}), ...(ValidateConfig ? { ValidateConfig } : {}) }));
  const hooks = {
    ...(EvaluateHttpRequestHook ? { EvaluateHttpRequestHook } : {}),
    ...(responseHandlers?.EvaluateHttpResponseHook ? { EvaluateHttpResponseHook: responseHandlers.EvaluateHttpResponseHook } : {}),
  };
  if (Object.keys(hooks).length) server.addService(HttpHooks.service, /** @type {any} */ (hooks));
  const creds = tls
    ? grpc.ServerCredentials.createSsl(null, [{ private_key: tls.keyPem, cert_chain: tls.certPem }], false)
    : grpc.ServerCredentials.createInsecure();
  return new Promise((resolve, reject) => {
    server.bindAsync(bind, creds, (err, port) => (err ? reject(err) : resolve({ server, port })));
  });
}
