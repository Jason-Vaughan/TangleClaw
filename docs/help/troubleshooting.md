# Troubleshooting

The refusals and stalls an operator meets most, and what each one means.

## Password prompts and refusals

A destructive action asks for the delete password; a `403 LOGIN_GATE_REQUIRED` means the install is open and the action grants authority, so it needs a signed-in operator; a `409 GATE_FALLBACK` means TangleClaw's login has stood down behind Caddy's. Turn the login on, sign in, and send the request again. Nothing was changed.

## Port conflicts

Every port goes through PortHub. A `409 PORT_CONFLICT` names the project that holds the port; a `409 PORT_IN_USE` names a process listening without a lease. Pick another port in the same range, or add `adoptListener` when the listener is your own. The port scanner (`portScannerEnabled`) is what finds unleased listeners.

## Folder trust dialogs

An engine that asks whether to trust the project folder blocks the launch until answered. A project with `acceptFolderTrust` on lets TangleClaw answer, using the engine profile's declared keys, only after the dialog is positively observed in the pane. Otherwise the launch waits in the Recovery panel for the operator.

## A session that will not wake

A session reads Ready but does not pick up a message when its pane is not at a prompt, when its composer holds an operator's draft, or when its engine thread cannot be identified. The peer route and `tc message status` report the exact reason; the wake monitor retries by itself once the pane is at rest.

## The dashboard says the checkout is not main

The live install serves whatever branch its checkout is on. The banner names the branch, the commits not pushed and whether origin was fetched; switch the checkout back to main and restart to clear it.

## Finding the setting behind a behaviour

Search the knowledge base for the behaviour; the settings registry is indexed beside the guides, so the answer names the setting, its default, its routes and the page that explains it.
