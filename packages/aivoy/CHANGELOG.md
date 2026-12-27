# Changelog

All notable changes to the `aivoy` widget package.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Answers from the knowledge base show source numbers in the text and a list of sources below it, with links for web pages. Needs a v2 server (`citation` events).

### Changed
- New default look: a solid launcher, a plain header, square-cornered controls and drawn icons. The chat fills the screen on phones. Class names and CSS variables are the same, except for `.aivoy-launcher__halo`, `.aivoy-prompt__icon` and `.aivoy-panel__empty-avatar-wrap`, which are gone.
- The default accent is `#1f3dff`. Pass `theme.accent` to keep `#7c3aed`.
- Animations stop for visitors who ask their system for less motion.

### Fixed
- Bold text in an answer shows as bold, not as `**asterisks**`.
- The message box has a label for screen readers.
- A restored conversation skips message parts this version does not know, instead of showing them as a failed tool.

## [0.1.1]

### Fixed
- `repository`, `homepage`, and `bugs` URLs corrected to `github.com/007aneesh/aivoy`. No code changes — metadata only.

### Added
- `cards` prop on `<Concierge>` accepts a map of `cardType → React.ComponentType<{ data }>` for custom card rendering.
- `window.aivoyCards` global on the standalone bundle — non-React sites can register vanilla functions returning HTML strings or `HTMLElement`. Wrapped automatically as React components.
- `'session'` persistence strategy — chat survives reloads in the same tab, wiped when the tab closes. Now the default for the standalone embed.

### Changed
- Default fallback assistant name changed from `Assistant` to `Aivoy`.
- Tool result chips on the chat panel now only render on error. Successful tool calls surface only the rendered card (or feed back to the LLM silently if `renderAs` is unset).

### Fixed
- Listing card image URL handling — accepts both string URLs and `{ url, ... }` objects from the server, prevents schema-validation fallback to a JSON `<pre>` dump.

## [0.1.0] — initial

- `<Concierge>` floating launcher + chat panel.
- `proxyAdapter`, `openaiAdapter`, `anthropicAdapter`, `geminiAdapter`, `mockAdapter`.
- Built-in cards: `listingCards`, `productCards`, `link`.
- Persistence: `none` / `local` / `remote`.
- Headless mode via `ConciergeProvider` + `useConcierge`.
