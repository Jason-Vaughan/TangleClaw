# Troubleshooting

The refusals and stalls an operator meets most, and what each one means.

## Password prompts and refusals

**Delete or detach project** asks before it acts. Detach a project to take it out of TangleClaw and keep its files; delete a project to remove its files too.

A destructive action asks for the delete password, when one is set. A `403 LOGIN_GATE_REQUIRED` means the install is open and the action grants authority, so it needs a signed-in operator: turn the login on, sign in, and send the request again. A `409 GATE_FALLBACK` means TangleClaw's login has stood down behind Caddy's password. Fix the login, then run `node scripts/gate-fallback.js --undo` at a terminal on the machine. In both cases nothing was changed.

## Port conflicts

**Ports** in the header opens the **Ports panel**: every lease by project, and leases whose owner is no project yet, to import or to ignore.

Every port goes through PortHub. A `409 PORT_CONFLICT` names the project that holds the port; a `409 PORT_IN_USE` names a process listening without a lease. Pick another port in the same range, or add `adoptListener` when the listener is your own. TangleClaw asks the machine about the port at each request, so this works with the port scanner off; the scanner (`portScannerEnabled`) keeps the list of unleased listeners that `GET /api/ports` returns.

## Folder trust dialogs

An engine that asks whether to trust the project folder blocks the launch until answered. With `acceptFolderTrust` on, TangleClaw records the folder as trusted in the engine's own file before the launch, where it can, and answers the dialog with the engine profile's declared keys if it is positively observed in the pane all the same. With it off, the launch waits until someone answers the dialog in the session's terminal. Only the Operator decides this setting (a project's own session is refused with `403 OPERATOR_ONLY`), and the home folder, the disk root, the projects folder and every folder above one of them are never written as trusted, whatever the setting says.

## A session that will not wake

A session reads Ready but does not pick up a message when its pane is not at a prompt, when its composer holds an operator's draft, or when its engine thread cannot be identified. The peer route and `tc message status` report the exact reason; the wake monitor retries by itself once the pane is at rest.

**Switchboard message waiting** appears after at least two checks at least 90 seconds apart find the same actionable message waiting for a nudge. The listener can still be working. A busy CLI may need time. If the monitor cannot read the CLI or confirm an empty prompt, check it yourself before assuming there is a draft.

1. In the project session or Admin-PM, choose **Inspect CLI** if available. It brings the connected terminal into view without typing or moving focus into it. If privacy masking is on or the terminal cannot be verified, review the session manually when safe.
2. Let any work finish. Save any text you want to keep before clearing the line yourself.
3. Wait for the next wake check. The warning clears after a successful nudge even if the message still needs a reply. It also disappears when the monitor loses current evidence, so check the inbox if you need to confirm delivery.

## The dashboard says the checkout is not main

**Dashboard notices** appear when something needs you, each with its own button: a newer version, a server that runs old code, a checkout that is behind, a missing login, old hooks, a changed Caddyfile.

The live install serves whatever branch its checkout is on. The banner names the branch, the commits not pushed and whether origin was fetched; switch the checkout back to main and restart to clear it.

## Finding the setting behind a behaviour

Search the knowledge base for the behaviour; the settings registry is indexed beside the guides, so the answer names the setting, its default, its routes and the page that explains it.

If something gets in your way and no setting explains it, **Report Friction** in the Fleet View (the flag) records what kind of trouble it was and one line about it, for the operator to take up or dismiss. You may close the dialog while a line is still being sent. If the server then refuses the line, the dialog comes back on its own with that line and the reason, ready to fix and send again. If you are already typing in another field when the refusal arrives, a notice beside your work says so instead, so your typing is not interrupted: **Bring it back** opens the dialog with the refused line, and **Dismiss** lets it go. If you have already opened a fresh line by then, the fresh line stays as you typed it and the earlier refusal is shown beside it, naming the line that was not recorded.

## Finding a `tc` command

`tc` is the command a session uses in its own terminal: to read its mail, report its work, watch its quota or publish a document. Help inside TangleClaw has a topic named **tc Command Reference** with every command and flag of the installed version. Open Help and choose that topic, or search for `tc` and a word such as `message` or `usage`. In a session's terminal, `tc --help` prints the list and `tc <verb> --help` one entry of it.
