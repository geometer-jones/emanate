# Emanate

An Obsidian plugin that turns your vault into a Nostr client. Publish notes, read feeds, send private messages, and browse the network — all from inside Obsidian.

## What it does

**Publish** — Write a note in Obsidian, publish it as a Nostr event. Supports both short-form (kind 1) and long-form (kind 30023). Wikilinks in your notes resolve automatically: published notes become `nostr:` event links, unresolved links become topic tags. Auto-snapshot saves versions at a configurable interval with git-like event chaining.

**Read** — Subscribe to Nostr relays and browse a live feed with filters (All, Timeline, Mentions, Global). Ingested events materialize as vault markdown files, organized into nested topic folders by an optional AI categorizer. Every folder gets an auto-generated `index.md` with one-line abstracts.

**Message** — Full NIP-17 private direct messages with gift-wrap encryption. Conversation view with unread badges, chat bubbles, and compose modal.

**Query** — Arbitrary Nostr filter query view. Write any valid filter as JSON, pick relays, see results. Presets for common kinds.

**Resolve** — Paste a `nevent`, `note`, `nprofile`, or `naddr` and the plugin fetches and displays the referenced entity.

## Features

- Obsidian wikilink → Nostr event resolution (`[[Note]]` → `["e", eventId]` tag)
- Event-chained version history with visual diff between versions
- Auto-snapshot with configurable delay
- NIP-65 relay list management (inbox/outbox per relay)
- NIP-17 private DMs with three-layer gift-wrap encryption
- NIP-49 ncryptsec encrypted key storage (password-protected private keys)
- AI-powered event categorization (GLM, Anthropic, OpenAI) into nested topic folders
- Auto-generated folder index files with LLM-written abstracts
- Direct WebSocket relay communication (no SimplePool dependency)
- NIP-19 entity resolver (command palette)
- NIP-02 contact list support
- SQLite storage via sql.js (WASM)

## Setup

```bash
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into your vault's `.obsidian/plugins/emanate/` folder.

## Development

```bash
npm run dev          # watch mode
npm run build        # production build
npm test             # run tests
npm run test:watch   # watch tests
```

## Settings

Configure in Obsidian Settings → Emanate:

- **Keypair** — Generate, import (nsec/hex/ncryptsec), or clear. Private key stored as NIP-49 ncryptsec (password-encrypted).
- **Relays** — Add relays with inbox/outbox toggles. Published as NIP-65 kind 10002 events.
- **Default kind** — Kind 1 (short-form) or kind 30023 (long-form).
- **Auto-snapshot** — Enable/disable with configurable delay.
- **Materialization** — Choose folder for ingested events. Toggle auto-materialize.
- **AI filter** — Enable LLM categorization, choose provider, customize prompt.

## Architecture

```
src/
  main.ts            Plugin lifecycle, publish flow, materialization queue
  events.ts          Nostr event templates
  signer.ts          Local key signing + NIP-07 support + session key cache
  relay.ts           Publishing via direct WebSocket
  relay-query.ts     Direct WebSocket query/subscribe/publish primitives
  store.ts           SQLite storage (sql.js WASM)
  snapshot.ts        Auto-snapshot timer
  history-view.ts    Version history diff view
  feed-view.ts       Live Nostr feed with filters
  query-view.ts      Arbitrary filter query view
  dm.ts              NIP-17 gift-wrap DM logic
  dm-view.ts         DM conversation UI
  dm-compose-modal.ts  Compose DM modal
  materializer.ts    Event → vault markdown file writer
  ai-filter.ts       LLM event categorization + folder index generation
  wikilinks.ts       Obsidian wikilink → Nostr tag resolution
  subscriptions.ts   Relay subscription manager
  contacts.ts        NIP-02 contact list
  nip19-resolver.ts  NIP-19 entity resolver
  resolve-modal.ts   Entity resolution modal
  settings.ts        Settings tab + relay config helpers
  password-modal.ts  Encryption password prompts
  relay-status.ts    Relay connectivity testing (NIP-11)
```

## License

MIT
