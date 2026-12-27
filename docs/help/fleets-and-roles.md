# Fleets and roles

How a set of projects becomes a fleet, who coordinates it, and which roles carry authority.

## Admin-PM

Admin-PM leads the Admin Fleet and is the one global session above every project. Its settings, under Admin Fleet Settings, choose its access level (`read-only`, `suggest` or `write`), an optional pinned engine, model and effort, its launch mode, its scope and whether it starts at boot. The access level is the switch that grants a persistent fleet-wide agent write access; raise it deliberately. The same settings hold the switch "May set up projects and fleets". It is off by default. Switched on, Admin-PM may create, import, archive and unregister projects (never delete files); change a project's engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker; plan the move of a project's folder (the Operator runs the move); create groups; change a group's name, description and shared folder; add or remove members; sync a group's shared folder; register shared documents; propose rules; and open a new seat's first assignment. Archiving a project, unregistering it and removing a group member still happen only on the Operator's own word, in the Operator's own window. The Operator alone switches it on, after a confirmation that lists exactly what it allows; switching it off always works. It is separate from the access level, which it needs at `write`. Save never carries the switch, but lowering the access level below `write` switches it off.

## Fleet coordinators

A project with `fleetCoordinator` enabled, and an active `project-manager` coordinator role, may provision and govern its own sibling fleet. Only a signed-in operator grants it, through the Fleet Coordinator toggle in Project Settings or `POST /api/tc/fleet/coordinator`. Coordinator roles (`architect`, `project-manager`) are the operator's durable statements of who decides; a rotation may be prepared only under an active role.

## Reviewer roles and release leases

Release-qualification receipts are signed by three independent roles: PRR-A, PRR-B and the Architect. The Architect is an operator-granted coordinator role; the two PRR roles are operator grants in the release-lease registry, never inferred from a project's name. Grant both PRR roles before enabling the Release Lease policy; the Release Leases panel's policy card says whether that precondition is met.

## Workload receipts and nudges

Every lane reports its workload (`working`, `waiting-external`, `blocked`, `complete`) with a clearance; a coordinator reads the fleet's capacity from those receipts. A project's `workloadNudge` setting decides whether a lane whose report expired is nudged, and which coordinator is told after how long when the nudge goes unanswered. With no coordinator to tell, TangleClaw records that the operator is owed the news, and a notice goes out only while the Discord bridge is on.

## Utility seats and tags

Project `tags` filter the project list. The `admin-fleet-utility-seat` tag marks a utility seat that ordinary lists and wizards hide while the Admin Fleet pill keeps it reachable.

## Groups and shared documents

A project group links related projects and can inject shared documents into their engine configs at launch. Lock a shared document before editing its contents, attest the edit, and unlock it so other sessions can proceed.
