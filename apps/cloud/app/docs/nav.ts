/** The docs' pages, in reading order. The sidebar and the links at the end of each page follow it. */
export const DOCS = [
  { title: 'Start', pages: [
    { href: '/docs', label: 'Get started' },
    { href: '/docs/install', label: 'Add it to your site' },
  ] },
  { title: 'Build', pages: [
    { href: '/docs/assistant', label: 'Assistant and models' },
    { href: '/docs/knowledge', label: 'Knowledge' },
    { href: '/docs/tools', label: 'Tools' },
    { href: '/docs/webhooks', label: 'Tool webhooks' },
    { href: '/docs/cards', label: 'Cards' },
    { href: '/docs/visitors', label: 'Signed-in visitors' },
  ] },
  { title: 'Run', pages: [
    { href: '/docs/launch', label: 'Releases, keys and limits' },
    { href: '/docs/team', label: 'Team and audit log' },
    { href: '/docs/self-hosting', label: 'Self-hosting' },
    { href: '/docs/troubleshooting', label: 'Troubleshooting' },
  ] },
  { title: 'Reference', pages: [{ href: '/docs/api', label: 'Chat API' }] },
] as const;

export type DocPath = (typeof DOCS)[number]['pages'][number]['href'];

/** Sections of the one-page v1 docs, and where they live now. Old links keep working. */
export const MOVED: Record<string, string> = {
  'what-is-aivoy': '/docs',
  quickstart: '/docs#quickstart',
  install: '/docs/install',
  integrations: '/docs/install#frameworks',
  assistant: '/docs/assistant',
  providers: '/docs/assistant#models',
  theming: '/docs/assistant#look',
  tools: '/docs/tools',
  tokens: '/docs/launch#keys',
  'tool-webhook': '/docs/webhooks',
  'build-webhook': '/docs/webhooks#examples',
  'chat-api': '/docs/api#v1',
  'config-api': '/docs/api#v1',
  chunks: '/docs/api#v1',
  cards: '/docs/cards',
  origins: '/docs/launch#origins',
  proxy: '/docs/self-hosting#domain',
  troubleshooting: '/docs/troubleshooting',
};
