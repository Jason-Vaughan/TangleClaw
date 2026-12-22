# Safely upgrading Codex while TangleClaw is running

Replacing a global `@openai/codex` install while an older Codex app-server is
still alive can strand that daemon on the replaced executable. A later
`turn/start` may then fail with an invalid-working-directory or “Operation not
permitted” error even though the new CLI itself starts normally.

The safe boundary is simple: finish and close every Codex session before npm
replaces the package. Never force-kill an active turn to reach that boundary.

## Upgrade procedure

1. In TangleClaw, identify every live Codex session. Stop dispatching new work
   to those lanes.
2. Let each active turn finish. Read its final transcript and complete any
   required handoff, workload, or Switchboard acknowledgement.
3. Close each drained session through TangleClaw's normal End/Finalize control.
   If a turn is still active or its state is uncertain, wait or resolve that
   session first; do not use `kill`, `pkill`, or `kill -9`.
4. From the TangleClaw checkout, run:

   ```sh
   node scripts/codex-upgrade-drain.js
   ```

   Exit `0` and `SAFE` mean no Codex CLI or app-server process remains. Exit
   `2` lists the processes that still block replacement and confirms that the
   checker sent no signals. `--json` emits the same result for automation.
5. Only after the checker reports `SAFE`, upgrade Codex:

   ```sh
   npm install -g @openai/codex@latest
   ```

6. Verify the new CLI version, then launch fresh Codex sessions through
   TangleClaw. Fresh launches create fresh app-server daemons from the new
   executable; do not reuse a daemon that predates the upgrade.

## If the package was already replaced

Pause new dispatches. Do not force-kill a daemon that may own an active turn.
Let reachable turns finish and close them normally. For a session already
showing `turn/start` working-directory failures, inspect its pane/transcript to
confirm it is idle, complete its continuity handoff, and end it through
TangleClaw. Run the drain checker until it reports `SAFE`, reinstall or verify
the intended Codex version, and relaunch a fresh session.

The checker deliberately does not decide that a turn is idle and never sends a
signal. TangleClaw's session lifecycle and the operator's transcript review are
the authority for closing work; the script proves only the final process-free
upgrade boundary.
