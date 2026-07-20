// ==============================================================
// Upwork Chat Exporter v2.7 - Full Conversation + File Downloads
// ==============================================================
//
// FEATURES:
// - Auto-scrolls to load ALL messages (handles lazy loading)
// - Extracts full conversation with sender names & timestamps
// - Downloads all file attachments (images, docs) as a ZIP
// - Excludes videos (mp4, Loom, etc.)
// - Exports conversation as TXT + JSON
// - Detailed console logging for every step and failure
//
// INSTRUCTIONS:
// 1. Open the Upwork conversation in Chrome
// 2. Open DevTools (F12) -> Console tab
// 3. If Chrome blocks pasting, type: allow pasting
// 4. Paste this entire script and press Enter
// 5. Wait for auto-scroll to finish (watch the console log)
// 6. Files will download automatically when done
//
// ==============================================================

(async function () {
  'use strict';

  console.log('%c[UCE] Upwork Chat Exporter v2.7 starting...', 'color:#14a800;font-weight:bold;font-size:14px');
  console.log('[UCE] Timestamp:', new Date().toISOString());
  console.log('[UCE] Page URL:', window.location.href);

  // ============================================================
  // CONFIG
  // ============================================================
  const SCROLL_PAUSE_MS = 1500;
  const SCROLL_TIMEOUT_MS = 10000;   // Wait longer for slow loads
  const FILE_FETCH_DELAY_MS = 300;
  const BATCH_SIZE = 3;              // Download files in small batches to avoid memory spikes
  const BATCH_PAUSE_MS = 3000;       // Pause between batches for GC
  const FETCH_TIMEOUT_MS = 30000;    // Abort individual fetches after 30s
  const EXPAND_CLICK_DELAY_MS = 600; // Pause after clicking a "view transcript" toggle
  const MAX_EXPAND_CLICKS = 200;     // Safety cap on transcript expansion clicks

  // PRIVACY: off by default. When true, the ENTIRE conversation is written to
  // the system clipboard as a secondary backup - which means the next paste
  // anywhere (Slack, email, a form, an AI chat) silently pastes the whole
  // conversation, and any app that reads the clipboard can see it. The .txt
  // file is already written to disk first, so this is redundant for most users.
  const COPY_TO_CLIPBOARD = false;

  console.log('[UCE] Config:', { SCROLL_PAUSE_MS, SCROLL_TIMEOUT_MS, FILE_FETCH_DELAY_MS, BATCH_SIZE, BATCH_PAUSE_MS, FETCH_TIMEOUT_MS });

  // ============================================================
  // SECURITY HELPERS
  // ============================================================

  // Session cookies are ONLY ever sent to Upwork-controlled origins.
  // Attachment URLs come from page DOM, which is influenced by the other
  // party in the conversation. A message can embed an <img> pointing at an
  // arbitrary host; without this check we would fetch it with credentials.
  const UPWORK_HOST_RE = /(^|\.)upwork\.com$/i;

  function isUpworkOrigin(url) {
    try {
      const u = new URL(url, location.href);
      // Require HTTPS: cookies must never ride a cleartext request, even to a
      // genuine upwork.com host.
      if (u.protocol !== 'https:') return false;
      return UPWORK_HOST_RE.test(u.hostname);
    } catch (e) {
      return false;
    }
  }

  // Sanitize a name before using it as a ZIP entry path.
  // Filenames are attacker-influenced (img alt text, Vue metadata). Without
  // this, "../../../.bashrc" becomes a zip-slip payload on extraction.
  function safeZipName(name, fallback) {
    let n = String(name || '')
      .replace(/[\x00-\x1f\x7f]/g, '') // no control chars
      .replace(/\.\.+/g, '.')          // collapse ".." so traversal cannot survive
      .replace(/[\\/]/g, '_')          // no path separators
      .replace(/[<>:"|?*]/g, '_')      // reserved on Windows
      .replace(/^[._\s]+/, '')         // no leading dot/underscore (../, .hidden)
      .trim();
    if (!n || n === '.' || n === '..') n = fallback;
    if (n.length > 150) {
      const dot = n.lastIndexOf('.');
      const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
      n = n.slice(0, 150 - ext.length) + ext;
    }
    return n;
  }

  // Fetch that REFUSES any non-Upwork origin outright.
  //
  // Downgrading to credentials:'omit' would still issue the request, and that
  // request alone leaks the user's IP, precise timing, and an Origin header to
  // a host the OTHER PARTY in the conversation chose — a read receipt telling
  // them exactly when and from where the conversation was exported. Attachment
  // URLs come from message content, so that host is attacker-selectable.
  // Refusing costs at most a skipped third-party image.
  async function safeFetch(url, label = '') {
    // Resolve ONCE, then both check and fetch the same absolute URL, so a
    // <base href> in the page cannot make them disagree.
    let abs;
    try {
      abs = new URL(url, location.href).href;
    } catch (e) {
      throw new Error(`Unparseable URL for ${label}`);
    }
    if (!isUpworkOrigin(abs)) {
      const origin = new URL(abs).origin;
      console.warn(`[UCE][Security] REFUSING off-origin request for ${label} -> ${origin} (would leak your IP and export timing to a third party)`);
      throw new Error(`Refused off-origin request to ${origin}`);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(abs, {
        credentials: 'include',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  // Memory usage logger
  function logMemory(label) {
    if (performance.memory) {
      const m = performance.memory;
      console.log(`[UCE][Memory] ${label}: used=${(m.usedJSHeapSize / 1024 / 1024).toFixed(1)}MB / total=${(m.totalJSHeapSize / 1024 / 1024).toFixed(1)}MB / limit=${(m.jsHeapSizeLimit / 1024 / 1024).toFixed(0)}MB`);
    }
  }
  logMemory('startup');

  // Memory threshold monitor - pauses if memory exceeds threshold to allow GC
  async function waitForMemory(thresholdPct = 0.7, label = '') {
    if (!performance.memory) return;
    let waited = 0;
    while (performance.memory.usedJSHeapSize / performance.memory.jsHeapSizeLimit > thresholdPct && waited < 30000) {
      const pct = ((performance.memory.usedJSHeapSize / performance.memory.jsHeapSizeLimit) * 100).toFixed(0);
      console.warn(`[UCE][Memory] ${label}: ${pct}% exceeds ${thresholdPct * 100}% threshold, pausing for GC...`);
      await new Promise(r => setTimeout(r, 2000));
      waited += 2000;
    }
  }

  // Utility: download a Blob as a file
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  // ============================================================
  // UI: Progress overlay
  // ============================================================
  function createProgressUI() {
    const overlay = document.createElement('div');
    overlay.id = 'upwork-exporter-overlay';
    overlay.innerHTML = `
      <div style="position:fixed;bottom:20px;right:20px;z-index:999999;
        background:#1a1a1a;color:#fff;padding:16px 24px;border-radius:12px;
        font-family:system-ui,sans-serif;font-size:14px;min-width:320px;
        box-shadow:0 8px 32px rgba(0,0,0,0.4);border:1px solid #333;">
        <div style="font-weight:600;margin-bottom:8px;" id="uce-title">Upwork Chat Exporter</div>
        <div id="uce-status" style="color:#aaa;">Initializing...</div>
        <div style="margin-top:8px;background:#333;border-radius:4px;height:6px;overflow:hidden;">
          <div id="uce-bar" style="height:100%;background:#14a800;width:0%;transition:width 0.3s;"></div>
        </div>
        <div id="uce-detail" style="color:#666;font-size:12px;margin-top:6px;"></div>
      </div>`;
    document.body.appendChild(overlay);
    // Hold direct references rather than re-querying by ID. getElementById
    // returns the FIRST match in document order, so a page element that
    // already uses one of these IDs would win and our writes would land in
    // the wrong node.
    const statusEl = overlay.querySelector('#uce-status');
    const barEl = overlay.querySelector('#uce-bar');
    const detailEl = overlay.querySelector('#uce-detail');
    console.log('[UCE] Progress UI created');
    return {
      setStatus(text) { if (statusEl) statusEl.textContent = text; },
      setProgress(pct) { if (barEl) barEl.style.width = pct + '%'; },
      setDetail(text) { if (detailEl) detailEl.textContent = text; },
      remove() { overlay.remove(); }
    };
  }

  const ui = createProgressUI();

  try {
    // ============================================================
    // PHASE 1: Auto-scroll to load ALL messages
    // ============================================================
    console.log('%c[UCE] === PHASE 1: Auto-scroll to load all messages ===', 'color:#14a800;font-weight:bold');
    ui.setStatus('Phase 1/5: Loading all messages...');
    ui.setProgress(5);

    // --- Smart end-of-conversation detection ---
    function checkAllStoriesLoaded() {
      try {
        // Check Vue/Nuxt store for allStoriesLoaded flag
        const paths = [
          () => window.$nuxt?.$store?.state?.stories?.allLoaded,
          () => window.$nuxt?.$store?.state?.stories?.allStoriesLoaded,
          () => window.$nuxt?.$store?.state?.messages?.allLoaded,
          () => window.$nuxt?.$data?.allStoriesLoaded,
          () => document.getElementById('story-viewport')?.__vue__?.allStoriesLoaded,
          () => document.getElementById('story-viewport')?.__vue__?.$parent?.allStoriesLoaded,
          () => document.querySelector('.up-d-room')?.__vue__?.$data?.allStoriesLoaded,
          () => document.querySelector('.up-d-room')?.__vue__?.allStoriesLoaded,
        ];
        for (const pathFn of paths) {
          const val = pathFn();
          if (val === true) {
            console.log('[UCE][Detect] Vue store confirms: allStoriesLoaded = true');
            return true;
          }
        }
      } catch (e) { /* ignore */ }
      return null; // unknown
    }

    function isSpinnerActive() {
      const container = document.getElementById('story-viewport') || document.querySelector('.scroll-wrapper');
      if (!container) return false;
      const spinners = container.querySelectorAll('[class*="spinner"], [class*="loading"], [aria-busy="true"]');
      for (const s of spinners) {
        const style = getComputedStyle(s);
        if (style.display !== 'none' && style.visibility !== 'hidden' && s.offsetHeight > 0) {
          console.log(`[UCE][Detect] Active spinner found: ${s.className}`);
          return true;
        }
      }
      return false;
    }

    async function scrollToLoadAll() {
      console.log('[UCE][Scroll] Looking for scroll container...');

      const container = document.getElementById('story-viewport')
        || document.querySelector('.scroll-wrapper');

      if (!container) {
        console.error('[UCE][Scroll] FAILED: Could not find #story-viewport or .scroll-wrapper');
        console.error('[UCE][Scroll] Available IDs on page:', Array.from(document.querySelectorAll('[id]')).map(e => e.id).slice(0, 30));
        throw new Error('Could not find scroll container (#story-viewport). Are you on an Upwork chat page?');
      }

      console.log('[UCE][Scroll] Found container:', container.id || container.className);
      console.log('[UCE][Scroll] Container dimensions:', {
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        scrollTop: container.scrollTop,
        overflow: getComputedStyle(container).overflowY,
        flexDirection: getComputedStyle(container).flexDirection
      });

      let previousCount = 0;
      let totalLoaded = document.querySelectorAll('.up-d-story-item').length;
      let scrollCycle = 0;
      let stuckCount = 0;           // Consecutive cycles with no progress at all
      const MAX_STUCK = 25;         // Patient but not so much that we run out of memory

      console.log(`[UCE][Scroll] Initial message count: ${totalLoaded}`);

      // Log first date periodically
      function getFirstDate() {
        const h = document.querySelector('.story-day-header');
        return h ? h.textContent?.trim() : '?';
      }

      while (true) {
        scrollCycle++;
        totalLoaded = document.querySelectorAll('.up-d-story-item').length;
        ui.setDetail(`${totalLoaded} messages loaded... (cycle ${scrollCycle}, first: ${getFirstDate()})`);

        if (totalLoaded !== previousCount) {
          const newMsgs = totalLoaded - previousCount;
          console.log(`[UCE][Scroll] Cycle ${scrollCycle}: +${newMsgs} new messages, total=${totalLoaded}, first date="${getFirstDate()}"`);
          stuckCount = 0;
          previousCount = totalLoaded;
        }

        // --- Scroll attempt: try multiple strategies ---
        const scrollBefore = container.scrollTop;

        // Primary: big jump
        container.scrollTop = container.scrollTop - 5000;
        let scrollAfter = container.scrollTop;
        let scrollMoved = Math.abs(scrollAfter - scrollBefore) > 1;

        // If big jump didn't move, try absolute minimum (force to very top)
        if (!scrollMoved) {
          const absMin = -(container.scrollHeight - container.clientHeight);
          container.scrollTop = absMin;
          scrollAfter = container.scrollTop;
          scrollMoved = Math.abs(scrollAfter - scrollBefore) > 1;
        }

        if (scrollCycle % 10 === 0) {
          console.log(`[UCE][Scroll] Cycle ${scrollCycle}: scrollTop=${scrollAfter.toFixed(0)}, items=${totalLoaded}, first="${getFirstDate()}", stuck=${stuckCount}`);
        }

        // --- Wait for new content via MutationObserver ---
        await new Promise((resolve) => {
          let resolved = false;
          const startWait = Date.now();
          const done = (reason) => {
            if (!resolved) {
              resolved = true;
              observer.disconnect();
              clearTimeout(timer);
              resolve({ reason, waitMs: Date.now() - startWait });
            }
          };

          const observer = new MutationObserver(() => {
            const newCount = document.querySelectorAll('.up-d-story-item').length;
            if (newCount > totalLoaded) {
              setTimeout(() => done('mutation'), 300);
            }
          });
          observer.observe(container, { childList: true, subtree: true });

          const waitTime = SCROLL_TIMEOUT_MS;
          const timer = setTimeout(() => done('timeout'), waitTime);
        });

        // --- Determine if we made any progress this cycle ---
        const currentCount = document.querySelectorAll('.up-d-story-item').length;
        const gotNewMessages = currentCount > totalLoaded;
        const spinner = isSpinnerActive();
        const vueFlag = checkAllStoriesLoaded();

        // If we got new messages, reset stuck counter
        if (gotNewMessages) {
          stuckCount = 0;
        } else {
          // No new messages — but check why
          if (spinner) {
            // Spinner active = Upwork is loading, be patient, don't count as stuck
            if (stuckCount > 0) stuckCount = Math.max(0, stuckCount - 1);
            console.log(`[UCE][Scroll] Cycle ${scrollCycle}: Waiting for spinner... (not counting as stuck)`);
          } else if (!scrollMoved) {
            // Can't scroll AND no new messages AND no spinner
            stuckCount++;
          } else {
            // Scroll moved but no new messages yet — half-count as stuck
            stuckCount += 0.5;
          }
        }

        // --- Stop conditions ---

        // Vue store confirms done
        if (vueFlag === true && !gotNewMessages && !spinner) {
          console.log(`%c[UCE][Scroll] STOP: Vue store confirms all stories loaded (${currentCount} messages, first="${getFirstDate()}")`, 'color:#14a800;font-weight:bold');
          break;
        }

        // Truly stuck for many cycles
        if (stuckCount >= MAX_STUCK && !spinner) {
          console.log(`%c[UCE][Scroll] STOP: No progress for ${MAX_STUCK} cycles (${currentCount} messages, first="${getFirstDate()}")`, 'color:#14a800;font-weight:bold');
          break;
        }

        // Safety limit
        if (scrollCycle > 500) {
          console.warn(`[UCE][Scroll] SAFETY STOP: 500 cycle limit (${currentCount} messages, first="${getFirstDate()}")`);
          break;
        }

        await new Promise(r => setTimeout(r, SCROLL_PAUSE_MS));
        await waitForMemory(0.7, `scroll-cycle-${scrollCycle}`);
      }

      const finalCount = document.querySelectorAll('.up-d-story-item').length;
      console.log(`%c[UCE][Scroll] COMPLETE: ${finalCount} total messages loaded in ${scrollCycle} cycles, first="${getFirstDate()}"`, 'color:#14a800;font-weight:bold');
      return finalCount;
    }

    await scrollToLoadAll();
    logMemory('after-scroll');
    ui.setProgress(30);

    // ============================================================
    // PHASE 1.5: Expand video-meeting recaps / transcripts
    // ============================================================
    // Upwork video meetings post an AI recap + full transcript into the
    // conversation room. They render collapsed ("View transcript" / "Show
    // more"), so the text is not in the DOM until we expand them.
    console.log('%c[UCE] === PHASE 1.5: Expanding meeting recaps/transcripts ===', 'color:#14a800;font-weight:bold');
    ui.setStatus('Phase 2/5: Expanding meeting transcripts...');

    // Text that identifies a meeting artifact
    const MEETING_RE = /\b(meeting recap|meeting summary|meeting notes|transcript|ai recap|ai summary|video meeting|voice call|call summary|call recap|meeting ended|recording)\b/i;

    // Controls we are willing to click to reveal hidden text.
    //
    // DELIBERATELY NARROW. An earlier version was `<verb> .* <noun>`, and that
    // `.*` is exactly what made "View contract details" indistinguishable from
    // "View full transcript" — 10 financial labels passed it. The noun must now
    // be a transcript noun and must END the label, so "View payment summary"
    // and "View contract details" cannot match. A missed transcript costs a
    // rerun; a wrong click costs a contract.
    // "meeting" is allowed as a qualifier ("View meeting summary") but no other
    // noun is — so "View payment summary" and "View contract details" cannot match.
    const EXPAND_RE = /^\s*(?:(?:view|show|see|read|open|expand)\s+)?(?:the\s+)?(?:full\s+|complete\s+|entire\s+)?(?:meeting\s+)?(?:transcript|recap|summary|notes)\s*$|^\s*(?:show|see|read)\s+more\s*$/i;

    // Controls we must NEVER click: irreversible / outward-facing actions.
    // A chat room contains offer, contract, and payment controls; a greedy
    // "expand everything" pass could accept an offer or end a contract.
    //
    // Deliberately MULTILINGUAL and deliberately BROADER than EXPAND_RE. This
    // repo ships Spanish docs, so a Spanish Upwork UI is expected. Today a
    // non-English UI fails safe (EXPAND_RE matches nothing, so nothing is
    // clicked), but the denylist is localised FIRST so that adding localised
    // expanders later can never outrun the safety net.
    const DANGEROUS_RE = new RegExp([
      // English
      'accept|decline|reject|pay|payment|release|approve|submit|send|hire|offer',
      'end contract|close contract|cancel|delete|remove|refund|dispute|withdraw',
      'archive|block|report|confirm|agree|sign|purchase|buy|checkout|fund|bonus|tip',
      // Spanish
      'aceptar|rechazar|declinar|pagar|pago|liberar|aprobar|enviar|contratar|oferta',
      'finalizar contrato|cancelar|eliminar|borrar|reembolso|disputa|retirar',
      'archivar|bloquear|reportar|denunciar|confirmar|acepto|firmar|comprar|propina'
    ].join('|'), 'i');

    // The accessible name of a control (aria-label wins, as the AT would see it).
    // Used for the ALLOWLIST decision.
    function controlLabel(el) {
      return (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    }

    // Every string that could describe what this control does, unioned.
    // Used for the DENYLIST decision, deliberately broader than controlLabel:
    // a button whose visible text is "View details" but whose aria-labelledby
    // resolves to "Accept the offer" must be judged on BOTH.
    function controlDenyName(el) {
      const parts = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('value'),
        el.getAttribute('name'),
        el.getAttribute('data-test'),
        el.textContent
      ];
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/)) {
          const ref = document.getElementById(id);
          if (ref) parts.push(ref.textContent);
        }
      }
      return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    }

    // A card-level veto. If ANY control anywhere in this card looks like a
    // money or contract action, we do not click ANYTHING in that card. This
    // breaks the whole kill chain regardless of how a sibling button is worded
    // — far more robust than judging each label in isolation.
    function cardHasDangerousAffordance(card) {
      const controls = card.querySelectorAll('button, [role="button"], a, input[type="submit"], input[type="button"]');
      for (const el of controls) {
        if (DANGEROUS_RE.test(controlDenyName(el))) return controlDenyName(el).slice(0, 60);
      }
      return null;
    }

    // Structural markers that mean "this really is a meeting artifact card",
    // as opposed to a normal chat message that merely says "transcript".
    const MEETING_STRUCT_SEL = [
      '[data-test*="meeting" i]', '[data-test*="recap" i]', '[data-test*="transcript" i]',
      '[data-test*="summary" i]', '[class*="meeting" i]', '[class*="recap" i]',
      '[class*="transcript" i]', '[class*="call-summary" i]'
    ].join(',');

    function hasMeetingStructure(item) {
      try {
        return !!(item.matches?.(MEETING_STRUCT_SEL) || item.querySelector(MEETING_STRUCT_SEL));
      } catch (e) {
        return false;
      }
    }

    // Returns { el, structural }. `structural` cards have real meeting markup;
    // text-matched cards are READ-ONLY and are never clicked (see below).
    function findMeetingCards() {
      const byEl = new Map();

      // Scope the structural query to the MESSAGE LIST only. A document-wide
      // query would also match the contract sidebar, the room header, and any
      // open modal — none of which are conversation content, all of which have
      // buttons next to money.
      const root = document.getElementById('story-viewport')
        || document.querySelector('.scroll-wrapper')
        || document.querySelector('.up-d-room');
      if (!root) return [];

      let found;
      try { found = root.querySelectorAll(MEETING_STRUCT_SEL); } catch (e) { found = []; }
      found.forEach(el => {
        // No `|| el` fallback: if a match is not inside a story item it is not
        // a message, so we discard it rather than promoting it to a card.
        const item = el.closest('.up-d-story-item');
        if (item) byEl.set(item, { el: item, structural: true });
      });

      // Text-based fallback: story items that merely TALK like a meeting.
      // These are extracted but never clicked — text is far too weak a signal
      // to justify touching controls next to money.
      document.querySelectorAll('.up-d-story-item').forEach(item => {
        if (byEl.has(item)) return;
        const t = item.textContent || '';
        if (t.length < 4000 && MEETING_RE.test(t)) byEl.set(item, { el: item, structural: false });
      });
      return Array.from(byEl.values());
    }

    // A control may be clicked ONLY if EVERY one of these holds. Any single
    // failure means we leave it alone; the cost of a missed transcript is a
    // rerun, the cost of a wrong click is a contract or a payment.
    function isSafeToClick(ctl) {
      const label = controlLabel(ctl);
      if (!label || label.length > 80) return { ok: false, why: 'no/oversized accessible name' };

      // 1. Denylist first, always — judged on the UNION of every name-ish
      //    attribute, not just the visible text.
      if (DANGEROUS_RE.test(controlDenyName(ctl))) {
        return { ok: false, why: 'matches destructive-action denylist' };
      }

      // 2. Must look like an expander.
      if (!EXPAND_RE.test(label)) return { ok: false, why: 'not an expander' };

      // 3. Never submit anything.
      const type = (ctl.getAttribute('type') || '').toLowerCase();
      if (type === 'submit' || type === 'reset') return { ok: false, why: `type="${type}"` };
      if (ctl.closest('form')) return { ok: false, why: 'inside a <form>' };

      // 3b. Must be a real button, never a link that navigates. An
      //     <a role="button" href="/contract/123"> would tear down the page
      //     mid-export and lose everything Phase 1 spent minutes loading.
      const tag = ctl.tagName.toLowerCase();
      if (tag === 'a') {
        const href = (ctl.getAttribute('href') || '').trim();
        if (href && href !== '#') return { ok: false, why: 'anchor with a real href (would navigate)' };
      }
      if (tag !== 'button' && tag !== 'a' && ctl.getAttribute('role') !== 'button') {
        return { ok: false, why: `not a button (<${tag}>)` };
      }

      // 4. Must sit inside the meeting/transcript subtree, not merely somewhere
      //    in the same story item (an offer card can share a container).
      let inSubtree = false;
      try {
        inSubtree = !!ctl.closest(MEETING_STRUCT_SEL);
      } catch (e) { inSubtree = false; }
      if (!inSubtree) return { ok: false, why: 'outside the meeting subtree' };

      // 5. Must be enabled and actually visible.
      if (ctl.disabled || ctl.getAttribute('aria-disabled') === 'true') return { ok: false, why: 'disabled' };
      if (ctl.getAttribute('aria-expanded') === 'true') return { ok: false, why: 'already expanded' };
      if (!ctl.offsetParent && getComputedStyle(ctl).position !== 'fixed') return { ok: false, why: 'not visible' };

      return { ok: true, why: 'expander inside meeting subtree' };
    }

    async function expandMeetingArtifacts() {
      const cards = findMeetingCards();
      console.log(`[UCE][Meeting] Candidate meeting artifacts found: ${cards.length}`);

      if (cards.length === 0) {
        console.log('[UCE][Meeting] No meeting recaps/transcripts detected in this conversation.');
        return 0;
      }

      let clicked = 0;
      let skippedDangerous = 0;

      const structuralCards = cards.filter(c => c.structural);
      const textOnlyCards = cards.length - structuralCards.length;
      if (textOnlyCards > 0) {
        console.log(`[UCE][Meeting] ${textOnlyCards} card(s) matched by TEXT only - these are read but NEVER clicked`);
      }

      let vetoedCards = 0;

      for (const { el: card } of structuralCards) {
        if (clicked >= MAX_EXPAND_CLICKS) {
          console.warn(`[UCE][Meeting] Hit MAX_EXPAND_CLICKS (${MAX_EXPAND_CLICKS}), stopping expansion`);
          break;
        }

        // CARD-LEVEL VETO: if anything in this card looks like a money or
        // contract action, do not touch the card at all. Losing one transcript
        // is recoverable; accepting an offer is not.
        const affordance = cardHasDangerousAffordance(card);
        if (affordance) {
          vetoedCards++;
          console.warn(`[UCE][Meeting] VETO: card contains a destructive affordance ("${affordance}") - not clicking anything inside it`);
          continue;
        }
        // Deliberately NOT including a[href] — clicking an anchor can navigate
        // away and lose the export.
        const controls = card.querySelectorAll('button, [role="button"], [aria-expanded="false"]');
        for (const ctl of controls) {
          // Checked per-control, not just per-card, so one card with many
          // controls cannot blow past the cap.
          if (clicked >= MAX_EXPAND_CLICKS) break;
          const verdict = isSafeToClick(ctl);
          if (!verdict.ok) {
            if (verdict.why === 'matches destructive-action denylist') {
              skippedDangerous++;
              console.log(`[UCE][Meeting] REFUSING to click destructive control: "${controlLabel(ctl)}"`);
            }
            continue;
          }
          const label = controlLabel(ctl);

          const before = (card.textContent || '').length;
          try {
            ctl.click();
            clicked++;
            await new Promise(r => setTimeout(r, EXPAND_CLICK_DELAY_MS));
            const after = (card.textContent || '').length;
            console.log(`[UCE][Meeting] Expanded "${label}" (+${after - before} chars)`);
          } catch (e) {
            console.warn(`[UCE][Meeting] Click failed on "${label}":`, e.message);
          }
        }
      }

      console.log(`[UCE][Meeting] Expansion complete: ${clicked} clicked, ${skippedDangerous} dangerous controls skipped, ${vetoedCards} card(s) vetoed entirely`);
      return clicked;
    }

    await expandMeetingArtifacts();
    ui.setProgress(33);

    // ============================================================
    // PHASE 2: Extract messages
    // ============================================================
    console.log('%c[UCE] === PHASE 2: Extracting messages and attachments ===', 'color:#14a800;font-weight:bold');
    ui.setStatus('Phase 3/5: Extracting messages...');

    function getVueData(el) {
      if (el.__vue__) return el.__vue__;
      if (el.__vue_app__) return el.__vue_app__;
      return null;
    }

    function extractMessageText(el) {
      const processNode = (node) => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent;
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        const tag = node.tagName.toLowerCase();
        if (node.classList?.contains('end-of-message')) return '';
        if (tag === 'br') return '\n';
        if (tag === 'p') return Array.from(node.childNodes).map(processNode).join('') + '\n';
        if (tag === 'a') {
          const href = node.getAttribute('href') || '';
          const text = node.textContent || '';
          return href && href !== text ? `${text} (${href})` : text;
        }
        if (/^h[1-6]$/.test(tag)) return Array.from(node.childNodes).map(processNode).join('') + '\n';
        if (tag === 'pre' || tag === 'code') return '`' + node.textContent + '`';
        if (tag === 'strong' || tag === 'b') return '**' + node.textContent + '**';
        if (tag === 'em' || tag === 'i') return '_' + node.textContent + '_';
        if (tag === 'img') return `[Image: ${node.alt || node.src || ''}]`;
        if (tag === 'ul' || tag === 'ol') {
          return Array.from(node.children).map((li, i) => {
            const prefix = tag === 'ol' ? `${i + 1}. ` : '- ';
            return prefix + li.textContent.trim();
          }).join('\n') + '\n';
        }
        return Array.from(node.childNodes).map(processNode).join('');
      };
      return processNode(el).trim();
    }

    // --- Clean UI noise from system messages ---
    const normalizeUrl = url => (url || '').replace(/^https?:\/\/[^/]+/, '');

    function cleanSystemMessage(text) {
      if (!text) return '';

      // Remove common Upwork UI artifacts
      const NOISE_PATTERNS = [
        /\s*Favorite message\s*/gi,
        /\s*More options\s*/gi,
        /\s*Editing is only available for \d+ hours?\.?\s*/gi,
        /\s*View contract\s*/gi,
        /\s*View details\s*/gi,
        /\s*Reply\s*$/gi,
      ];

      for (const pattern of NOISE_PATTERNS) {
        text = text.replace(pattern, ' ');
      }

      // Remove standalone avatar initials when they are the entire line
      // (e.g. "SG" rendered from an avatar circle). Real all-caps words are
      // preserved — the previous version promised this in a comment but in
      // fact deleted "OK", "US", "NO" and "API".
      const REAL_WORDS = /^(OK|NO|SI|US|UK|EU|IT|HR|QA|UX|UI|ID|TV|AM|PM|API|CEO|CTO|PDF|ZIP|URL|SQL|CSS|JS|SEO|NDA|IVA|FYI|ASAP)$/;
      text = text.replace(/^\s*([A-Z]{2,3})\s*$/gm, (m, w) => (REAL_WORDS.test(w) ? m : ''));

      // Clean up excessive whitespace from removed noise
      text = text.replace(/\n\s*\n\s*\n/g, '\n');
      text = text.replace(/\s{3,}/g, ' ');
      text = text.trim();

      // Format limit changes nicely: "Old limit: 15 hrs/weekNew limit: 20 hrs/week"
      text = text.replace(/Old limit:\s*(\d+ hrs\/week)\s*New limit:\s*(\d+ hrs\/week)/gi,
        'Old limit: $1 | New limit: $2');
      text = text.replace(/Limit (increases|decreases) take effect (immediately|on Monday)/gi,
        '($&)');

      // Final cleanup
      text = text.replace(/\s+/g, ' ').trim();

      // If after cleaning there's basically nothing left, return empty
      if (text.length < 3) return '';

      return text;
    }

    // (MEETING_STRUCT_SEL and hasMeetingStructure are defined in PHASE 1.5,
    // since the click-safety gate needs them before extraction runs.)

    // Transcripts are the one place line structure MUST survive: speaker turns
    // are the content. cleanSystemMessage() collapses \n and would flatten a
    // transcript into an unreadable wall of text, so transcripts get their own
    // cleaner that only collapses horizontal whitespace.
    function cleanTranscriptText(text) {
      if (!text) return '';
      let t = text
        .replace(/^\s*(view|show|see|read|expand|open)\b.*\b(transcript|recap|summary|notes|more|full|details)\s*$/gim, '')
        .replace(/^\s*(favorite message|more options|reply|view contract|view details)\s*$/gim, '')
        .replace(/[ \t ]+/g, ' ')      // horizontal whitespace only (incl. nbsp)
        .replace(/[ \t]*\n[ \t]*/g, '\n')   // trim around line breaks
        .replace(/\n{3,}/g, '\n\n');        // cap blank-line runs
      return t.trim();
    }

    function parseMeetingCard(item, sender, date, time) {
      const isPlainMessage = !!item.querySelector('[data-test="story-message"]');
      const structural = hasMeetingStructure(item);

      // A normal message that merely mentions the word "transcript" is not a
      // meeting artifact. Require structural evidence to classify it as one.
      if (isPlainMessage && !structural) return null;

      // Prefer a dedicated transcript/recap subtree if one exists
      let root = item;
      try {
        root = item.querySelector('[data-test*="transcript" i], [data-test*="recap" i], [class*="transcript" i], [class*="recap" i]') || item;
      } catch (e) { /* keep item */ }

      // Work on a clone with interactive controls stripped, so button labels
      // ("View transcript", "Accept offer") don't end up inside the transcript.
      let workRoot = root;
      try {
        workRoot = root.cloneNode(true);
        workRoot.querySelectorAll('button, [role="button"], input, select, textarea').forEach(el => el.remove());
      } catch (e) { workRoot = root; }

      const body = cleanTranscriptText(extractMessageText(workRoot));
      // Too short to be a real recap/transcript — likely a passing mention
      if (!body || body.length < 40) return null;

      const titleEl = item.querySelector('h1, h2, h3, h4, [class*="title" i], [class*="header" i]');
      const title = titleEl?.textContent?.trim().slice(0, 120)
        || (/transcript/i.test(body) ? 'Meeting transcript' : 'Meeting recap');

      const kind = /transcript/i.test(item.className + ' ' + (item.getAttribute('data-test') || '') + ' ' + title)
        ? 'meeting-transcript'
        : 'meeting-recap';

      // Any link to the meeting artifact (full transcript page, recording, etc.)
      const links = Array.from(item.querySelectorAll('a[href]'))
        .map(a => a.href)
        .filter(h => h && !h.startsWith('javascript:'));

      // Best-effort participant extraction from "Name: text" speaker turns
      const participants = Array.from(new Set(
        (body.match(/(?:^|\n)\s*([A-Z][\w.'-]*(?: [A-Z][\w.'-]*){0,2})\s*:/g) || [])
          .map(s => s.replace(/[\n:]/g, '').trim())
          .filter(n => n.length > 1 && n.length < 40)
      )).slice(0, 20);

      return { kind, title, sender, date, time, body, participants, links, source: structural ? 'structural' : 'text-match' };
    }

    function extractFromDOM() {
      const chatTitle = document.querySelector('[data-test="room-title"]')?.textContent?.trim() || 'Upwork Chat';
      const chatSubtitle = document.querySelector('[data-test="room-subtitle"]')?.textContent?.trim() || '';
      console.log(`[UCE][Extract] Chat title: "${chatTitle}"`);
      console.log(`[UCE][Extract] Chat subtitle: "${chatSubtitle}"`);

      const messages = [];
      const attachments = [];
      const transcripts = [];

      const storyItems = document.querySelectorAll('.up-d-story-item');
      console.log(`[UCE][Extract] Found ${storyItems.length} story items in DOM`);

      if (storyItems.length === 0) {
        console.error('[UCE][Extract] FAILED: No .up-d-story-item elements found');
        console.log('[UCE][Extract] DOM debug - body children:', document.body.children.length);
        console.log('[UCE][Extract] DOM debug - #__nuxt exists:', !!document.getElementById('__nuxt'));
        console.log('[UCE][Extract] DOM debug - .up-d-room exists:', !!document.querySelector('.up-d-room'));
        return null;
      }

      let currentSender = '';
      let currentDate = '';
      let senderDetectionStats = { s1: 0, s2: 0, s3: 0, s4: 0, s5: 0, s6: 0, failed: 0 };
      let msgCount = 0;
      let sysCount = 0;
      let skippedCount = 0;

      storyItems.forEach((item, itemIndex) => {
        // Date header
        const dateHeader = item.querySelector('.story-day-header');
        if (dateHeader) {
          const dateText = dateHeader.textContent?.trim();
          if (dateText) {
            currentDate = dateText;
            console.log(`[UCE][Extract] Date header found: "${dateText}"`);
          }
        }

        const story = item.querySelector('[data-test="story-container"], .up-d-story');
        if (!story) {
          skippedCount++;
          return;
        }

        const storyInner = item.querySelector('.story-inner');
        const isNewSender = storyInner?.classList.contains('top');

        // --- Sender name detection (6 strategies) ---
        if (isNewSender) {
          let sender = '';
          let strategy = '';

          // S1: Avatar img alt
          const avatarImg = item.querySelector('.up-d-avatar img');
          if (avatarImg?.alt) { sender = avatarImg.alt; strategy = 'S1:avatar-alt'; senderDetectionStats.s1++; }

          // S2: Avatar title
          if (!sender) {
            const avatar = item.querySelector('.up-d-avatar');
            if (avatar?.title) { sender = avatar.title; strategy = 'S2:avatar-title'; senderDetectionStats.s2++; }
          }

          // S3: aria-label
          if (!sender) {
            const ariaEl = item.querySelector('[aria-label*="avatar"], [aria-label*="photo"]');
            if (ariaEl) { sender = ariaEl.getAttribute('aria-label').replace(/'s (avatar|photo)/i, ''); strategy = 'S3:aria-label'; senderDetectionStats.s3++; }
          }

          // S4: Name element
          if (!sender) {
            for (const sel of ['.story-sender-name', '.sender-name', '.user-name', '.username', '[class*="sender-name"]', '[class*="user-name"]', '.air3-truncation']) {
              const el = item.querySelector(sel);
              if (el?.textContent?.trim()) { sender = el.textContent.trim(); strategy = `S4:${sel}`; senderDetectionStats.s4++; break; }
            }
          }

          // S5: Vue component data
          if (!sender) {
            try {
              const vue = getVueData(item) || getVueData(story);
              if (vue) {
                sender = vue.story?.user?.name || vue.story?.author?.name
                  || vue.$props?.story?.user?.name || vue.message?.sender?.name || '';
                if (sender) { strategy = 'S5:vue-data'; senderDetectionStats.s5++; }
              }
            } catch (e) {
              console.warn(`[UCE][Extract] S5 Vue error at item ${itemIndex}:`, e.message);
            }
          }

          // S6: Text walker
          if (!sender) {
            const section = item.querySelector('.story-section');
            if (section) {
              const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
              let node;
              while (node = walker.nextNode()) {
                const text = node.textContent.trim();
                if (text && text.length < 40 && !node.parentElement.closest('.story-message, [data-test="story-message"]')) {
                  sender = text; strategy = 'S6:text-walker'; senderDetectionStats.s6++; break;
                }
              }
            }
          }

          if (sender) {
            if (sender !== currentSender) {
              console.log(`[UCE][Extract] Sender detected: "${sender}" via ${strategy} (item #${itemIndex})`);
            }
            currentSender = sender;
          } else {
            senderDetectionStats.failed++;
            console.warn(`[UCE][Extract] FAILED to detect sender at item #${itemIndex}, keeping previous: "${currentSender}"`);
            console.warn('[UCE][Extract]   Item classes:', item.className);
            // Structure only — users are told to share console output when
            // reporting problems, so it must not carry message text.
            console.warn('[UCE][Extract]   Item structure:', item.innerHTML.replace(/>[^<]+</g, '>«text»<').substring(0, 200));
          }
        }

        // --- Timestamp ---
        let timestamp = '';
        const timeEl = item.querySelector('time');
        if (timeEl) timestamp = timeEl.getAttribute('datetime') || timeEl.textContent?.trim() || '';
        if (!timestamp) {
          const tsEl = item.querySelector('[class*="timestamp"], [class*="time"]:not(time), .story-time');
          if (tsEl) timestamp = tsEl.textContent?.trim() || '';
        }

        // --- File attachments ---
        const fileRefs = item.querySelectorAll('.up-d-story-reference, .attachment-item');
        fileRefs.forEach((ref, refIndex) => {
          if (ref.closest('.deleted')) {
            console.log(`[UCE][Extract] Skipping deleted attachment at item #${itemIndex}`);
            return;
          }

          let fileName = '';
          let downloadUrl = '';
          let mimeType = '';
          let fileSize = '';
          let source = 'none';

          // Try Vue data first
          try {
            const vue = getVueData(ref);
            if (vue?.file || vue?.$props?.file) {
              const f = vue.file || vue.$props.file;
              fileName = f.fileName || f.metadata?.fileName || '';
              downloadUrl = f.objectUrl || f.metadata?.objectUrl || f.url || f.metadata?.url || '';
              mimeType = f.metadata?.mimeType || '';
              fileSize = f.fileSize || f.metadata?.fileSize || '';
              source = 'vue';
              console.log(`[UCE][Extract] Attachment via Vue: "${fileName}" (${mimeType}) url=${downloadUrl ? 'yes' : 'NO'}`);
            }
          } catch (e) {
            console.warn(`[UCE][Extract] Vue attachment error at item #${itemIndex} ref #${refIndex}:`, e.message);
          }

          // Fallback: DOM extraction
          if (!downloadUrl) {
            const imgLink = ref.querySelector('.up-d-story-img, .story-file-preview');
            if (imgLink) {
              downloadUrl = imgLink.getAttribute('href') || imgLink.querySelector('img')?.src || '';
              fileName = fileName || imgLink.querySelector('img')?.alt || '';
              source = 'dom-img';
            }
            const docLink = ref.querySelector('.story-file-description a, .attachment a, a[href*="/messages/att"], a[href*="/messages/files"]');
            if (!downloadUrl && docLink) {
              downloadUrl = docLink.href || '';
              source = 'dom-doc';
            }
            if (!fileName) {
              const nameEl = ref.querySelector('.file-name .name, .file-name a, .file-name');
              fileName = nameEl?.textContent?.trim() || '';
            }
            if (!fileSize) {
              const sizeEl = ref.querySelector('.file-content, .file-size');
              fileSize = sizeEl?.textContent?.trim() || '';
            }
            if (downloadUrl) {
              console.log(`[UCE][Extract] Attachment via DOM(${source}): "${fileName}" url=${downloadUrl.substring(0, 80)}...`);
            }
          }

          if (!fileName && !downloadUrl) {
            console.warn(`[UCE][Extract] Attachment with no name and no URL at item #${itemIndex}, ref classes: ${ref.className}`);
            console.warn('[UCE][Extract]   Ref structure:', ref.innerHTML.replace(/>[^<]+</g, '>«text»<').substring(0, 300));
          }

          if (fileName || downloadUrl) {
            if (downloadUrl && attachments.some(a => normalizeUrl(a.downloadUrl) === normalizeUrl(downloadUrl))) {
              console.log(`[UCE][Extract] Skipping duplicate attachment: "${fileName}" (${source}) - URL already collected`);
            } else {
              attachments.push({ fileName, downloadUrl, mimeType, fileSize, sender: currentSender, date: currentDate, source });
            }
          }
        });

        // Also check for standalone image thumbnails
        const thumbnails = item.querySelectorAll('.story-thumbnail img, .up-d-story-img img');
        thumbnails.forEach(img => {
          const src = img.src || img.dataset?.src || '';
          const alt = img.alt || '';
          const parentLink = img.closest('a');
          const fullUrl = parentLink?.href || src;
          if (src && !attachments.some(a => normalizeUrl(a.downloadUrl) === normalizeUrl(fullUrl))) {
            console.log(`[UCE][Extract] Standalone thumbnail found: "${alt || 'image'}" at item #${itemIndex}`);
            attachments.push({ fileName: alt || 'image.png', downloadUrl: fullUrl, mimeType: 'image/*', fileSize: '', sender: currentSender, date: currentDate, source: 'thumbnail' });
          } else if (src) {
            console.log(`[UCE][Extract] Skipping duplicate thumbnail: "${alt || 'image'}" at item #${itemIndex} - URL already collected`);
          }
        });

        // --- Video meeting recap / transcript ---
        const itemText = item.textContent || '';
        if (MEETING_RE.test(itemText) && itemText.length > 40) {
          const parsed = parseMeetingCard(item, currentSender, currentDate, timestamp);
          if (parsed) {
            const dupe = transcripts.some(t =>
              t.body === parsed.body && t.date === parsed.date && t.time === parsed.time);
            if (dupe) {
              console.log(`[UCE][Meeting] Skipping duplicate meeting artifact at item #${itemIndex}`);
            } else {
              transcripts.push(parsed);
              console.log(`[UCE][Meeting] Captured ${parsed.kind} at item #${itemIndex}: "${parsed.title}" (${parsed.body.length} chars)`);
            }
            return; // handled; don't also record as a generic system message
          }
        }

        // --- Message content ---
        const messageEl = item.querySelector('[data-test="story-message"]');
        if (messageEl) {
          const text = extractMessageText(messageEl);
          if (text) {
            messages.push({ sender: currentSender, date: currentDate, time: timestamp, text, isNewSender });
            msgCount++;
          } else {
            console.warn(`[UCE][Extract] Empty message text at item #${itemIndex}, sender: ${currentSender}`);
          }
          return;
        }

        // System message
        let storyText = story.textContent?.trim();
        if (storyText && storyText.length < 1000) {
          // Clean UI noise from system messages
          storyText = cleanSystemMessage(storyText);
          if (storyText) {
            messages.push({ sender: '[SYSTEM]', date: currentDate, time: timestamp, text: storyText, isNewSender: true, isSystem: true });
            sysCount++;
          } else {
            console.log(`[UCE][Extract] Filtered out empty system message after cleaning at item #${itemIndex}`);
          }
        } else if (storyText) {
          console.warn(`[UCE][Extract] Skipped oversized system message at item #${itemIndex} (${storyText.length} chars)`);
        }
      });

      console.log(`[UCE][Extract] --- Extraction Summary ---`);
      console.log(`[UCE][Extract] User messages: ${msgCount}`);
      console.log(`[UCE][Extract] System messages: ${sysCount}`);
      console.log(`[UCE][Extract] Skipped items (no story): ${skippedCount}`);
      console.log(`[UCE][Extract] Attachments found: ${attachments.length}`);
      console.log(`[UCE][Extract] Meeting recaps/transcripts found: ${transcripts.length}`);
      console.log(`[UCE][Extract] Sender detection stats:`, senderDetectionStats);
      console.log(`[UCE][Extract] Attachment sources:`, attachments.reduce((acc, a) => { acc[a.source] = (acc[a.source] || 0) + 1; return acc; }, {}));

      if (attachments.length > 0) {
        console.log('[UCE][Extract] Attachment list:');
        attachments.forEach((a, i) => {
          console.log(`  ${i + 1}. [${a.source}] "${a.fileName}" (${a.mimeType || 'unknown type'}) ${a.fileSize || ''} - URL: ${a.downloadUrl ? a.downloadUrl.substring(0, 60) + '...' : 'MISSING'}`);
        });
      }

      if (transcripts.length > 0) {
        console.log('[UCE][Meeting] Transcript list:');
        transcripts.forEach((t, i) => {
          console.log(`  ${i + 1}. [${t.kind}] "${t.title}" - ${t.date} ${t.time} (${t.body.length} chars, ${t.participants.length} speakers)`);
        });
      } else {
        // Discovery aid: if the user expected transcripts, this dumps the
        // candidate DOM so the real selectors can be identified.
        console.log('[UCE][Meeting] No transcripts captured. If this conversation HAS video meetings, run:');
        console.log('[UCE][Meeting]   copy(window.__UCE_probeMeetings())');
        console.log('[UCE][Meeting] ...and share the output so the selectors can be updated.');
      }

      return { chatTitle, chatSubtitle, messages, attachments, transcripts };
    }

    // Discovery helper for when meeting cards are not detected. Dumps the
    // structure of story items that look meeting-related, so selectors can
    // be corrected against real markup.
    // PRIVACY: this output is meant to be SHARED (pasted into an issue or chat)
    // to fix selectors, so it must contain ZERO conversation content. It emits
    // structure only: tag names, classes, data-test attributes. Every text node
    // is replaced by a length placeholder, and every attribute that can carry
    // content or identifiers (href, src, alt, title, aria-label) is dropped.
    window.__UCE_probeMeetings = function () {
      const KEEP_ATTRS = ['class', 'data-test', 'role', 'aria-expanded', 'type', 'id'];

      function redactedSkeleton(node, depth) {
        if (depth > 6) return '…';
        if (node.nodeType === Node.TEXT_NODE) {
          const n = (node.textContent || '').trim().length;
          return n ? `«text:${n}»` : '';
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        const tag = node.tagName.toLowerCase();
        const attrs = KEEP_ATTRS
          .filter(a => node.hasAttribute(a))
          .map(a => ` ${a}="${node.getAttribute(a)}"`)
          .join('');
        const kids = Array.from(node.childNodes)
          .map(c => redactedSkeleton(c, depth + 1)).filter(Boolean).join('');
        return `<${tag}${attrs}>${kids}</${tag}>`;
      }

      const out = [];
      document.querySelectorAll('.up-d-story-item').forEach((item, i) => {
        const t = (item.textContent || '').replace(/\s+/g, ' ').trim();
        if (!MEETING_RE.test(t)) return;
        out.push({
          index: i,
          itemClass: item.className,
          dataTest: item.getAttribute('data-test'),
          // Which MEETING_RE keyword matched — the keyword itself, not context
          matchedKeyword: (t.match(MEETING_RE) || [''])[0],
          hasMeetingStructure: hasMeetingStructure(item),
          descendantClasses: Array.from(new Set(
            Array.from(item.querySelectorAll('*')).map(e => e.className).filter(c => typeof c === 'string' && c)
          )).slice(0, 40),
          dataTests: Array.from(new Set(
            Array.from(item.querySelectorAll('[data-test]')).map(e => e.getAttribute('data-test'))
          )),
          // Button labels are UI chrome, not conversation, and are essential
          // for auditing the click gate. Each is reported with its verdict.
          controls: Array.from(item.querySelectorAll('button,[role="button"]')).map(b => {
            const label = controlLabel(b);
            const v = isSafeToClick(b);
            return { label: label.slice(0, 60), wouldClick: v.ok, reason: v.why };
          }),
          skeleton: redactedSkeleton(item, 0).slice(0, 2000)
        });
      });
      console.log(`[UCE][Probe] ${out.length} meeting-like story items found (content redacted)`);
      // Single-use: remove itself after one diagnostic call so it does not
      // linger on the page as a scraping primitive for other scripts.
      try { delete window.__UCE_probeMeetings; } catch (e) { window.__UCE_probeMeetings = undefined; }
      return JSON.stringify(out, null, 2);
    };

    const data = extractFromDOM();
    if (!data || data.messages.length === 0) {
      console.error('[UCE] FATAL: No messages extracted from DOM');
      throw new Error('Could not find any messages. Are you on an Upwork chat page?');
    }

    logMemory('after-extraction');
    console.log(`%c[UCE] Extracted ${data.messages.length} messages, ${data.attachments.length} file attachments`, 'color:#14a800;font-weight:bold');
    ui.setDetail(`${data.messages.length} messages, ${data.attachments.length} files found`);
    ui.setProgress(40);

    // ============================================================
    // MEMORY CLEANUP: Unload images + strip Vue refs
    // ============================================================
    console.log('[UCE][Cleanup] Unloading images to free GPU memory...');
    document.querySelectorAll('#story-viewport img, .scroll-wrapper img').forEach(img => {
      img.dataset.originalSrc = img.src;
      img.src = '';
      img.srcset = '';
    });
    logMemory('after-image-unload');

    console.log('[UCE][Cleanup] Stripping Vue references from DOM...');
    document.querySelectorAll('.up-d-story-item').forEach(el => {
      delete el.__vue__;
      delete el.__vue_app__;
    });
    logMemory('after-vue-strip');
    await waitForMemory(0.7, 'post-cleanup');

    // ============================================================
    // PHASE 3A: Filter, format, and SAVE TEXT IMMEDIATELY
    // ============================================================
    console.log('%c[UCE] === PHASE 3A: Save text backup (crash-proof) ===', 'color:#14a800;font-weight:bold');
    ui.setStatus('Phase 4/5: Saving text backup...');

    // --- Filter out videos ---
    const VIDEO_EXT = ['.mp4', '.mov', '.avi', '.webm', '.mkv', '.flv', '.wmv', '.m4v'];
    const LOOM_RE = /loom\.com\/(share|embed)/i;

    const excludedFiles = [];
    let downloadableFiles = data.attachments.filter(att => {
      const name = (att.fileName || '').toLowerCase();
      const mime = (att.mimeType || '').toLowerCase();
      const url = (att.downloadUrl || '').toLowerCase();

      if (VIDEO_EXT.some(ext => name.endsWith(ext))) { excludedFiles.push({ ...att, reason: 'video extension' }); return false; }
      if (mime.startsWith('video/')) { excludedFiles.push({ ...att, reason: 'video mime type' }); return false; }
      if (LOOM_RE.test(url) || LOOM_RE.test(att.downloadUrl)) { excludedFiles.push({ ...att, reason: 'loom link' }); return false; }
      if (!att.downloadUrl) { excludedFiles.push({ ...att, reason: 'no download URL' }); return false; }

      return true;
    });

    // --- Deduplicate by URL ---
    const seenUrls = new Set();
    const preDedupCount = downloadableFiles.length;
    downloadableFiles = downloadableFiles.filter(att => {
      const urlPath = normalizeUrl(att.downloadUrl);
      if (seenUrls.has(urlPath)) {
        console.log(`[UCE][Filter] Dedup: skipping duplicate "${att.fileName}" (source: ${att.source})`);
        return false;
      }
      seenUrls.add(urlPath);
      return true;
    });

    console.log(`[UCE][Filter] Downloadable files: ${downloadableFiles.length} (deduped from ${preDedupCount})`);
    console.log(`[UCE][Filter] Excluded files: ${excludedFiles.length}`);
    if (excludedFiles.length > 0) {
      console.log('[UCE][Filter] Excluded file details:');
      excludedFiles.forEach((f, i) => {
        console.log(`  ${i + 1}. "${f.fileName}" - reason: ${f.reason}`);
      });
    }

    // --- Format text output ---
    function formatTxt(d, fileList) {
      const lines = [];
      lines.push('='.repeat(60));
      lines.push(`UPWORK CONVERSATION: ${d.chatTitle}`);
      if (d.chatSubtitle) lines.push(d.chatSubtitle);
      lines.push(`Exported: ${new Date().toLocaleString()}`);
      lines.push(`Total messages: ${d.messages.length}`);
      lines.push(`File attachments: ${fileList.length}`);
      lines.push(`Meeting recaps/transcripts: ${d.transcripts.length}`);
      lines.push('='.repeat(60));

      let lastDate = '';
      for (const msg of d.messages) {
        if (msg.date && msg.date !== lastDate) {
          lines.push('');
          lines.push(`--- ${msg.date} ---`);
          lines.push('');
          lastDate = msg.date;
        }
        if (msg.isNewSender) {
          lines.push(msg.time ? `[${msg.sender}] (${msg.time})` : `[${msg.sender}]`);
        }
        lines.push(msg.text);
        if (msg.isNewSender) lines.push('');
      }

      if (fileList.length > 0) {
        lines.push('');
        lines.push('='.repeat(60));
        lines.push('ATTACHED FILES');
        lines.push('='.repeat(60));
        fileList.forEach((f, i) => {
          lines.push(`${i + 1}. ${f.fileName} ${f.fileSize ? '(' + f.fileSize + ')' : ''} - from ${f.sender} on ${f.date}`);
        });
      }

      if (d.transcripts.length > 0) {
        lines.push('');
        lines.push('='.repeat(60));
        lines.push('VIDEO MEETING RECAPS & TRANSCRIPTS');
        lines.push('='.repeat(60));
        d.transcripts.forEach((t, i) => {
          lines.push('');
          lines.push(`--- ${i + 1}. ${t.title} [${t.kind}] ---`);
          lines.push(`Date: ${t.date || 'unknown'}${t.time ? ' ' + t.time : ''}`);
          if (t.participants.length) lines.push(`Speakers: ${t.participants.join(', ')}`);
          if (t.links.length) lines.push(`Links: ${t.links.join(' | ')}`);
          lines.push('');
          lines.push(t.body);
        });
      }

      return lines.join('\n');
    }

    const safeName = data.chatTitle.replace(/[^a-zA-Z0-9]/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);
    const txtOutput = formatTxt(data, downloadableFiles);
    const jsonOutput = JSON.stringify({ ...data, downloadableFiles, excludedFiles }, null, 2);

    console.log(`[UCE][Output] TXT length: ${txtOutput.length} chars`);
    console.log(`[UCE][Output] JSON length: ${jsonOutput.length} chars`);

    // --- IMMEDIATELY download TXT as crash-proof backup ---
    downloadBlob(
      new Blob([txtOutput], { type: 'text/plain;charset=utf-8' }),
      `upwork-chat-${safeName}-${dateStr}.txt`
    );
    console.log('%c[UCE] TEXT BACKUP SAVED - conversation is safe even if file downloads crash', 'color:#14a800;font-weight:bold');

    // Optional second backup. Off by default - see COPY_TO_CLIPBOARD above.
    if (COPY_TO_CLIPBOARD) {
      try {
        await navigator.clipboard.writeText(txtOutput);
        console.warn('[UCE][Privacy] Entire conversation copied to clipboard (COPY_TO_CLIPBOARD=true). Your next paste anywhere will contain it.');
      } catch (e) {
        console.warn('[UCE] Clipboard copy failed:', e.message);
      }
    } else {
      console.log('[UCE][Privacy] Clipboard copy skipped (COPY_TO_CLIPBOARD=false). Conversation saved to disk only.');
    }

    ui.setProgress(50);

    // ============================================================
    // PHASE 3B: Download files (isolated try/catch - crash-safe)
    // ============================================================
    let totalDownloaded = 0;
    let totalFailed = 0;

    if (downloadableFiles.length > 0 || data.transcripts.length > 0) {
      try {
        console.log('%c[UCE] === PHASE 3B: Package files + transcripts ===', 'color:#14a800;font-weight:bold');
        ui.setStatus('Phase 5/5: Downloading files and packaging ZIP...');

        // Load JSZip.
        //
        // We deliberately do NOT reuse a pre-existing window.JSZip. Any script
        // that ran earlier in this page (an extension, an XSS, a previously
        // pasted console snippet) could have defined it, and trusting it would
        // silently bypass the SRI pin below and hand that object the entire
        // conversation plus every attachment's bytes.
        if (window.JSZip) {
          console.warn('[UCE][Security] A window.JSZip already exists; ignoring it and loading a pinned copy instead');
          try { delete window.JSZip; } catch (e) { window.JSZip = undefined; }
        }
        {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
            // SRI: this script runs inside the authenticated upwork.com origin.
            // Without integrity, a compromised/MITM'd CDN gets full access to
            // the session. The browser refuses to execute on hash mismatch.
            script.integrity = 'sha512-XMVd28F1oH/O71fzwBnV7HucLxVwtxf26XV8P4wPk26EDxuGZ91N8bsOttmnomcCD3CS5ZMRL50H0GgOHvegtg==';
            script.crossOrigin = 'anonymous';
            script.referrerPolicy = 'no-referrer';
            script.onload = () => { console.log('[UCE][ZIP] JSZip loaded successfully (integrity verified)'); resolve(); };
            script.onerror = (e) => { console.error('[UCE][ZIP] FAILED to load JSZip:', e); reject(new Error('Failed to load JSZip from CDN')); };
            document.head.appendChild(script);
          });
        }

        // Verify what actually landed. If SRI failed, onload never fires and we
        // never get here; this guards the case where something else defined it.
        const JSZipLib = window.JSZip;
        if (typeof JSZipLib !== 'function') {
          throw new Error('JSZip did not load correctly (integrity failure or blocked CDN)');
        }

        const zip = new JSZipLib();
        zip.file(`conversation-${dateStr}.txt`, txtOutput);
        zip.file(`conversation-${dateStr}.json`, jsonOutput);
        const filesFolder = zip.folder('files');

        // Meeting recaps/transcripts as individual readable files
        if (data.transcripts.length > 0) {
          const tFolder = zip.folder('transcripts');
          const usedTranscriptNames = new Set();
          data.transcripts.forEach((t, i) => {
            const stem = safeZipName(
              `${String(i + 1).padStart(2, '0')}-${(t.date || 'undated')}-${t.title}`,
              `transcript-${i + 1}`
            );
            let name = `${stem}.txt`;
            let counter = 2;
            while (usedTranscriptNames.has(name)) name = `${stem}_${counter++}.txt`;
            usedTranscriptNames.add(name);

            const header = [
              `Title: ${t.title}`,
              `Kind: ${t.kind}`,
              `Date: ${t.date || 'unknown'}${t.time ? ' ' + t.time : ''}`,
              t.participants.length ? `Speakers: ${t.participants.join(', ')}` : '',
              t.links.length ? `Links: ${t.links.join(' | ')}` : '',
              '='.repeat(60), ''
            ].filter(Boolean).join('\n');

            tFolder.file(name, header + t.body);
          });
          console.log(`[UCE][ZIP] Added ${data.transcripts.length} transcript file(s) to transcripts/`);
        }

        const usedNames = new Set();
        const failedFiles = [];
        const totalFiles = downloadableFiles.length;

        // Download files in small batches with GC pauses
        for (let batchStart = 0; batchStart < totalFiles; batchStart += BATCH_SIZE) {
          const batchEnd = Math.min(batchStart + BATCH_SIZE, totalFiles);
          const batchNum = Math.floor(batchStart / BATCH_SIZE) + 1;
          const totalBatches = Math.ceil(totalFiles / BATCH_SIZE);
          console.log(`[UCE][Download] --- Batch ${batchNum}/${totalBatches} (files ${batchStart + 1}-${batchEnd}) ---`);
          logMemory(`batch-${batchNum}-start`);

          for (let i = batchStart; i < batchEnd; i++) {
            const att = downloadableFiles[i];
            const progressPct = 50 + Math.round(((i + 1) / totalFiles) * 40);
            ui.setDetail(`File ${i + 1}/${totalFiles}: ${att.fileName}`);
            ui.setProgress(progressPct);

            console.log(`[UCE][Download] ${i + 1}/${totalFiles}: "${att.fileName}" from ${att.downloadUrl.substring(0, 80)}...`);

            try {
              const fetchStart = Date.now();
              const response = await safeFetch(att.downloadUrl, `attachment "${att.fileName}"`);

              if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText}`);
              }

              console.log(`[UCE][Download]   Response: ${response.status} ${response.statusText}, Content-Type: ${response.headers.get('content-type')}, Content-Length: ${response.headers.get('content-length')}`);

              const buffer = await response.arrayBuffer();
              const fetchMs = Date.now() - fetchStart;

              // Handle duplicate names (name is sanitized against zip-slip)
              let name = safeZipName(att.fileName, `file-${i + 1}`);
              if (usedNames.has(name)) {
                const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : '';
                const base = name.slice(0, name.length - ext.length);
                let counter = 2;
                while (usedNames.has(`${base}_${counter}${ext}`)) counter++;
                const oldName = name;
                name = `${base}_${counter}${ext}`;
                console.log(`[UCE][Download]   Renamed duplicate: "${oldName}" -> "${name}"`);
              }
              usedNames.add(name);

              filesFolder.file(name, buffer);
              totalDownloaded++;
              console.log(`[UCE][Download]   OK: "${name}" (${(buffer.byteLength / 1024).toFixed(1)} KB, ${fetchMs}ms)`);
            } catch (err) {
              totalFailed++;
              const reason = err.name === 'AbortError' ? `Timeout after ${FETCH_TIMEOUT_MS}ms` : err.message;
              failedFiles.push({ fileName: att.fileName, url: att.downloadUrl, error: reason });
              console.error(`[UCE][Download]   FAILED: "${att.fileName}" - ${reason}`);
            }

            await new Promise(r => setTimeout(r, FILE_FETCH_DELAY_MS));
          }

          // Pause between batches for GC
          if (batchEnd < totalFiles) {
            logMemory(`batch-${batchNum}-end`);
            await waitForMemory(0.7, `batch-${batchNum}`);
            await new Promise(r => setTimeout(r, BATCH_PAUSE_MS));
          }
        }

        console.log(`[UCE][Download] --- Download Summary ---`);
        console.log(`[UCE][Download] OK: ${totalDownloaded}/${totalFiles}`);
        console.log(`[UCE][Download] Failed: ${totalFailed}/${totalFiles}`);

        if (failedFiles.length > 0) {
          console.warn('[UCE][Download] Failed files:');
          failedFiles.forEach((f, i) => {
            console.warn(`  ${i + 1}. "${f.fileName}" - ${f.error}`);
          });
        }

        // Generate single ZIP
        logMemory('pre-zip-generation');
        console.log('[UCE][ZIP] Generating ZIP...');
        ui.setDetail('Generating ZIP...');
        ui.setProgress(92);

        const zipStart = Date.now();
        const zipBlob = await zip.generateAsync({
          type: 'blob',
          compression: 'DEFLATE',
          compressionOptions: { level: 1 }
        });
        const zipMs = Date.now() - zipStart;
        console.log(`[UCE][ZIP] ZIP generated: ${(zipBlob.size / 1024 / 1024).toFixed(2)} MB in ${zipMs}ms`);

        downloadBlob(zipBlob, `upwork-export-${safeName}-${dateStr}.zip`);
        console.log('[UCE][ZIP] ZIP download triggered');

      } catch (downloadErr) {
        console.error('%c[UCE] FILE DOWNLOAD PHASE FAILED', 'color:red;font-weight:bold');
        console.error('[UCE] Error:', downloadErr.message);
        console.error('[UCE] Stack:', downloadErr.stack);
        console.log('%c[UCE] Your conversation TEXT was already saved in the earlier download!', 'color:#14a800;font-weight:bold');
        ui.setStatus('File downloads failed, but text was saved!');
        ui.setDetail(downloadErr.message);
      }
    } else {
      console.log('[UCE][Output] No downloadable files, text-only export');
      // Also download JSON
      downloadBlob(
        new Blob([jsonOutput], { type: 'application/json;charset=utf-8' }),
        `upwork-chat-${safeName}-${dateStr}.json`
      );
    }

    ui.setProgress(100);
    ui.setStatus('Export complete!');
    ui.setDetail(`${data.messages.length} messages, ${totalDownloaded} files exported`);

    console.log('%c[UCE] ========== EXPORT COMPLETE ==========', 'color:#14a800;font-weight:bold;font-size:14px');
    console.log(`[UCE] Messages: ${data.messages.length}`);
    console.log(`[UCE] Files downloaded: ${totalDownloaded}/${downloadableFiles.length}`);
    console.log(`[UCE] First message: ${data.messages[0]?.date || 'unknown'} - ${data.messages[0]?.sender || 'unknown'}`);
    console.log(`[UCE] Last message: ${data.messages[data.messages.length - 1]?.date || 'unknown'} - ${data.messages[data.messages.length - 1]?.sender || 'unknown'}`);
    console.log(`[UCE] First message length: ${data.messages[0]?.text?.length || 0} chars (content not logged)`);

    // Remove the probe helper unless the user actually needs it: leaving it on
    // window hands any script in the page a ready-made scraper, but deleting it
    // when no transcripts were found would destroy the very diagnostic we just
    // told the user to run. When kept, it is single-use (see above).
    if (data.transcripts.length > 0) {
      try { delete window.__UCE_probeMeetings; } catch (e) { window.__UCE_probeMeetings = undefined; }
    } else {
      console.log('[UCE] Diagnostic available for ONE call: copy(window.__UCE_probeMeetings())');
    }

    // Remove UI after 5 seconds
    setTimeout(() => ui.remove(), 5000);

  } catch (err) {
    console.error('%c[UCE] FATAL ERROR', 'color:red;font-weight:bold;font-size:14px');
    console.error('[UCE] Error:', err.message);
    console.error('[UCE] Stack:', err.stack);
    console.error('[UCE] Page state debug:');
    console.error('  URL:', window.location.href);
    console.error('  #story-viewport:', !!document.getElementById('story-viewport'));
    console.error('  .scroll-wrapper:', !!document.querySelector('.scroll-wrapper'));
    console.error('  .up-d-story-item count:', document.querySelectorAll('.up-d-story-item').length);
    console.error('  .up-d-room:', !!document.querySelector('.up-d-room'));
    console.error('  [data-test="room-title"]:', document.querySelector('[data-test="room-title"]')?.textContent);
    ui.setStatus('Export failed!');
    ui.setDetail(err.message);
    setTimeout(() => ui.remove(), 10000);
  }
})();
