# Continuity

How a session's context survives a clear, a wrap, a relaunch or an engine change.

## Launch primes and handoffs

The **Launch session** dialog asks whether to continue where you left off or to start fresh. **Session history and search** finds earlier sessions by text, date, type, tag, reference or file, in the summaries or in the saved conversations.

A launch delivers a prime: the session's identity, the project's rules, the current state and the task. `silentPrime` delivers it silently rather than as typed input. The project's `launchSequence` settings decide where a paste-only engine's rules come from, how long a launch may stay unready, and who clears a held launch. The previous session's forward notes come from `.prawduct/.handoff-notes.md`, which only a clear consumes.

In a Claude session with `silentPrime` on, a short line after every start, clear and compaction says whether the rule files on disk match the rules in force, not whether anyone read them; after a mismatch or a failed check, and in every other session, run `tc rules`.

## Wrapping a session

**Wrap session** asks for the password, the release and whether the session keeps running. The **Wrap pipeline** then shows each step, and the pipeline asks where a decision is yours. **Stranded wraps** are branches of a finished wrap that never got a pull request; open one, or acknowledge it to launch all the same.

A wrap closes a session's train: it commits, runs the project's test and lint commands, updates the changelog and the optional indexes, and can open a pull request. `wrapSections` chooses which summary sections render and `wrapStepOverrides` adjusts individual steps. `wrapKeepSessionRunning` decides what happens to the session afterwards when the caller did not say.

## Governed refresh and rotation

A coordinator session grows a long context. Its `lifecyclePolicy` sets how often it refreshes, the low-context threshold that makes a refresh due, and the longest deferral allowed. A governed rotation captures a continuity capsule, replaces the session, and resumes from the capsule, so the role survives the session.

## Chunk boundaries

A chunk is complete only once a durable receipt records it: the exact commit, the verification evidence, a plan checkpoint, and the builder's own acknowledgment. A clear is taken only after that receipt exists; a compaction never advances the train.

## Recovering a held launch

**Recovery** in the header lists all **Launches waiting on an operator**. An operator selects launches there, reviews them, then clears them. Until an operator does, these launches keep waiting.

A launch that needs an operator's clearance appears in the Recovery panel. Clearing it names the exact launch binding the operator read, so a stale page can never clear the wrong launch.
