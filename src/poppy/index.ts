/**
 * @file The Poppy endpoint, through which personal agents that speak the
 * Personal Agent Protocol reach the server agent as clients. The rest of the
 * daemon imports only from this file.
 */

/** The endpoint and its setting. */
export {
  type PoppyEndpoint,
  poppyEndpoint,
  poppySetting,
} from "./conversations.js";

/** The integration for a server that already speaks PAP. */
export { papIntegration } from "./integration.js";
