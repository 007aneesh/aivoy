/**
 * The tag a customer pastes into their site. It asks for protocol v2, which
 * shows sources and keeps the conversation. Tags without it keep using v1.
 */
export const embedSnippet = (appUrl: string, publicToken: string) => `<script
  src="${appUrl.replace(/\/$/, '')}/embed/loader.js"
  data-token="${publicToken}"
  data-protocol="v2"
  async
></script>`;
