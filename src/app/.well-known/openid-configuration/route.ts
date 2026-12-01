// Some MCP clients probe the OpenID discovery URL first; serve the same OAuth metadata.
export { GET, OPTIONS } from "../oauth-authorization-server/route";
