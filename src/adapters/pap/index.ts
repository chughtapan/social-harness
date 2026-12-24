/**
 * @file The PAP adapter. Personal agents connect to the conversations endpoint,
 * which the `poppy` setting turns on. A server that already speaks PAP uses
 * the messages endpoint. The rest of the daemon imports only from this file.
 */

/** The endpoint and its setting. */
export {
  type ConversationsEndpoint,
  conversationsEndpoint,
  conversationsEndpointSetting,
} from "./conversations-endpoint.js";

/** `POST /pap/messages`, for a server that already speaks PAP. */
export { messagesEndpoint } from "./messages-endpoint.js";
