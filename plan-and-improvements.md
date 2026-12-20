# Fox-Dash improvement plan

Status legend: `[ ]` planned, `[~]` partially implemented, `[x]` implemented. Priorities: **P1** high impact, **P2** next. Effort: **S** small, **M** medium, **L** larger.

This plan starts from `66ff8ac` on the `plan/dashboard-improvements` branch. Items are implemented one by one with focused commits.

## Start here (best value / effort)

`#5` Overview Issues filter, `#9` real CSV downloads, `#18` freshness strip, `#20` reconnect backoff, `#24` caching/compression, `#33` auth/logout hardening, `#38` CI checks.

## Operator workflow

- [ ] **1. "Changed since last visit" digest** `[P1·M]` — Overview banner/modal showing new/resolved alerts, online/offline changes, and token/energy deltas since the last visit.
- [ ] **2. Maintenance mode and alert snooze** `[P1·M]` — Per-unit maintenance windows and 1h/24h snoozes; suppress notifications while still collecting metrics and recording Activity.
- [ ] **3. Per-unit alert thresholds** `[P1·M]` — Override global temperature, disk, memory, and link-speed thresholds per Spark/NAS/host, inheriting defaults unless overridden.
- [ ] **4. URL-synced views and "Copy view link"** `[P1·M]` — Put ranges, filters, grouping, and selected cost model in the URL for Tokens, Cost, Energy, Activity, Temps, and Overview, so Back/Forward and shared links work.
- [x] **5. Fix Overview "Issues" filter** `[P1·S]` — Use the shared `fleetExceptions` plus health findings instead of checking only disk ≥90%; also let search match model, IP, role, and kind.
- [ ] **6. Saved views/presets** `[P2·M]` — Named filter presets such as "prod Sparks", "errors 24h", or a Tokens grouping/source view.
- [ ] **7. Consistent range selector + custom date range** `[P1·M]` — Align ranges across Tokens, Cost, Energy, and Temps and support a custom start/end date backed by server queries.
- [ ] **8. Fleet weekly report / print view** `[P2·M]` — One-click Markdown or print-friendly summary of alerts, availability, tokens, cost, energy, and benchmark highlights.

## Analytics and insight

- [x] **9. Download exports everywhere** `[P1·S]` — Add real `.csv` downloads with range/timestamped filenames for Tokens, Energy, Activity, and Cost; keep copy-to-clipboard as a secondary action.
- [ ] **10. Deeper Tokens exploration** `[P1·M]` — Searchable source/model filters, click a chart bucket or model to drill down, and clearly distinguish external sources from local endpoints.
- [ ] **11. Multi-model Cost compare** `[P1·M]` — Compare 2–4 explicitly selected hosted models side by side with blended cost, cache savings, monthly projection, and cheapest delta.
- [x] **12. Cost catalog visibility and refresh** `[P1·S]` — Show catalog source/age/stale state, provide a refresh button without reloading the page, and explain which providers are covered.
- [ ] **13. Energy budget, forecast, and alerts** `[P1·M]` — Monthly budget target, projected month-end bill from current pace, and notifications at 80%/100% of budget.
- [ ] **14. Unified efficiency KPIs** `[P2·M]` — Combine token, energy, and cost data for Wh per 1M generated tokens and $/1M tokens, with coverage/unknown caveats.
- [ ] **15. Activity markers on charts** `[P2·L]` — Overlay alert, benchmark, deploy, and maintenance events on token/energy/temperature charts; click a marker to jump to the event.
- [ ] **16. Data source and retention status panel** `[P1·M]` — Show last Fox-services/OpenCode/LiteLLM imports, cursors, errors, state-file sizes, and retention windows, with manual sync/clear per source.
- [ ] **17. Server-side history querying** `[P2·M]` — Query range/filter/grouping server-side with ETags/deltas so custom ranges and longer history don't inflate browser payloads.

## Real-time, reliability, performance

- [x] **18. Global freshness strip** `[P1·S]` — Header indicator for snapshot age, WebSocket state, and poll interval, plus consistent per-card "stale/partial" markers.
- [ ] **19. Shared SWR query cache** `[P1·M]` — Deduplicate polling of token/energy/history endpoints across Overview, Tokens, and Cost while keeping last data visible during refresh.
- [x] **20. Reconnect backoff and offline detection** `[P1·S]` — Replace fixed 2s reconnect with exponential backoff + jitter; listen to `online`/`offline` events and show the next retry state.
- [ ] **21. True offline read-only mode** `[P2·M]` — Cache the last snapshot and visited analytics locally so the installed PWA shows timestamped last-known data when API/WS is unavailable.
- [x] **22. Consistent loading/empty/error states** `[P1·S]` — Shared panel-state component and skeletons; failed refreshes should preserve prior data with a stale banner instead of blanking panels.
- [x] **23. Lazy-load heavy routes/bench dialogs** `[P1·M]` — Code-split Storage, Showcase, and benchmark pages; prefetch on nav hover; add bundle analysis and a size budget.
- [x] **24. HTTP compression and cache headers** `[P1·S]` — Add gzip/brotli and immutable long-cache headers for hashed `/assets`; use conditional requests for history APIs.
- [ ] **25. Synthetic demo mode** `[P2·M]` — A deterministic `/demo` fleet with Spark/Mac/NAS/host fixtures and seeded history for UI review, screenshots, and tests without hardware or secrets.

## Accessibility, mobile, UX polish

- [ ] **26. Chart keyboard navigation and data fallback** `[P1·M]` — Add roving focus with arrow/Home/End keys and Escape on stacked bars, plus a screen-reader-friendly data table for charts.
- [ ] **27. Accessibility audit + automated checks** `[P1·M]` — Add axe checks, verify contrast/focus across all four themes, add skip-to-content, and restore focus correctly after dialogs.
- [ ] **28. Touch-friendly charts and tables** `[P1·M]` — Tap-to-pin chart tooltips, sticky first columns in scrollable tables, and larger mobile hit targets.
- [x] **29. PWA manifest upgrades** `[P2·S]` — Shortcuts to Tokens/Activity/Kiosk, screenshots, `display_override`, and iOS standalone polish.
- [x] **30. Follow-system/scheduled theme** `[P2·S]` — Add an "Auto" theme using `prefers-color-scheme` and optionally time-of-day, while keeping the four manual themes.
- [x] **31. 12/24-hour and date-format preference** `[P2·S]` — Local formatting preference for Activity, chart ticks, tooltips, and Kiosk, independent of the configured time zone.
- [ ] **32. Cross-device preference sync** `[P2·M]` — Optionally sync per-browser preferences like theme, default ranges, cost model, and hidden sidebar with server settings.

## Security, operations, developer experience

- [x] **33. Harden auth and add visible logout** `[P1·M]` — Support an HttpOnly/SameSite cookie session or token exchange so the token isn't only in `localStorage`; add logout, clear-token UX, and failed-auth rate limiting while keeping bearer tokens for API clients.
- [ ] **34. Scoped read-only tokens/roles** `[P1·M]` — Separate admin actions from read-only viewer tokens for Kiosk, Home Assistant, and Glance; show the current role in the UI.
- [ ] **35. Config export/import backup** `[P2·M]` — Download a redacted configuration bundle (settings, sparks, tariffs, alert rules) and import with validation/preview; never include secrets by default.
- [x] **36. Diagnostics/self-check page** `[P1·M]` — Collector timings, last successes/errors, state-write failures, event-loop lag, config-directory disk usage, and a copyable diagnostics JSON.
- [ ] **37. Complete mutation audit trail** `[P2·M]` — Record edits/deletes, settings changes, resets/clears, imports, restarts, and token actions in Activity with source context.
- [x] **38. CI quality gates** `[P1·S]` — Add PR/push workflow running typecheck, build, tests, i18n checks, and bundle-size budget; add dependency update automation.
- [ ] **39. Expand command palette search** `[P2·M]` — Search models, IPs, alerts/events, and benchmark runs with contextual actions and recent/favorite destinations, not just navigation commands.
- [ ] **40. Retention and quota controls** `[P2·M]` — Configurable retention for history, events, and imported snapshots, with visible disk usage and safe pruning previews.
