# Fleets and roles

How a set of projects becomes a fleet, who coordinates it, and which roles carry authority.

## Admin-PM

**Admin Fleet** in the header opens Admin-PM's chat and, under the hood, its terminal. The gear there opens **Admin Fleet Settings**.

Open **Under the Hood** to inspect Admin-PM or Advisor. Both terminals start read-only, including in session drawers. To type or paste, choose **Enable input** and confirm. Closing or hiding the terminal ends that permission. Choose **Open read-only** to reconnect.

Sending Admin-PM chat can open the read-only terminal so the chat can follow the reply. If the terminal closes during a send, check delivery before resending.

Admin-PM leads the Admin Fleet across all projects. In Admin Fleet Settings, choose its access level (`read-only`, `suggest` or `write`), an optional pinned engine, model and effort, its launch mode, its scope and whether it starts at boot. Choose `write` carefully. It gives a persistent agent write access across the fleet.

**Skip routine shared document updates** is on by default for Admin-PM. With it on, routine document changes stay out of the Admin-PM inbox. Older notices stay in the inbox but no longer wake Admin-PM on their own. Direct messages, escalations and requests for your decision still get through. Project inboxes keep their own settings.

Upgrading keeps a saved choice, including an older off setting. To silence those updates, turn on the switch in **Admin Fleet Settings** and choose **Save**. Turn it off and save to receive future notices again.

**Switchboard message waiting** means Admin-PM has a message that the monitor repeatedly could not nudge it to read. If **Inspect CLI** is available, use it to see the connected terminal. Otherwise check Admin-PM manually when safe. Let work finish and save unsent input before you clear it. The warning never sends or clears a draft.

**May set up projects and fleets** is off by default. Only the Operator can turn it on after reviewing the list of actions. It requires `write` access and an active API token. Save leaves the switch alone. The Operator can turn it off at any time, and lowering access below `write` turns it off automatically.

The switch grants API permission only. Stricter Hard rules can still prevent Admin-PM from using it. For example, the shipped “Read-only” rule limits changes to session lifecycle actions.

With this permission, Admin-PM can ask the API to do the following.

- Create, import, archive and unregister projects without deleting files. Projects that Admin-PM creates start with folder trust enabled. Imported projects start with it disabled. Only the Operator can change that setting.
- Change a project's engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker. Admin-PM can plan a folder move. The Operator runs it.
- Create groups, change a group's name, description and shared folder, add or remove members, sync the shared folder and register shared documents.
- Propose rules for the Operator to activate and open a new seat's first assignment.
- Add seats to an existing fleet with a Fleet Coordinator. The seats answer to that coordinator and start in Bypass by default, without permission questions.

Version 2 added the ability to add seats. If the Operator approved an earlier list, the server refuses this action until the Operator turns the switch off and back on to consent to version 2.

Admin-PM must wait for a direct instruction from the Operator in the Operator's own window before archiving or unregistering a project or removing a group member. Discord and other sessions cannot give that instruction. The server checks the switch, access level, API token, authority generation and consent version. It cannot verify who gave the instruction.

A separate action, `medusa-cross-fleet-policy-set`, lets Admin-PM set the global policy for project messages. Send `PATCH /api/config/medusa-cross-fleet-policy` with only `{"medusaCrossFleetPolicy":"blocked"}` or `{"medusaCrossFleetPolicy":"opt-in"}`. The latter restores the default, which requires explicit consent on each send outside the fleet.

Admin-PM needs a current launch binding, an enabled API bearer token and recorded write authority. The request must include the authority generation header with a positive integer matching the current generation. Fleet provisioning alone grants no such right. The action grants no general settings access. The Operator can also use this route with an active signed-in session and CSRF token. Keep the two identities separate. Changes apply to subsequent sends immediately.

## Fleet coordinators

To watch a check from a planning project, ask the operator to configure a sibling repository
grant in [checkWatch](../configuration-reference.md). Use `tc check watch` with `--repo owner/name`.
The watch stays with the planning project. Only the original session can receive its host
prompt. After a relaunch, use `tc check list` and `tc check show` to recover the result.

The **New Project / Fleet Wizard** creates one project, a whole fleet from a template or a specification, or turns a project into a fleet. **Fleet Settings** changes engine, model, effort, launch mode, folder trust and rules for several seats at once, and names the fleet's Primary Decider and its two backups.

A project with `fleetCoordinator` enabled, and an active `project-manager` coordinator role, may provision and govern its own sibling fleet. Only a signed-in operator grants it, through the Fleet Coordinator toggle in Project Settings or `POST /api/tc/fleet/coordinator`. Coordinator roles (`architect`, `project-manager`) are the operator's durable statements of who decides; a rotation may be prepared only under an active role.

## Reviewer roles and release leases

**Leases** in the header opens **Release Leases**: switch the policy on or off, grant the reviewer roles, and mint, renew or revoke a lease.

Release-qualification receipts are signed by three independent roles: PRR-A, PRR-B and the Architect. The Architect is an operator-granted coordinator role; the two PRR roles are operator grants in the release-lease registry, never inferred from a project's name. Grant both PRR roles before enabling the Release Lease policy; the Release Leases panel's policy card says whether that precondition is met.

## Workload receipts and nudges

Every lane reports its workload (`working`, `waiting-external`, `blocked`, `complete`) with a clearance; a coordinator reads the fleet's capacity from those receipts. A project's `workloadNudge` setting decides whether a lane whose report expired is nudged, and which coordinator is told after how long when the nudge goes unanswered. With no coordinator to tell, TangleClaw records that the operator is owed the news, and a notice goes out only while the Discord bridge is on.

## Utility seats and tags

Project `tags` filter the project list. The `admin-fleet-utility-seat` tag marks a utility seat that ordinary lists and wizards hide while the Admin Fleet pill keeps it reachable.

## Groups and shared documents

**Groups** in the header opens **Project groups**. There you create a group, choose its members, folder and documents, and delete it again.

A project group links related projects and can inject shared documents into their engine configs at launch. Lock a shared document before editing its contents, attest the edit, and unlock it so other sessions can proceed.
