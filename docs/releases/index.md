# Release notes

Known issue since v6.8.27: in the launch modes Interactive and Full Auto, Codex's sandbox gives the commands of a Codex 0.180.0 session no network access, with Codex's standard settings. So a start can wait for an approval or not become ready, and a message can stay unread. Since v6.8.29 TangleClaw names the sandbox as the cause; it does not open it ([#4344](https://github.com/Jason-Vaughan/TangleClaw/issues/4344), [#4367](https://github.com/Jason-Vaughan/TangleClaw/issues/4367)). Sessions in the launch mode Bypass are not affected. In v6.8.29 the launch dialog followed the installation default. When that default was another engine, Codex projects lacked the sandbox note. Starting in v6.9.0 it follows the project's engine (#4302).

On busy computers, earlier versions could pause while reading session screens. Version 6.9.1 moves routine session peeks and status checks into the background (#4417) and delays connection alerts during short stalls (#4418). The live hour had no pauses of a second or more. A full hour under heavy load is still needed to assess pane reads and inbox processing (#4419). The median response time for usage totals at the proxy was 51.1 ms, above the target of under 50 ms (#4395).

Version 6.9.2 reuses unchanged usage responses. Live measurements on the server and proxy are pending (#4395).

## Current release

- [v6.9.2 — Live Terminals, Searchable CLI Help and Switchboard Warnings](v6.9.2.md)

- [v6.9.1 — Background Pane Reads, Connection Alerts and Cross-Fleet Messages](v6.9.1.md)

- [v6.9.0 — Searchable Help, a Privacy Switch and Admin Fleet Controls](v6.9.0.md)

- [v6.8.29 — TangleLens Answers From the Published Reports, "Verified" Means One Passage Holds the Whole Question, and One Table for All Releases](v6.8.29.md)

- [v6.8.28 — A Fleet's Board and Reports Show Only Its Own Work, a Stopped Wrap Stays Visible, and Shorter Pauses When Codex Starts](v6.8.28.md)

- [v6.8.27 — Codex 0.180.0 Starts by Itself in Trusted Folders, a Faster First Project List, and Clear Answers About Launch Modes](v6.8.27.md)

- [v6.8.26 — Codex 0.180.0 and Grok 1.0.116 Start by Themselves, Model Lists From the Installed Engines, and Named Pauses](v6.8.26.md)

- [v6.8.25 — A Password for Every Stop in the Sidebar, Corrected Usage Totals, and Clear Answers for Unreadable Pages](v6.8.25.md)

- [v6.8.24 — A Server That Types Without Stopping, Launches That Always Begin, and Phone Layouts](v6.8.24.md)

- [v6.8.23 — A Server That Keeps Answering, a Phone-First Fleet View, and Decisions That Reach People](v6.8.23.md)

- [v6.8.22 — Hands-Off Release Finish, Safer Test Runs, TangleLens and Phone Fixes](v6.8.22.md)

- [v6.8.21 — Waiting-Decision Notices, Reviewer Role Grants, Steadier Layout, and Required Medium Tests](v6.8.21.md)

- [v6.8.20 — Fleet Conversion API, Release Leases, Codex Wake Recovery, and Folder Trust](v6.8.20.md)

- [v6.8.19 — Roadmap Visibility, Browser QA, Launch Reliability, and Fleet UX](v6.8.19.md)

- [v6.8.18 — Decision Surfacing, Admin Fleet, Mobile Reliability, and Governance](v6.8.18.md)

- [v6.8.17 — Fleet UX, tmux Resilience, Accessibility, and CI Hygiene](v6.8.17.md)

- [v6.8.16 — Codex Startup Reliability and Test Suite Stability](v6.8.16.md)

- [v6.8.15 — Codex Compatibility, Roadmap Parity, and Launch Reliability](v6.8.15.md)

- [v6.8.14 — Governed Fleet, Launch Reliability, and UI Refinements](v6.8.14.md)

- [v6.8.13 — Core Tabs, Admin Fleet, and Launch Reliability](v6.8.13.md)

- [v6.8.12 — Fleet provisioning, Medusa codecs, and reliability fixes](v6.8.12.md)

- [v6.8.11 — Fleet lifecycle, launch reliability, and chat refinements](v6.8.11.md)

- [v6.8.9 — Coordinator refresh compatibility and legacy recovery](v6.8.9.md)

- [v6.8.8 — Governed fleet lifecycle, wake safety, and Admin Fleet refinements](v6.8.8.md)

- [v6.8.7 — Workspace publishing, reliability fixes, and release test hardening](v6.8.7.md)

- [v6.8.6 — Reliable release evidence, fleet safety, and CLI improvements](v6.8.6.md)

- [v6.8.5 — Fleet succession, Advisor controls, and workspace reliability](v6.8.5.md)
- [v6.8.4 — Local Aider models, reliable wake delivery, and fleet template cleanup](v6.8.4.md)
- [v6.8.3 — Fleet administration, Advisor controls, and responsive Chat](v6.8.3.md)
- [v6.8.2 — Model retirement safety, global-rules receipts, and Codex SQLite recovery](v6.8.2.md)
- [v6.8.1 — Live audience Q&A and the Palo Alto meetup stage](v6.8.1.md)
- [v6.8.0 — Grounded TangleLens reports, copilot, and dual-monitor stage](v6.8.0.md)
- [v6.7.5 — Fleet settings, Grok chat reliability, and Admin Fleet isolation](v6.7.5.md)
- [v6.7.4 — Fleet Shell responsiveness, connection saturation, and OpenClaw startup efficiency](v6.7.4.md)
- [v6.7.3 — Scanner throughput, reliable V6 polling, and OpenClaw update checks](v6.7.3.md)
- [v6.7.2 — Grok wake reliability and v6 Chat startup recovery](v6.7.2.md)
- [v6.7.1 — Grok usage parsing and incident visibility, Fleet Shell waiting panel reliability](v6.7.1.md)
- [v6.7.0 — Native xAI Grok Build engine support](v6.7.0.md)
- [v6.6.11 — Asynchronous engine monitors and event-loop responsiveness](v6.6.11.md)
- [v6.6.10 — Fleet Shell chat reliability and AI usage visibility](v6.6.10.md)
- [v6.6.9 — Fleet sprint visibility and Fleet Shell reliability](v6.6.9.md)
- [v6.6.8 — Fleet workspace isolation, full-page settings, and coordinator tools](v6.6.8.md)
- [v6.6.7 — Global Settings workspace, memory backups, and connection stability](v6.6.7.md)
- [v6.6.6 — Fleet-isolated sprint data, provisioning hardening, and closed-loop Kaizen](v6.6.6.md)

## Recent releases

- [v6.8.10 — Automated wraps, reliable capture, and fleet fixes](v6.8.10.md)

- [v6.6.5 — Sprint reporting, intake traceability, and the V6 feature showcase](v6.6.5.md)

- [v6.6.4 — Engine failover, delegate succession, lifecycle progress, and settings parity](v6.6.4.md)

- [v6.6.3 — Fleet policies, safer parallel waves, and project-management helpers](v6.6.3.md)

- [v6.6.2 — Interactive choices, per-engine health indicators, V6 chat refinements, and scratch-server reliability](v6.6.2.md)

- [v6.6.1 — TCC-bootstrapped Codex startup, offline conversation history, and V6 layout fixes](v6.6.1.md)

- [v6.6.0 — Fleet Pack schema v1.1, control-plane merge broker verification, ephemeral launch-secret scrubbing, and website dependency/deploy hygiene](v6.6.0.md)

- [v6.5.12 — Mechanical fleet parallelization, non-blocking async session launch, engine state convergence, and Medusa wake fixes](v6.5.12.md)

- [v6.5.11 — V6 Workspace Five-Tab UX Architecture Audit and a cohesive Sprint & Cars layout](v6.5.11.md)

- [v6.5.10 — Sub-100ms V6 navigation caching, animated ellipsis loading indicators, and Engine Usage pop-up fixes & card layout](v6.5.10.md)

- [v6.5.9 — Session launch preflight, offline session hero, sidebar actions & Start Fleet, full-page Settings model picker, and Admin Fleet V6 Chat & uploads](v6.5.9.md)

- [v6.5.8 — Critical runtime reliability, chat correctness & macOS APFS disk telemetry](v6.5.8.md)

- [v6.5.7 — Under the Hood traffic filter, scroll pinning, and multi-tab fleet sync](v6.5.7.md)

- [v6.5.6 — Two-way Gobble & Fill chat pane resizers and a sticky Under the Hood toggle](v6.5.6.md)

- [v6.5.5 — Eliminate false-positive V6 Working/busy indicators and fix TCC-proxy scrollback capture](v6.5.5.md)

- [v6.5.4 — V6 scroll & chat reachability restoration, per-engine next-reset countdown, and Gate 4 post-sprint report enforcement](v6.5.4.md)

- [v6.5.3 — Charter & Roadmap release classification, Kaizen reports catalog, full-width chat, and Wizard/UTH fixes](v6.5.3.md)

- [v6.5.2 — Full-viewport V6 layout, 3-pane resizers, generic overview, TCC bootstrap recovery, and targeted Medusa wakes](v6.5.2.md)

- [v6.5.1 — Waiting-On drill-downs, an automated CLI usage probe, the official brand palette, Under the Hood polish, and the Admin Fleet](v6.5.1.md)

- [v6.5.0 — Rich link unfurling and inline media previews, a Portable Fleet Template JSON Spec, and an Update button that backs up local changes](v6.5.0.md)

- [v6.4.1 — A unified Waiting-On panel, composer polish, the native Release-First Roadmap, an onboarding wizard, mobile/foldable polish, and persistent macOS Full Disk Access](v6.4.1.md)

- [v6.4.0 — A car gate matrix and train launch, consolidated train reports, a sprint setup gate, and fail-closed fleet isolation](v6.4.0.md)

- [v6.3.0 — A workspace mode bar and wizard launcher, live sprint routes, the running engine on member badges, and a Medusa registry cache](v6.3.0.md)

- [v6.2.10 — Clickable links, attachment previews, a verbosity filter, Force Send and a three-engine usage meter](v6.2.10.md)

- [v6.2.9 — Switchboard traffic Under the Hood, a Medusa indicator, chat polish and Medusa fleet isolation](v6.2.9.md)

- [v6.2.8 — Chat history search and Recents, renaming a member from the chat, and the Open Hood link fix](v6.2.8.md)

- [v6.2.7 — A Fleet Shell link on every Classic page, a four-icon sidebar and a higher-contrast chat](v6.2.7.md)

- [v6.2.6 — Telemetry and the chat header in one condensed row](v6.2.6.md)

- [v6.2.5 — The active lane marked in the Fleet sidebar and a one-row icon chat toolbar](v6.2.5.md)

- [v6.2.4 — Chat replies after tool lines, Show Fleet in the chat, a busy timer and project version and branch badges](v6.2.4.md)

- [v6.2.3 — Chat replies as bubbles, chat attachments, inline session start and the Medusa-PM contract fallback](v6.2.3.md)

- [v6.2.2 — Fleet View sidebar, Project Delegate Chat and the Medusa update chip fix](v6.2.2.md)

- [v6.2.1 — Full-stack soak, adversarial chaos and browser E2E qualification, and the dashboard startup fix](v6.2.1.md)

- [v6.2.0 — Multi-train simulator, external providers, Advisor, Medusa v2 compact wire and OS sandboxing](v6.2.0.md)

- [v6.1.0 — Bounded self-healing, operating profiles, wave scheduler, grounded assistants and knowledge base](v6.1.0.md)

- [v6.0.1 — Live Fleet Shell data, conversation detail, and Classic View switching](v6.0.1.md)

- [v6.0.0 — Unified v6 platform: project/fleet hierarchy, native conversation layer, closed-loop Kaizen, fleet-first UI shell, project charters, rich reports & search, and guided GitHub integration](v6.0.0.md)
- [v5.74.0 — Model + effort picker, boundary model-switch admission, and Aider fleet qualification](v5.74.0.md)
- [v5.73.0 — Linux systemd companion stack, service reloads, and Medusa drift notifier](v5.73.0.md)
- [v5.72.0 — Fleet authority, engine resilience, and release automation](v5.72.0.md)
