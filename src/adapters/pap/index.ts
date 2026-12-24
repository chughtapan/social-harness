/**
 * @file The PAP adapter. Personal agents connect to the Client Agent endpoints,
 * which the `poppy` setting turns on. A server that already speaks PAP uses
 * the server endpoint. The rest of the daemon imports only from this file.
 */

/** The endpoint and its setting. */
export {
  type ClientAgentEndpoints,
  clientAgentEndpoints,
  clientAgentEndpointsSetting,
} from "./client-agent-endpoints.js";

/** `POST /pap/messages`, for a server that already speaks PAP. */
export { serverEndpoint } from "./server-endpoint.js";
