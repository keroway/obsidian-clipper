# obsidian-clipper

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Hono](https://img.shields.io/badge/Hono-4.x-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

English | [日本語](./README.ja.md)

A self-hosted Cloudflare Worker that saves web pages as Markdown files in an Obsidian vault stored on Cloudflare R2. It is designed for people who already use Obsidian with [Remotely Save](https://github.com/remotely-save/remotely-save) and want a small Read It Later pipeline they can inspect, deploy, and modify.

The Worker accepts a URL from a shortcut, bookmarklet, or script; normalizes the URL; fetches readable Markdown through Jina Reader; optionally summarizes the content with Workers AI or Anthropic; and writes the resulting note to R2. Obsidian later pulls the file through Remotely Save.

> [!important]
> This is not a hosted service or an installable app. It is a reference implementation that you deploy to your own Cloudflare account.
>
> You should be comfortable with:
>
> - Cloudflare Workers and R2
> - command-line tools such as `git`, `bun` or `npm`, and `wrangler`
> - Obsidian with Remotely Save configured against an R2 bucket
> - setting up your own client entry point, such as an iOS Shortcut, Android HTTP Shortcuts, a bookmarklet, or a custom script
>
> If you want a ready-made reader app, use Readwise Reader, Instapaper, Raindrop.io, or a similar service. This repository is for users who prefer to run the pipeline themselves.

## Table of contents

- [Features](#features)
- [Technology stack](#technology-stack)
- [How it works](#how-it-works)
- [Request flow](#request-flow)
- [Generated Markdown](#generated-markdown)
- [Requirements](#requirements)
- [Setup](#setup)
- [API reference](#api-reference)
- [Configuration reference](#configuration-reference)
- [Clients](#clients)
- [Operational notes](#operational-notes)
- [Known limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Observability](#observability)
- [Contributing](#contributing)
- [License](#license)

## Features

- Save pages through `POST /clip` from iOS Shortcuts, Android HTTP Shortcuts, a browser bookmarklet, `curl`, or your own script.
- Also clip plain text/Markdown notes (JSON body) and images (`multipart/form-data`) through the same `POST /clip` endpoint (ADR 0011).
- Store notes as Markdown with Dataview-friendly frontmatter: `created`, `updated`, `source`, `source_url`, `source_title`, `tags`, and `summary`.
- Generate optional summaries with Workers AI by default, or Anthropic Claude Haiku 4.5 when configured. If Anthropic fails, the Worker falls back to Workers AI once.
- Add tags from a hostname allowlist, and optionally generate up to three LLM-based tags unless at least one valid manual tag remains after normalization (tags that become empty after normalization, such as `!!!`, are dropped and do not suppress generation).
- Extract article content through Jina Reader. With `JINA_API_KEY`, rate limits are relaxed. On 429 or 503 responses, the Worker retries and can fall back to Cloudflare Browser Rendering when configured.
- Normalize URLs by removing common tracking parameters such as `utm_*`, `gclid`, and X/Twitter share parameters. `twitter.com`, `www.twitter.com`, `mobile.twitter.com`, and `www.x.com` are normalized to `x.com`. Text fragments (`#:~:text=...`) are removed, while any anchor before `:~:` is kept.
- Use Bearer authentication with a shared secret stored as a Cloudflare secret.
- Write directly to the R2 bucket used by Remotely Save, usually under `Inbox/`.
- Stay within Cloudflare free tiers for typical personal use.
- Keep the Worker implementation in `src/index.ts` (routing and dispatch) plus responsibility-scoped modules under `src/`, with tests in `src/index.test.ts`.

## Technology stack

| Area | Technology | Purpose |
| --- | --- | --- |
| Runtime | [Cloudflare Workers](https://developers.cloudflare.com/workers/) | Edge runtime using V8 isolates |
| Web framework | [Hono 4.x](https://hono.dev/) | Routing, `bearerAuth`, and CORS middleware |
| Language | [TypeScript 7.x](https://www.typescriptlang.org/) | Strictly typed implementation |
| Package manager | [Bun 1.x](https://bun.sh/) or npm | Dependency installation and scripts |
| CLI | [Wrangler 4.x](https://developers.cloudflare.com/workers/wrangler/) | Local development, deployment, and secret management |
| Object storage | [Cloudflare R2](https://developers.cloudflare.com/r2/) | Obsidian vault storage shared with Remotely Save |
| Default LLM | [Workers AI](https://developers.cloudflare.com/workers-ai/) (`@cf/meta/llama-3.1-8b-instruct-fp8`) | Optional summaries |
| Optional LLM | [Anthropic Claude Haiku 4.5](https://docs.anthropic.com/) | Alternative summary provider |
| Content extraction | [Jina Reader](https://jina.ai/reader/) | URL to Markdown conversion |
| Vault sync | [Remotely Save](https://github.com/remotely-save/remotely-save) | Obsidian to R2 synchronization |

## How it works

A client sends a URL to the Worker. The Worker processes it and writes one Markdown file to R2. Obsidian does not receive a direct push from the Worker; it discovers the file when Remotely Save syncs the vault.

```mermaid
flowchart LR
    subgraph Clients[Clients]
        iOS[iOS Shortcut]
        Android[Android HTTP Shortcuts]
        Mac[Safari share sheet]
        Chrome[Chrome bookmarklet]
        Curl[curl or custom script]
    end

    subgraph Cloudflare[Cloudflare Edge]
        Worker[obsidian-clipper Worker<br/>Hono and TypeScript]
        R2[(R2 Bucket<br/>Vault/Inbox/*.md)]
        AI[Workers AI<br/>Llama 3.1 8B]
    end

    subgraph External[External services, optional]
        Jina[Jina Reader<br/>r.jina.ai]
        Anthropic[Anthropic API<br/>Claude Haiku 4.5]
    end

    subgraph Obsidian[Local or mobile]
        Vault[Obsidian vault<br/>Remotely Save]
    end

    iOS -- "POST /clip" --> Worker
    Android -- "POST /clip" --> Worker
    Mac -- "POST /clip" --> Worker
    Chrome -- "POST /clip" --> Worker
    Curl -- "POST /clip" --> Worker

    Worker -- "Fetch Markdown" --> Jina
    Worker -- "Summarize / tag by default" --> AI
    Worker -. "Summarize / tag when configured" .-> Anthropic
    Worker -- "PUT key=Inbox/*.md" --> R2

    R2 -- "Pull through Remotely Save" --> Vault

    classDef edge fill:#F38020,color:#fff,stroke:#B5601A;
    classDef ext fill:#0f766e,color:#fff,stroke:#0a5752;
    classDef ai fill:#D97757,color:#fff,stroke:#9C4C39;
    class Worker,R2,AI edge;
    class Jina ext;
    class Anthropic ai;
```

## Request flow

Article fetching and summarization failures do not make the clip fail. The Worker still returns `200 OK` and saves the URL together with the `note` and `selection` (excerpt) you sent. Only the article body is missing: the fetch error is recorded in the body section when content extraction fails.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant W as Worker
    participant J as Jina Reader
    participant L as LLM
    participant R as R2 Bucket
    participant O as Obsidian

    C->>W: POST /clip with Bearer token and JSON body
    W->>W: Authenticate and normalize URL

    W->>J: GET https://r.jina.ai/<URL>
    alt Fetch succeeds
        J-->>W: Markdown content
    else Fetch fails
        J--xW: Store fetchErr for the note body
    end

    opt ENABLE_SUMMARY=true and content is long enough
        W->>L: Generate summary
        alt Anthropic path fails
            L--xW: Fall back to Workers AI once
        else Summary succeeds
            L-->>W: Summary text
        end
    end

    W->>W: Render frontmatter and Markdown note
    W->>R: PUT VAULT_PREFIX + INBOX_FOLDER/filename
    R-->>W: OK
    W-->>C: {ok, path, bytes, summarized}

    Note over R,O: Obsidian sees the note on the next Remotely Save pull
    R-->>O: Pull
```

## Generated Markdown

The Worker writes notes with the following schema. `source: web-clip` is intentionally stable so the notes can be queried together with other imported content.

```markdown
---
created: 2026-05-21T12:34:56+09:00
updated: 2026-05-21T12:34:56+09:00
source: web-clip
source_url: "https://example.com/article"
source_title: "Article title"
tags:
  - "clipped"
  - "ios"
summary: "A three to five sentence summary."
---

# Article title

<https://example.com/article>

> [!note] メモ
> User note supplied by the client

## 要約
A three to five sentence summary.

## 抜粋
> Text selected on the page, if provided

## 本文
(Markdown extracted by Jina Reader)
```

Filenames use `YYYY-MM-DD_HHMMSS_<slugged-title>_<uniq>.md` with a fixed JST timestamp. `<uniq>` is a random 8-character suffix (`crypto.randomUUID().slice(0, 8)`) that differs on every clip, so it is not a fixed string. The timestamp and suffix together prevent overwriting when the same URL is clipped more than once.

## Requirements

- A [Cloudflare account](https://dash.cloudflare.com/sign-up)
- An existing R2 bucket used by Remotely Save for your Obsidian vault
  - Remotely Save encryption must be disabled. The Worker writes plain Markdown directly to R2, so encrypted Remotely Save objects cannot be read by Obsidian in this setup.
- [Bun](https://bun.sh/) 1.x, or Node.js 22.19.0 or later with npm
  - Wrangler does not start on Node.js older than 22.19.0. This also applies when you use Bun: if `node` is on your `PATH`, Bun runs Wrangler with it.
- Optional: a [Jina Reader API key](https://jina.ai/api-dashboard/) for higher rate limits
- Optional: an [Anthropic API key](https://console.anthropic.com/) for Anthropic summaries

## Setup

### 1. Clone the repository and install dependencies

```bash
git clone https://github.com/keroway/obsidian-clipper.git
cd obsidian-clipper
bun install            # or: npm install
```

`bun install` also runs the `prepare` script, which installs a
[lefthook](https://github.com/evilmartians/lefthook) pre-commit hook that runs
`biome check --write` and `tsc --noEmit` on staged files. If the hook is not
active (for example after a manual `npm install`), run `bunx lefthook install`
once.

### 2. Log in to Cloudflare

```bash
bunx wrangler login
```

### 3. Edit `wrangler.jsonc`

Set `bucket_name` to the same R2 bucket used by Remotely Save.

If your vault uses a prefix in the bucket, set `VAULT_PREFIX` to a value such as `"MyVault/"`. A missing trailing slash is added automatically. Use at most one trailing slash: extra ones are kept in the key (`MyVault//Inbox/...`) and only logged as a warning. The same applies to consecutive slashes inside `VAULT_PREFIX`, `INBOX_FOLDER`, or `ATTACHMENTS_FOLDER`. Fixing the setting does not move files already saved under the old keys. If no prefix is used, leave it as `""`.

You can confirm the bucket and folder in Obsidian under Remotely Save settings for S3-compatible storage.

### 4. Register the shared secret

```bash
bunx wrangler secret put SHARED_SECRET
```

Use a long random string. The same value must be configured in your bookmarklet, shortcut, or script.

```bash
openssl rand -base64 32
```

### 5. Optional: register a Jina Reader API key

The Worker works without a key, but unauthenticated Jina Reader requests are more likely to hit rate limits.

```bash
bunx wrangler secret put JINA_API_KEY
```

### 6. Optional: register an Anthropic API key

Use this when you want Anthropic as the LLM provider instead of Workers AI. The provider choice is shared by summaries and automatic tags.

```bash
bunx wrangler secret put ANTHROPIC_API_KEY
```

Then set `vars.SUMMARY_PROVIDER` in `wrangler.jsonc` to `"anthropic"` and deploy. The default Anthropic model is `claude-haiku-4-5-20251001`. You can override it with `vars.ANTHROPIC_MODEL`.

> [!warning]
> `ENABLE_SUMMARY=false` does not stop article content from being sent to Anthropic. Automatic tags are controlled separately by `ENABLE_AUTO_TAGS`. With `SUMMARY_PROVIDER=anthropic` and `ANTHROPIC_API_KEY` set, `ENABLE_SUMMARY=false` and `ENABLE_AUTO_TAGS=true`, a URL clip with no valid manual tag, a free slot under the 8-tag limit after `clipped` and the hostname tags, and a fetched body longer than 200 characters (UTF-16 code units) skips the summary but still calls Anthropic to generate tags, using the same `ANTHROPIC_MODEL`. The request contains an excerpt of the body (up to 6,000 UTF-16 code units) and, if available, the title (up to 200).

To stop both LLM calls (Anthropic and Workers AI), disable both features in `wrangler.jsonc` and deploy:

```jsonc
"vars": {
  "ENABLE_SUMMARY": "false",
  "ENABLE_AUTO_TAGS": "false"
}
```

This snippet shows only the two relevant keys; keep your other `vars`.

If the Anthropic route returns 4xx, 5xx, or times out after 30 seconds, the Worker falls back to Workers AI once. If the Workers AI summary succeeds, the Worker sends a degradation notice to `NOTIFY_WEBHOOK_URL` (if set). If Workers AI also fails or returns an empty summary, it sends a summary-failure notice instead (no degradation notice). Either way, the clip is still saved.

### 7. Optional: configure Browser Rendering fallback

When Jina Reader returns 429 or 503, the Worker retries with exponential backoff. If retries still fail, it can use Cloudflare Browser Rendering's `POST /markdown` endpoint when both of these secrets are set:

```bash
bunx wrangler secret put CF_ACCOUNT_ID
bunx wrangler secret put BROWSER_RENDERING_API_TOKEN
```

Hash-route URLs (a fragment starting with `#/` or `#!`) are not sent to Jina Reader, because the fragment would never reach it. The Worker uses Browser Rendering directly for them; without it, the clip is saved without the article body and marked as a fetch failure. The URL and the `note` and `selection` (excerpt) you sent are still saved.

If either secret is missing, the fallback is disabled. Browser Rendering can improve extraction for JavaScript-heavy pages, but it adds latency and may incur Cloudflare usage costs. The selected fetch path is recorded in R2 object `customMetadata.via` as `jina`, `jina-retry`, or `browser-rendering`. URL clips also record the normalized URL in `customMetadata.url`, but it is omitted for very long URLs (about 8 KB) that would exceed the R2 custom metadata limit of 8,192 bytes; the note still keeps the full URL in `source_url`.

### 8. Strongly recommended: register a failure notification webhook

```bash
bunx wrangler secret put NOTIFY_WEBHOOK_URL
```

Set a Discord or Slack-style webhook URL. The Worker runs without it, but **no failure notification is sent at all** when it is unset. Failed article extraction, summarization, or tag generation still saves the clip and returns success, so a problem such as a retired model can go unnoticed ([ADR 0013](docs/adr/0013-model-deprecation-silent-failure.md)).

### 9. Deploy

```bash
bunx wrangler deploy
```

After deploying, check that `NOTIFY_WEBHOOK_URL` appears in the list of registered secrets:

```bash
bunx wrangler secret list
```

Save the resulting Worker URL, for example:

```text
https://obsidian-clipper.<your-subdomain>.workers.dev
```

### 10. Test with curl

```bash
curl -X POST https://obsidian-clipper.<your-subdomain>.workers.dev/clip \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://blog.cloudflare.com/workers-ai-update/","tags":["test"]}'
```

Example response:

```json
{ "ok": true, "path": "MyVault/Inbox/2026-05-21_123456_Workers-AI-Update_a1b2c3d4.md", "bytes": 5824, "summarized": true }
```

On partial failure the response is still HTTP 200 / `ok: true`, with boolean flags added only when true: `fetchFailed` (article body could not be fetched), `summaryFailed` (summarization failed), `tagsFailed` (auto-tagging failed), `indexFailed` (note saved but the duplicate-detection index update failed; `indexFailReason` is `corrupted` or `storage-error`; also set on image clips). No free-form reason strings are included (only the fixed `indexFailReason` category); see the webhook or `wrangler tail` for details. `summarized: false` alone does not distinguish "disabled / body too short" from a failure.

After the next Remotely Save sync, the note should appear in `Inbox/`.

### 11. Configure a client

- Chrome: set `WORKER_URL` in [`client/bookmarklet.js`](./client/bookmarklet.js), minify it with the dummy `SECRET` still in place, replace the dummy locally, and save the result as a bookmark URL (see [Chrome bookmarklet](#chrome-bookmarklet)).
- iPhone or Mac: follow [`client/ios-shortcut.md`](./client/ios-shortcut.md).
- Android: follow [`client/android-shortcut.md`](./client/android-shortcut.md) for HTTP Shortcuts.

## API reference

### `POST /clip`

This is the only write endpoint. `GET /` returns short usage text. The Worker
branches on `Content-Type` and body content to accept three kinds of input
(ADR 0011): URL clips, text/Markdown clips, and image clips.

#### Request headers

| Header | Required | Value |
| --- | --- | --- |
| `Authorization` | Yes | `Bearer <SHARED_SECRET>` |
| `Content-Type` | Image clips only | `multipart/form-data` (required; selects the image path). `application/json` is recommended for URL / text clips |

Any request whose `Content-Type` does not start with `multipart/form-data` is read as JSON. The current implementation therefore also accepts a JSON body when the header is omitted.

#### URL clip (`Content-Type: application/json`, `url` present)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `url` | `string` | Yes | URL to save. Tracking parameters are removed automatically (up to `MAX_TEXT_CLIP_BYTES`, default 1 MiB, checked both before and after normalization; #189). |
| `title` | `string` | No | Explicit title. If omitted, the extracted title is used when available (up to `MAX_TEXT_CLIP_BYTES`, default 1 MiB; #178). |
| `selection` | `string` | No | Selected text from the page. Saved as a quote block (up to `MAX_TEXT_CLIP_BYTES`; #178). |
| `note` | `string` | No | User note. Saved as a `> [!note]` callout (up to `MAX_TEXT_CLIP_BYTES`; #178). |
| `tags` | `string[]` | No | Additional tags merged with `clipped`, allowlist tags, and optional LLM tags. The request accepts up to 100 entries (101 or more returns `413`; #237); after normalization and merging, at most 8 tags, including `clipped`, appear in the response and the saved note. See [Tag limits](#tag-limits). |

The whole JSON request body is capped at `36 × MAX_TEXT_CLIP_BYTES + 64 KiB` (6 fields × up to 6x expansion from `\uXXXX` escapes; a pre-parse limit) and rejected with `413` while reading, even without `Content-Length` (#237, #337). After parsing, `MAX_TEXT_CLIP_BYTES` is applied separately to each field the clip uses: `url`, `title`, `selection`, `note` and `tags` (all tags combined) for a URL clip. Unused fields (`markdown` / `text` / `image` / `embed`) have no per-field limit and only count toward the whole-body cap.

`MAX_TEXT_CLIP_BYTES` (default 1 MiB) also caps the article body fetched from the URL (the Jina Reader response, or the Markdown returned by Browser Rendering). Unlike an oversized input field, which returns `413`, an article body over the cap is not an error response: if no body can be obtained in the end, the request returns HTTP 200 with `ok: true` and `fetchFailed: true`, and the note keeps the URL, your memo (`note`) and the excerpt (`selection`) without the oversized body.

##### Tag limits

These apply to `tags` in both URL and text/Markdown clips.

- More than 100 array entries returns `413` (`too many tags`). Non-string entries count toward this limit.
- A combined UTF-8 size of the string entries above `MAX_TEXT_CLIP_BYTES` returns `413` (`tags too large`).
- Each tag is then handled on its own, without failing the request. An entry longer than 1000 UTF-16 code units before normalization is discarded. Normalization (NFKC, lowercasing, whitespace to `-`, removal of symbols and emoji) can leave an entry empty, which discards it. An entry made only of digits after normalization (such as `2026`) is also discarded, because Obsidian tags need at least one non-numeric character; `2024-01` and `y2026` are kept. `/` is kept as the separator of Obsidian nested tags (`project/alpha`): repeated `/` are collapsed, leading and trailing `/` are removed, and `-` / `_` are trimmed from each level. A normalized tag is truncated to at most 60 UTF-16 code units. Discarding or shortening a tag this way sends no warning; check `tags` in the response.

When `url` is a non-empty string, the request is a URL clip and any `markdown` / `text` / `image` / `embed` sent along with it is not saved (`image` / `embed` belong to image clips only). A non-empty string in any of them is reported with a `console.warn` log and, when `NOTIFY_WEBHOOK_URL` is set, a webhook notification (field names only; #671).

Saved with `source: web-clip` frontmatter, under `INBOX_FOLDER`.

#### Text/Markdown clip (`Content-Type: application/json`, `url` absent)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `markdown` | `string` | One of `markdown`/`text` | Markdown body, embedded as-is under `## 本文` (up to `MAX_TEXT_CLIP_BYTES`, default 1 MiB). |
| `text` | `string` | One of `markdown`/`text` | Plain text body (used when `markdown` is absent or contains only whitespace and `text` has non-whitespace content; same size limit as `markdown`). |
| `title` | `string` | No | Explicit title. Leading and trailing whitespace is removed; if it is omitted or empty after trimming, it falls back to the first non-empty line (for `markdown`, leading frontmatter, thematic breaks and code fence lines are skipped), then the note. Only an auto-filled title is truncated to 100 code points; an explicit title is not truncated, but is limited to `MAX_TEXT_CLIP_BYTES` bytes (#178). |
| `note` | `string` | No | User note. Saved as a `> [!note]` callout (up to `MAX_TEXT_CLIP_BYTES`; #178). |
| `tags` | `string[]` | No | Additional tags merged with `clipped`. No host/LLM tags (no URL/article fetch). [Tag limits](#tag-limits) apply. |

The whole-body cap is the same as for URL clips. After parsing, `MAX_TEXT_CLIP_BYTES` applies to the `markdown` or `text` selected as the body, `title`, `note` and `tags` (all tags combined). Unused fields (the unselected `markdown` / `text`, `selection`, `image` and `embed`) are not checked individually and only count toward the whole-body cap. A non-empty string in `selection`, `image` or `embed` is not saved and is reported with a `console.warn` log and, when `NOTIFY_WEBHOOK_URL` is set, a webhook notification (field names only; #671, #782).

Body selection and acceptance rules:

- A `markdown` with non-whitespace content is used first; otherwise a `text` with non-whitespace content is used. When both have non-whitespace content, `text` is not saved and is reported with a `console.warn` log and, when `NOTIFY_WEBHOOK_URL` is set, a webhook notification (field name only; #683).
- At least one of `markdown`/`text` must be a non-empty string. Sending only `note`, or `note` with empty-string `markdown`/`text`, returns `400`.
- If neither has non-whitespace content, the request is accepted only when `note` has non-whitespace content (a memo-only clip, e.g. `{"text": " ", "note": "memo"}`). Otherwise it returns `400`.

`selection` is only used by URL clips and is not saved here. A non-empty string is reported with a `console.warn` log and, when `NOTIFY_WEBHOOK_URL` is set, a webhook notification (field name only; #671).

Saved with `source: text-clip` frontmatter (no `source_url`), under `INBOX_FOLDER`. No summarization, auto-tagging, or URL-based duplicate detection.

#### Image clip (`Content-Type: multipart/form-data`)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `image` | File | Yes | Image file. Allowed types: PNG, JPEG, GIF, WEBP (up to `MAX_IMAGE_BYTES`, default 10 MiB). |
| `title` | text field | No | Title for the optional embed note. |
| `note` | text field | No | Note for the optional embed note. |
| `tags` | text field | No | Tags for the optional embed note, separated by commas (`,`), Japanese commas (`、`) or full-width commas (`，`). |
| `embed` | text field | No | Set to `1` (or supply `title`/`note`/`tags`) to also generate a companion note in `INBOX_FOLDER` embedding the image with `![[...]]`. Omitted by default — only the image is saved. |

The embed note's file name is derived from `title` (surrounding whitespace removed; also saved as `source_title`). Without a `title`, or with a blank one, it is derived from the image file name. The image file itself is always named after the uploaded file name.

`image`, `embed`, `title`, `note` and `tags` may each appear only once. Sending multiple parts with the same one of these names returns `400` and saves nothing.

Image clips do not use `url`, `selection`, `markdown` or `text`. Non-empty values are not saved; the field names are reported in a warning log and the webhook (the image is still saved). Repeating one of these four parts is not an error by itself.

The whole multipart request body is also capped at `MAX_IMAGE_BYTES + 3 × MAX_TEXT_CLIP_BYTES + 8192` bytes (13,639,680 bytes with the defaults). This counts the boundaries, part headers and every field (including unused ones), not just the image. The cap is enforced while reading, even without `Content-Length`, and exceeding it returns `413` (`request body too large`) without saving anything.

The `error` of a `413` tells the cause apart:

- `request body too large`: the whole body exceeds the cap. An image large enough to exceed it reports this, not `image too large`.
- `image too large`: the body is within the cap, but the image file alone exceeds `MAX_IMAGE_BYTES`.
- `title too large` / `note too large`: the body is within the cap, but that field exceeds `MAX_TEXT_CLIP_BYTES` (checked per field).

The `tags` field of an image clip has these input limits. They are checked before anything is saved, so exceeding one returns `413` and **the image is not saved either**.

- The whole string, delimiters included, can be at most `MAX_TEXT_CLIP_BYTES` in UTF-8 bytes (`tags too large`).
- It can have at most 100 elements (`too many tags`), counting splits on all three delimiters. Empty elements count, including the one after a trailing delimiter.

These limits are separate from the 8-tag cap (including `clipped`), which truncates the tags saved in the note without returning an error.

When an embed note is created, the response also includes `tags` (the final list saved in the note, after the cap is applied). Text clips always return `tags` as well.

If the image is saved but the embed note PUT fails, the response is a partial success rather than a 500: `{ ok: true, path, bytes, embedded: false, noteFailed: true }` (the saved image `path` is returned, `notePath` is absent, and a failure notification is sent to `NOTIFY_WEBHOOK_URL` if configured). Re-posting the same image with an embed intent creates the note via the duplicate path, provided the conditions for reusing a saved image (below) are met; otherwise the image is saved again. If the note PUT fails again on that duplicate path, the response is likewise `{ ok: false, duplicate: true, path, embedded: false, noteFailed: true }` (no 500) with the same webhook notification.

The image is saved as binary content under `ATTACHMENTS_FOLDER` (default `Attachments`). Duplicate detection is based on the SHA-1 hash of the image bytes, reusing the same index as URL clips; add `?refresh=1` to bypass it.

A saved image is reused only when all of these hold: the request has no `?refresh=1`, the duplicate index has an entry for the image hash, and the file that entry points to still exists in R2. Otherwise (for example after you delete or move the image) the bytes are saved as a new file, and the index entry is updated to the new path.

If the response had `indexFailed: true`, the newly saved path was not recorded. What a re-post does then depends on whether the index already holds a valid entry for the same hash (one whose file still exists, such as from a save before a `?refresh=1`): if it does, that older image is reused; if not, the image is saved again.

If a saved image is reused and `embed` is `1` or any of `title`/`note`/`tags` is supplied, the image itself is not re-uploaded, but a new embed note is still created referencing the existing image (`{ ok: false, duplicate: true, path, embedded: true, notePath, tags }`). Without an embed intent, a duplicate returns just `{ ok: false, duplicate: true, path, embedded: false }`.

#### Response

| Status | Body |
| --- | --- |
| `200` | Success JSON or duplicate JSON |
| `400` | `{ ok: false, error: 'invalid JSON body' \| 'url, or markdown/text is required' \| 'invalid url' \| 'invalid multipart body' \| 'invalid UTF-8 in multipart field' \| 'image file is required' \| 'only one image file is allowed' \| 'only one embed field is allowed' \| 'only one title field is allowed' \| 'only one note field is allowed' \| 'only one tags field is allowed' \| 'attachments folder contains characters not allowed in wiki links (# ^ \| [ ])' \| 'Bad Request' }` (`'Bad Request'` means a malformed `Authorization` header) |
| `401` | `{ ok: false, error: 'Unauthorized' }` |
| `413` | `{ ok: false, error: 'image too large' \| 'text clip too large' \| 'title too large' \| 'note too large' \| 'selection too large' \| 'url too large' \| 'tags too large' \| 'too many tags' \| 'request body too large' }` |
| `415` | `{ ok: false, error: 'unsupported image type' }` |
| `500` | `{ ok: false, error: "internal error" }` (fixed message; the unhandled exception text is not echoed) |

Jina Reader and summary failures do not change the response to an error status for URL clips. The Worker records the failure in the note or logs it, then saves the clip.

## Configuration reference

### Variables in `wrangler.jsonc`

| Variable | Default | Description |
| --- | --- | --- |
| `VAULT_PREFIX` | `""` | Prefix for the vault in R2. Empty or ending with `/` (a missing trailing `/` is added automatically; at most one trailing `/`). |
| `INBOX_FOLDER` | `"Inbox"` | Destination folder relative to the vault root. |
| `ATTACHMENTS_FOLDER` | `"Attachments"` | Destination folder for image clips, relative to the vault root (ADR 0011). If an embed note is requested, the path cannot contain `#` `^` `\|` `[` `]` (returns `400`; for a duplicate image, the existing image's saved path is checked). |
| `MAX_IMAGE_BYTES` | `"10485760"` | Maximum accepted image size in bytes for image clips (ADR 0011). |
| `MAX_TEXT_CLIP_BYTES` | `"1048576"` | Maximum accepted size in bytes, shared by the text/markdown clip body and the title/note/selection/tags/url fields of URL and image clips (#176). Also caps the article body fetched for a URL clip; exceeding it there does not return `413` (see [URL clip](#url-clip-content-type-applicationjson-url-present)). |
| `ENABLE_SUMMARY` | `"true"` | Enables summarization. |
| `ENABLE_AUTO_TAGS` | `"false"` | Generates LLM tags when the article body exceeds 200 characters (counted in UTF-16 code units, so emoji count as 2) and no valid manual tag remains after normalization (tags that become empty, such as `!!!`, do not count). Generation is skipped when `clipped` and the hostname tags already fill the 8-tag limit after normalization and deduplication. The legacy name `ENABLE_AUTO_TAG` is read only when `ENABLE_AUTO_TAGS` is unset. The bundled `wrangler.jsonc` sets `ENABLE_AUTO_TAGS`, so change that value rather than adding the legacy name. |
| `AUTO_TAGS_ALLOWLIST` | `""` | Additional fixed hostname tags, for example `zenn.dev:zenn,github.com:github`. |
| `SUMMARY_MODEL` | `"@cf/meta/llama-3.1-8b-instruct-fp8"` | Workers AI model, used for both summaries and automatic tags. |
| `SUMMARY_PROVIDER` | `"workers-ai"` | `"workers-ai"` or `"anthropic"`. Applies to both summaries and automatic tags, despite the name. |
| `ANTHROPIC_MODEL` | `"claude-haiku-4-5-20251001"` | Anthropic model ID, used for both summaries and automatic tags. |

Tags are capped at **8 total**, including the fixed `clipped` tag. They are merged in this
priority order before truncating: `clipped` → hostname allowlist tags → manual `tags` from the
request → LLM-generated tags (only when no valid manual tag remains after normalization). If you pass many manual
tags, later ones may be silently dropped once the cap is reached; the final list is echoed back
in the `/clip` response as `tags` so you can check for truncation.

### Secrets

| Secret | Required | Description |
| --- | --- | --- |
| `SHARED_SECRET` | Yes | Shared secret for Bearer authentication. |
| `JINA_API_KEY` | No | Increases Jina Reader rate limits. |
| `ANTHROPIC_API_KEY` | No | Required when `SUMMARY_PROVIDER=anthropic`. |
| `NOTIFY_WEBHOOK_URL` | No (strongly recommended) | Webhook URL for failure notifications, compatible with Discord or Slack-style endpoints. No failure notification is sent when unset. |
| `CF_ACCOUNT_ID` | No | Cloudflare account ID for Browser Rendering fallback. |
| `BROWSER_RENDERING_API_TOKEN` | No | API token for Browser Rendering fallback. Used together with `CF_ACCOUNT_ID`. |

### Bindings

| Binding | Type | Description |
| --- | --- | --- |
| `VAULT` | R2 Bucket | Bucket shared with Remotely Save. |
| `AI` | Workers AI | Default provider for summaries and automatic tags. |

## Clients

### Chrome bookmarklet

[`client/bookmarklet.js`](./client/bookmarklet.js) is the readable source version.

1. Replace `WORKER_URL` with your value. Leave `SECRET` as the dummy `REPLACE_WITH_SHARED_SECRET`.
2. Minify it with a bookmarklet minifier. Do not paste your real shared secret into an external website.
3. Paste the resulting `javascript:...` string into a local editor and replace `REPLACE_WITH_SHARED_SECRET` with your secret. The secret must consist of Bearer token characters ([RFC 6750 §2.1](https://www.rfc-editor.org/rfc/rfc6750#section-2.1): `A-Z a-z 0-9 - . _ ~ + /`, with optional trailing `=`), which can be pasted as is.
4. Save the edited string as the bookmark URL.

When run, it sends the current page URL, title, and selected text to the Worker and shows the result in a small toast.

### iOS Shortcuts

[`client/ios-shortcut.md`](./client/ios-shortcut.md) describes how to build a shortcut that sends a URL and optional note from the share sheet. The same approach can be used from macOS Safari's share sheet.

### Android HTTP Shortcuts

[`client/android-shortcut.md`](./client/android-shortcut.md) describes how to configure [HTTP Shortcuts](https://http-shortcuts.rmy.ch/). Android Chrome does not support running bookmarklets directly from the share sheet, so HTTP Shortcuts is the recommended Android client.

## Operational notes

### Remotely Save sync timing

- macOS and Windows: sync manually or enable Remotely Save's sync-on-change behavior.
- iOS: Remotely Save generally pulls when Obsidian is opened.

The Worker only writes to R2. Immediate delivery into an open Obsidian mobile
vault is outside the scope of this project.

### Duplicate URLs

The Worker keeps a URL index at `Inbox/.index/urls.json`. When the same
normalized URL is clipped again **and the previously saved file still exists**,
it returns `{ ok: false, duplicate: true, path }`. If you have since moved or
deleted that file from your vault, the same URL can be clipped again (the index
entry alone is not treated as a duplicate).

Add `?refresh=1` to `POST /clip` when you intentionally want to save a fresh
copy and update the index.

The index is updated with an optimistic-lock (compare-and-swap) write, which
reduces lost entries when clips run concurrently. If the conditional write
still conflicts after the retries are used up, the final write is
unconditional, so a concurrent update can be lost in that case (ADR 0010).

### Cost

For personal use, the expected usage normally fits within free tiers:

| Service | Free tier note | Expected personal use |
| --- | --- | --- |
| Workers | 100,000 requests per day | Tens of requests per day |
| R2 | 10 GB-month storage | A few KB per note |
| Workers AI | 10,000 neurons per day | A few neurons per summary |
| Jina Reader | Free access; key raises limits | Below personal-use limits |
| Anthropic | Usage-based, only when enabled | Low cost with Haiku 4.5 |

### Security

The default setup uses one Bearer token because this project targets personal use.

- For a shared deployment, consider putting the Worker behind
  [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/).
- If `SHARED_SECRET` is exposed, rotate it with
  `wrangler secret put SHARED_SECRET` and update all clients.
- CORS is open because bookmarklets need to call the Worker from arbitrary
  pages. Requests without the Bearer token are rejected.

#### Secret leak detection

Secrets such as `SHARED_SECRET`, `JINA_API_KEY`, and `ANTHROPIC_API_KEY` must
be stored in Cloudflare Secrets and must not be committed. Local `.dev.vars` is
ignored by git.

Recommended GitHub repository settings:

1. Open Settings, Code security, Secret protection.
2. Enable Secret scanning.
3. Enable Push protection.
4. Optionally enable Validity checks.

This repository also includes a [`gitleaks`](https://github.com/gitleaks/gitleaks)
workflow at [`.github/workflows/gitleaks.yml`](./.github/workflows/gitleaks.yml).

#### Supply chain protection

The project uses an install-time age gate to reduce exposure to newly published
malicious package versions.

- Bun: [`bunfig.toml`](./bunfig.toml) sets
  `[install].minimumReleaseAge = 259200` seconds.
- npm: [`.npmrc`](./.npmrc) sets `min-release-age=3` days. npm 11.10.0 or
  newer is required.

Other practices:

- Commit `bun.lock` and use `bun install --frozen-lockfile` in CI.
- Update dependencies through [Renovate](./renovate.json).
- Consider pinning GitHub Actions by SHA for stricter supply-chain control.

## Known limitations

- Jina Reader works well for many articles but cannot extract paywalled content.
  JavaScript-heavy pages may require the optional Browser Rendering fallback.
- Android Chrome cannot run bookmarklets from the share sheet. Use HTTP
  Shortcuts instead.
- On iOS, the note appears after Obsidian and Remotely Save perform a pull.
- Remotely Save encryption must be disabled for this pipeline.
- Timestamps are fixed to JST (`+09:00`). Change `jstStamp` and `jstIso` in
  `src/time.ts` if you need another time zone.
- Text/Markdown clips have no summarization, auto-tagging, or duplicate
  detection (ADR 0011). If a Markdown clip's own frontmatter is included in
  the body, it is embedded as-is under `## 本文` and is not merged with the
  generated frontmatter.
- Image clips accept PNG/JPEG/GIF/WEBP only; HEIC/HEIF, SVG, and other file
  types (including PDF) are rejected with `415` (ADR 0011). Convert HEIC/HEIF
  photos to JPEG before sending them.
- If `Inbox/.index/urls.json` becomes corrupted, duplicate-detection updates
  are skipped to avoid losing existing history (ADR 0010). Notes still save
  normally. If `NOTIFY_WEBHOOK_URL` is configured, a webhook notification is
  sent each time a write is skipped this way.

## Roadmap

Open implementation notes and historical TODOs are tracked in
[`HANDOFF.md`](./HANDOFF.md) and [`plans/`](./plans/). Completed items include
duplicate URL detection, Anthropic summaries with Workers AI fallback, Browser
Rendering fallback, automatic tags, failure notifications, Vitest coverage, and
structured clip events (see below).

## Observability

Each authenticated `POST /clip` emits one structured log line (ADR 0012) to
Workers Logs (`observability.enabled = true` in `wrangler.jsonc`). Fields:
`event` (`clip`), `kind` (`url`/`text`/`image`/`unknown`), `outcome`
(`saved`/`duplicate`/`error`), `status`, `durationMs`, and for URL clips `host`,
`fetchVia`, `fetchFailed`, `summaryFailed`, `tagsFailed`, `summaryFallback` /
`tagsFallback` (the Workers AI fallback succeeded, either after an Anthropic call
failed or because of a misconfiguration that skips Anthropic:
`SUMMARY_PROVIDER=anthropic` without `ANTHROPIC_API_KEY`, or an unknown
`SUMMARY_PROVIDER` value; the flags alone do not tell these apart. If Workers AI
also fails, only the matching `*Failed` field is set), for image
clips `noteFailed` (the embed note could not be written), and (URL/image)
`indexFailed` / `indexFailReason`. URL paths/queries, titles, bodies, tags and
credentials are never logged.

To check: Cloudflare dashboard → Workers → obsidian-clipper → Observability, then
filter `event = clip` and group by `outcome` or `fetchFailed`. Live view:
`bun run tail`. The Free plan keeps logs for 3 days only; for longer trends add
Analytics Engine in a separate ADR.

Feature work should start with an ADR in `docs/adr/`.

## Contributing

Issues and pull requests are welcome.

- For bugs, include reproduction steps, an example request, and relevant
  `wrangler tail` output with secrets redacted.
- For feature requests, check [`HANDOFF.md`](./HANDOFF.md) and existing plans
  first.
- For code changes, run `bun run typecheck` and `bun run check`. Keep
  TypeScript strict mode, Wrangler v4, and Hono 4.x. A lefthook pre-commit
  hook (`lefthook.yml`) runs Biome and `tsc --noEmit` automatically; run
  `bunx lefthook install` once if the hook is not active in your clone.

Local development loop:

```bash
bun run dev
curl -X POST http://127.0.0.1:8787/clip \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/article","tags":["test"]}'
```

For local secrets, create `.dev.vars`. This file is ignored by git.

```env
SHARED_SECRET=local-development-secret
JINA_API_KEY=
ANTHROPIC_API_KEY=
```

## License

[MIT License](./LICENSE) — Copyright (c) 2026 keroway
