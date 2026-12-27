interface Provider {
  id: string;
  label: string;
  provider: string;
  model: string;
}

/** The menu's empty choice. Without a choice the assistant answers with a saved key, so the menu says which. */
export function providerPlaceholder(providers: Provider[], usedId: string | null): string {
  const used = providers.find((p) => p.id === usedId);
  return used ? `Automatic: ${used.label} (${used.provider}/${used.model})` : 'No provider yet';
}
