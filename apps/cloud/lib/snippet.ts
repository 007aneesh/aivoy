/** The tag a customer pastes into their site. */
export const embedSnippet = (appUrl: string, publicToken: string) => `<script
  src="${appUrl.replace(/\/$/, '')}/embed/loader.js"
  data-token="${publicToken}"
  async
></script>`;
