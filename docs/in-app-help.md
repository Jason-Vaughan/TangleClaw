# In-app help

The **?** button at the top of the dashboard opens Help. On a phone in Fleet
View it is in the `⋮` menu. Fleet View also has the same Help as the last
workspace tab. Help reads; it never changes a setting, and never
starts or stops a session.

## Search

Type a question to search the manual that shipped with this version. With the
help API (`/api/v6/help/*`) on the server, Help also lists every topic, opens a
result in its page, and includes one entry for each setting. A server without
those routes can still search the manual, and Help says which parts it cannot
offer there.

## The ? beside a setting

In Global Settings and Project Settings, select **?** beside a marked setting
to see what it does. Where available, Help also shows the current value,
the default and whether the value comes from the built-in default, the
installation or this project. For **Eval audit mode**, Help provides details about
the setting without showing its current value. For a secret, it shows only
whether a value is set. It includes a risk level when the registry gives one.

## Show me

**Show me** opens the right window and tab, scrolls to the control and puts a
ring around it. Press **Done** or Escape to take the ring away.

- If another window is open, Show me asks you to close it first, so nothing you
  typed there is lost.
- For a project setting it asks which project, unless you have only one.
- For the Admin Fleet and the Advisor it points at the button and does not
  press it, because opening either one starts a session.

Page code can use the same action:

```js
await tcUiSpotlight('global.theme', { caption: 'Change the colours here' });
await tcUiSpotlight('project.tags', { project: 'My project' });
await tcUiSpotlight('tab.global.security');
await tcUiSpotlight('panel.ports');
```

It answers `{ ok: true }`, or `{ ok: false, reason, message }`. It accepts only
names it knows: the settings listed in `SETTINGS` in `public/help-ui.js`, and
the `data-tc-tab` and `data-tc-panel` names in `public/index.html`. To add a
setting, put `data-tc-setting="<registry key>"` on its form group in
`public/ui.js` and add the key to that list.

## Hide private details for screen sharing

The switch at the bottom of Help covers folder paths, account and machine names,
email addresses, and tailnet and home network addresses on the dashboard: solid grey
over text, dots in fields and tooltips. The choice is kept in this browser, and the **?** button is
outlined while it is on.

The fields and lines that are known to hold such details are always covered: the
signed-in name, project and shared folders, the reason a project's folder could
not be read, and the host, SSH user, key and folder of an OpenClaw connection. In
other text it covers what it can recognise, so look over the page before you
share it. It does not cover:

- terminals, because they draw their own text
- pictures
- the browser's address bar, or the address shown when you point at a link
- pages other than the dashboard, such as a session opened in its own tab
- the rest of a path after a space, when the path stands in a sentence
- a machine name on its own, unless it is part of an address on the page or stands
  where a connection's host is shown
- project names, or other private words it has no way to recognise

## What keeps Help true

Tests compare the documentation with the code on every pull request, also on one
that changes only documents. They take commands from what `tc` declares, operations from the
server's own route table, and flags and controls from the code as it is written. Something
new, gone or renamed there fails until somebody has written it down. The limits are below.

| Compared | With | The list that belongs to it |
|---|---|---|
| The `tc` commands and flags | the section of their verb in `docs/tc-cli-reference.md` | `docs/cli-help-index.json` |
| The operations the server answers | the section of their family in `docs/api-guide.md` | `docs/api-route-index.json` |
| The buttons, fields, tabs, panels and dialogs in the dashboard's files | the section that names their screen | `docs/ui-surfaces.json` |
| The settings with a default in the code, and the routes an entry names | the entry, shown in Help | `docs/settings-registry.json` |
| The guides in the folder `docs/help/`, with their headings | the manual's list and the export for the website | `docs/manual-manifest.json` |

They also search Help once for each `tc` verb, family of operations and screen, as a
person and as an agent, and require the section that describes it. They do not search
for each single subcommand, flag or control.

**When a control changes,** the test names the entry to correct. Read the section of
that screen again. Then put the digest the test shows into `checked`, with a few
words on what the section says of the screen. A general reason such as "no change
needed" is refused.

**What the tests cannot see:**

- a flag, or the words on a control, that the code puts together or fetches only while it runs
- an address answered outside the route table, when the code puts it together
- a control that does something else than before under the same words
- the single options of a selection field
- two controls on one screen that are alike in everything: they are counted, not told apart
- whether a command makes use of a flag that only its own code lets through; where several commands share the code, each is run and checked
- an example in a code block of the command reference
- whether a description is right, and the order and values of arguments
- whether the website has published the export

Those stay with the author and the reviewers. The tests are
`test/release-docs-parity.test.js` and `test/release-docs-parity-routes.test.js`. To
list only the differences of the commands, without a test run:

```sh
manifest=$(mktemp)
node bin/tc help --json > "$manifest"
node scripts/cli-docs-parity.js --manifest "$manifest"
```
