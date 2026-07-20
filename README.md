# Upwork Conversation Exporter

Export a full Upwork conversation — messages, file attachments, and video-meeting
transcripts — to plain text, JSON, and a ZIP archive.

It's a browser console script. No install, no build step, no server. You paste
it into DevTools on an Upwork message page and it does the rest. Its only
third-party dependency is the JSZip library, loaded from a CDN and pinned with a
Subresource Integrity hash (see [Privacy and security](#privacy-and-security)).

> 🇪🇸 Spanish instructions: [INSTRUCCIONES.md](INSTRUCCIONES.md)

---

## Quick start

1. Open the conversation at <https://www.upwork.com/ab/messages/> in Chrome.
2. Open DevTools: **F12** (or `Ctrl+Shift+J`).
3. Go to the **Console** tab.
4. If Chrome refuses to paste, type `allow pasting` and press Enter first.
5. Open [export-chat-advanced.js](export-chat-advanced.js), copy the whole file
   (`Ctrl+A`, `Ctrl+C`), paste it into the console, press **Enter**.
6. Wait. A progress box appears bottom-right; detailed logs stream to the console.

Long conversations take a while — the script scrolls the entire history to force
Upwork to lazy-load every message. Don't switch tabs; background tabs get
throttled and scrolling stalls.

---

## What you get

Two downloads:

| File | When |
|---|---|
| `upwork-chat-<name>-<date>.txt` | Immediately after extraction, before file downloads |
| `upwork-export-<name>-<date>.zip` | At the end |

The `.txt` lands **first, on purpose**. Attachment downloads are the part most
likely to crash the tab on a huge conversation, so the conversation text is
safely on disk before that risk is taken. If the ZIP stage dies, you still have
the transcript of record.

Inside the ZIP:

```
conversation-<date>.txt      formatted, human-readable
conversation-<date>.json     structured data (messages, attachments, transcripts)
files/                       every downloadable attachment
transcripts/                 one .txt per video-meeting recap/transcript
```

If a conversation has no attachments and no transcripts, you get a `.json`
alongside the `.txt` instead of a ZIP.

### The five phases

1. **Scroll** — scrolls up until history stops growing
2. **Expand transcripts** — clicks open collapsed meeting recap cards
3. **Extract** — walks the DOM for messages, attachments, transcripts
4. **Save text backup** — writes the `.txt` immediately
5. **Download + package** — fetches attachments in batches, builds the ZIP

---

## Video-meeting transcripts

Upwork video meetings post an AI recap and a full transcript into the
conversation room. The script finds those cards, expands them, and writes each
one to `transcripts/` with speakers, date, and links in a header.

> ⚠️ **Verify this on your first run.** The selectors for meeting cards are
> best-effort and have only been tested against a synthetic fixture, not a live
> Upwork meeting. Confirm the transcripts you expect actually appear.

If a conversation *has* video meetings but no transcripts come out, run this in
the console **while the script's output is still on screen** — it dumps the DOM
structure so the selectors can be corrected:

```js
copy(window.__UCE_probeMeetings())
```

This output is safe to share: every text node is replaced with a `«text:N»`
length placeholder, and `href`, `src`, `alt` and `title` are dropped, so it
contains element structure and button labels but no conversation content. It
also reports, for each button, whether the click gate would touch it and why.
The helper is single-use and removes itself after one call, so copy the output
before running it again. It is kept only when no transcripts were found; on a
successful export it is deleted so it can't linger as a scraper on the page.

**Zoom meetings are different.** Upwork's Zoom integration doesn't produce
in-thread transcripts, and Zoom recordings expire after 7 days. Only Upwork's own
video meetings generate the recap cards this script reads.

---

## Things to know before you run it

**The clipboard copy is OFF by default.** Older versions silently copied the
entire conversation to your system clipboard, so the next paste anywhere — Slack,
email, a form, an AI chat — pasted the whole conversation, and OS clipboard sync
could push it to a cloud service. Set `COPY_TO_CLIPBOARD = true` if you want it
back. The `.txt` is written to disk either way.

**The page may need a reload afterwards.** To survive large exports, the script
blanks image sources and strips Vue references from the DOM. This frees a lot of
memory but can break page interactivity. Refresh when you're done.

**You must be logged in.** Attachments are fetched with your session cookies.

**Chrome may ask permission for multiple downloads** — allow it.

**Videos are excluded by design** (`.mp4`, `.mov`, Loom links, etc.). They're
large and usually not the point. They're still listed in the JSON under
`excludedFiles`. To include them, edit `VIDEO_EXT` and `LOOM_RE`.

---

## Privacy and security

**No conversation data is sent anywhere.** No analytics, no telemetry, no
phone-home. There is no `sendBeacon`, `XMLHttpRequest`, `WebSocket`, or
`EventSource` anywhere in the codebase. Your conversation goes: page → browser
memory → your disk.

The script makes exactly **two** kinds of outbound request:

1. **Your own attachments, from `upwork.com` only** (see below).
2. **The JSZip library from `cdnjs.cloudflare.com`**, pinned with a SHA-512
   Subresource Integrity hash. If those bytes differ by one bit, the browser
   refuses to execute them. Cloudflare learns your IP loaded a library; it
   learns nothing about the conversation.

### How each guarantee is enforced

- **Off-origin requests are refused, not downgraded.** Attachment URLs come from
  message content, which the *other party* can influence. A request to an
  attacker-chosen host would leak your IP and the exact time you exported the
  conversation, even with cookies stripped — a read receipt. So non-Upwork URLs
  are refused outright and logged. The URL is resolved once and both the check
  and the fetch use that same absolute URL, so a `<base href>` can't make them
  disagree. HTTPS is required, so cookies never ride a cleartext request.
- **Filenames are sanitized** before entering the ZIP, so a hostile attachment
  name can't write outside the extraction directory (zip-slip).
- **The library is never trusted from the page.** A pre-existing `window.JSZip`
  (from an extension, an XSS, or an earlier console paste) is discarded and a
  pinned copy is loaded instead — otherwise that object would receive the whole
  export.
- **Console output and the probe helper carry no message text.** Both are things
  users are asked to share when reporting problems, so they emit structure only.

### Irreversible actions

The script clicks buttons to expand collapsed transcripts, and an Upwork chat
room also contains *Accept offer*, *Release payment*, and *End contract*
controls. Four independent gates must all pass before anything is clicked:

1. **Card-level veto** — if *any* control anywhere in a card looks like a money
   or contract action, nothing in that card is clicked, expander included.
2. **Structural requirement** — only cards with real meeting markup are ever
   clicked. A card matched merely because its *text* says "transcript" or
   "recording" is read but never touched, so the other party cannot induce a
   click by typing a word.
3. **Narrow allowlist** — the label must be a transcript expander and nothing
   else. `View contract details` and `View payment summary` do not match.
4. **Multilingual denylist**, judged on the union of `aria-label`, `title`,
   `aria-labelledby`, `data-test` and visible text — so a button reading "View
   transcript" whose real accessible name is "Accept the offer" is still caught.

Anchors with a real `href`, submit/reset controls, and anything inside a
`<form>` are excluded outright. This is covered by 106 automated assertions in
[tests/](tests/), including a regression battery of realistic financial labels
that must all be refused. Run them with `./tests/run.sh`.

---

## Files

| File | Purpose |
|---|---|
| [export-chat-advanced.js](export-chat-advanced.js) | Main script — use this one |
| [export-chat.js](export-chat.js) | Legacy v1: text only, no auto-scroll, no attachments. Requires scrolling manually first. |
| [INSTRUCCIONES.md](INSTRUCCIONES.md) | Spanish instructions |

---

## Tuning

Constants at the top of `export-chat-advanced.js`:

| Constant | Default | Effect |
|---|---|---|
| `SCROLL_PAUSE_MS` | `1500` | Delay between scroll steps |
| `SCROLL_TIMEOUT_MS` | `10000` | Max wait for new messages to load |
| `BATCH_SIZE` | `3` | Attachments fetched per batch |
| `BATCH_PAUSE_MS` | `3000` | GC pause between batches |
| `FETCH_TIMEOUT_MS` | `30000` | Per-file download timeout |
| `MAX_EXPAND_CLICKS` | `200` | Cap on transcript expansion clicks |
| `COPY_TO_CLIPBOARD` | `false` | Copy the whole conversation to the clipboard |

Lower `BATCH_SIZE` and raise `BATCH_PAUSE_MS` if the tab crashes on a large
conversation.

---

## Troubleshooting

**"Could not find scroll container"** — you're not on a conversation page, or
Upwork changed its markup. The console prints the element IDs it did find.

**"Could not find any messages"** — same cause. Check the console for the DOM
debug block.

**Scrolling stops early** — the script gives up after 25 cycles with no progress.
Scroll up manually a little and re-run, or raise `MAX_STUCK`.

**Tab crashes (`STATUS_ACCESS_VIOLATION`)** — memory exhaustion on a very large
conversation. Your `.txt` was already saved. Lower `BATCH_SIZE`, close other
tabs, retry.

**Sender shows as blank or wrong** — six detection strategies run in order; the
console logs which one produced each name (`S1:avatar-alt`, `S5:vue-data`, …),
and warns on failure.

**Some attachments fail** — expired URLs or permission changes. Failures are
listed individually at the end and don't abort the export.
