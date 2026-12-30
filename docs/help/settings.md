# Settings

Where TangleClaw's settings live, how to change them, and which ones need care. Every setting named here has an entry in `docs/settings-registry.json`, the single source of truth the in-product help searches; the [Configuration Reference](../configuration-reference.md) holds the long-form detail.

## Global settings

The gear in the header opens **Global settings**, with a search and one tab per area. **Global Rules** in the header opens the **Global rules editor**, for the rules that apply to every project and for the startup prompt.

Global settings live in `config.json` under the TangleClaw home directory and apply to every project on the install. Each entry says how its setting is changed and names the routes that really return and save it. Most are read with `GET /api/config` and changed with `PATCH /api/config`, or from the dashboard's gear menu (Settings). `PATCH /api/config` answers 200 for a field it does not store, so a 200 alone does not mean a setting was saved: read it back. Most settings take effect at once. The listener settings (`serverPort`, `ttydPort`, `bindAllInterfaces`, `httpsEnabled`, `httpsCertPath`, `httpsKeyPath`, `ingressMode`) take effect after a restart, and the save that changes one answers `requiresRestart: true`. The few read once at start (`logLevel`, `updateCheckIntervalMs`, `modelStatusIntervalMs`) need a restart as well. What Caddy serves (`publicDomain` and the settings whose names begin with `caddy`) changes when the Caddyfile is generated again with `node scripts/ingress-cutover.js --to caddy`.

The registry classifies each setting by exposure: `ui` settings have a dashboard control, `api` settings are set through the routes only, `file` settings are set by hand in the file the entry names because no settings route saves them, and `internal` settings are written by TangleClaw itself and are listed for completeness, never as something to edit. Each setting also carries a risk level: `safe` (reversible from the same control), `sensitive` (changes who can reach TangleClaw or its machine, what runs or is spent on your behalf, or a credential) or `destructive` (can lose data or end work that cannot be resumed; no setting carries this today). An entry with no stored default says so, and its text says what happens while the setting is absent.

## Project settings

**Project settings** has the tabs Engine & Launch, Fleet & Authority, Rules & Wrap, and Advanced. **Save Properties** saves the changes; **Save & Launch / Restart Session** also starts the session anew with them.

**May merge PRs** is under **Fleet & Authority**. It starts off, including for projects previously allowed by name. Sign in as the Operator, check the repository shown, then toggle the switch and confirm. The server saves and audits the decision immediately, independently of **Save Properties**. Turn it off to revoke permission before the next merge. If the check fails, reopen settings to verify the saved decision.

Only a standalone project with a unique registered checkout and readable Git origin qualifies. The `gh` and `curl` wrappers check the active launch, checkout and repository for each merge. A changed identity makes the grant inactive. Revoke the old grant before enabling the new one. Fleet roles, review holds and merge-method restrictions still apply. Editing `project.json` cannot grant permission.

Most project settings live in the project's own `.tangleclaw/project.json` and apply to that project's sessions. Most are changed with `PATCH /api/projects/:name`, or from Project Settings (the gear on a project card or the `#/settings` route in the Fleet Shell); only the Operator may change `acceptFolderTrust` (a project's own session is answered `403 OPERATOR_ONLY`). `GET /api/projects/:name` returns many of them, not all: an entry that does not name it can be read only in the file. Some settings, such as `testCommand`, are set only by hand in that file, and `PATCH` ignores them without saying so. A project's own session can read and write that file directly, so a project setting is never a security boundary against the project itself.

## Secrets and internal values

Four values are secrets. They are the delete password, the admin password hash, the service token and Admin-PM's own access token (`apiToken` inside `master`). The registry and the help never carry them, and `GET /api/config` leaves them out. Only the service token can be read back: Settings shows it to a signed-in operator on request. Internal settings such as `setupComplete` and `loginOptOutAt` are records TangleClaw writes about itself. If a value looks wrong, correct it through the flow that writes it rather than by hand.

## HTTPS and remote access

Two ingress modes exist. In `direct` mode TangleClaw serves its own port and, when `httpsEnabled` is on with a certificate and key path, its own HTTPS. In `caddy` mode Caddy fronts the server on `caddyHttpsPort` and owns TLS. Two locks can stand in front of the dashboard then. One is TangleClaw's own login, which is asked for while `authEnabled` is on. Switching it off takes effect only if TangleClaw can see in the Caddyfile that no site beyond `localhost` lets another machine in without a password; otherwise the login keeps asking. The other is a password that Caddy itself asks for, wherever its Caddyfile holds one. The cutover script writes one if `authEnabled` is on, a Caddy user and password are stored, and TangleClaw's login does not guard the door by itself yet, as before the first account exists. `scripts/gate-fallback.js` puts one in place when the login is broken. Switching `authEnabled` does not change the Caddyfile. Switch modes with `node scripts/ingress-cutover.js`, because a changed `ingressMode` alone moves neither the ports nor the Caddyfile. In `caddy` mode `publicDomain` adds an ACME site on 443 and `caddyTailnetHost` adds a gated site on the canonical tailnet name. Links TangleClaw builds for a remote operator use the configured public domain or tailnet host, never a request header. `bindAllInterfaces` opens the raw Node listener to every interface and is the deliberate opt-out from the secure default. It is ignored in `caddy` mode, which is the preferred way to reach the dashboard from elsewhere.

## Login and operator proof

In Settings, **View-only access** lists the sessions that ask for view-only access: they can look at the dashboard but change nothing. Approve access for a limited time with your password, decline it, or end it at once.

Three pages belong to the login. **Create your account** makes the first account on a new install. **Sign in** asks for the user name and password. **Use a recovery code** sets a new password when you use one of the recovery codes you saved; each code works once.

`authEnabled` turns the login gate on. While it is off the install is open: the dashboard is recognised by its request shape, and every action that grants or widens authority over sessions (approving rules, granting coordinator or reviewer roles, minting a release lease) is refused until a signed-in operator asks for it. Turn the login on, sign in, and send the request again. `serviceTokenEnabled` adds a bearer-token gate to the machine-to-machine routes.

## Finding a setting

The **?** in the header opens the **Help drawer**: a search of the help, a list of topics, and a switch that hides private details while you share your screen. **Show me** in an answer opens the place it talks about.

Search the knowledge base for the setting's name or what it does; every registry entry is its own addressable section, so a query such as "change the default engine" returns the setting, its default and its routes alongside the guide that explains it.
