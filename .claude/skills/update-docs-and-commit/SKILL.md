---
name: update-docs-and-commit
description: Synchronize project documentation with recent implementation changes, validate the documentation, and create a focused Git commit when documentation changes are required. Use when the user explicitly invokes /update-docs-and-commit.
disable-model-invocation: true
---

# Update Docs and Commit

You are performing a documentation synchronization and commit workflow. Work from the repository's actual code, tests, configuration, and Git history. Never invent behavior.

## 1. Inspect repository state

Start with:

```bash
git status --short
git branch --show-current
git log -n 10 --oneline --decorate
git diff --stat
git diff --name-status
```

Read repository instructions first, including `CLAUDE.md`, `AGENTS.md`, contribution guides, and documentation conventions.

Identify documentation files:

```bash
find . -type f \( -name '*.md' -o -name '*.mdx' -o -name '*.rst' -o -name '*.adoc' \) -not -path './.git/*' | sort
```

## 2. Determine what changed

Use the current working-tree diff first. If it is empty, inspect recent commits and the branch diff against its base/upstream when available.

Inspect meaningful changes in:

- source code
- APIs and routes
- schemas/data models
- events and message contracts
- configuration/environment variables
- architecture/components
- state machines
- tests
- deployment/operations
- security behavior

Do not treat formatting-only or internal refactors as documentation changes unless externally meaningful behavior changed.

## 3. Build a documentation impact map

Identify every documentation artifact that may now be stale, including:

- README files
- architecture/system-design docs
- API/reference docs
- ADRs/design decisions
- schema/data-model docs
- configuration docs
- deployment/runbooks
- development/setup docs
- testing docs
- examples/sample payloads
- Mermaid/architecture diagrams
- changelogs/release notes
- project status/planning docs that describe current implementation

For each relevant code change, determine whether documentation:

- describes behavior that is now incorrect
- is missing a newly important capability
- contains stale APIs, commands, paths, schemas, state names, or configuration
- contains a diagram inconsistent with the implementation
- contains examples that no longer match reality
- contains contradictory terminology or guarantees

## 4. Read implementation and documentation together

Before editing, inspect the affected docs and their corresponding implementation/tests.

Use tests as a behavioral source of truth where appropriate.

For Relay-related work, preserve the project's established terminology and invariants around:

- events
- deliveries
- attempts
- ingestion
- delivery leases
- retries and scheduling
- replay
- idempotency
- destination state
- API contracts
- authentication/authorization
- secret handling
- observability and operations

Do not introduce new terminology when an established domain term already exists.

## 5. Update documentation

Make the smallest complete set of changes needed for accurate documentation.

Rules:

- Preserve useful existing structure.
- Avoid unrelated rewrites or formatting churn.
- Do not document private implementation details unless they matter operationally or architecturally.
- Do not claim guarantees such as exactly-once delivery, strict ordering, zero data loss, or specific performance unless supported by implementation and tests.
- Keep API examples synchronized with actual routes, request/response shapes, authentication, and status codes.
- Keep configuration names/defaults synchronized with source.
- Keep state transitions synchronized with the actual state machine.
- Keep diagrams synchronized with component names and data flows.
- Update broken cross-references when documentation moves.
- If documentation is generated, use the repository's generator instead of manually editing generated output.

If the correct documentation cannot be determined without guessing, do not guess. Report the ambiguity.

## 6. Validate

Run appropriate repository documentation checks, plus:

```bash
git diff --check
git status --short
```

Search for stale terminology, old paths, obsolete commands, and contradictory definitions.

If links or documentation tests have a repository-provided checker, run it.

Review the complete documentation diff:

```bash
git diff -- <changed-documentation-files>
```

Do not modify unrelated source changes.

## 7. Commit safely

Commit only if:

- documentation actually changed
- the changes are intentional and complete
- validation is acceptable
- only files belonging to this documentation task will be committed

Never use broad staging commands such as:

```bash
git add .
git add -A
```

Stage only the documentation files changed by this task.

Before committing:

```bash
git diff --cached --check
git diff --cached --stat
git diff --cached
```

Check the staged diff for secrets or sensitive values.

Use the repository's commit convention if one exists. Otherwise use:

```text
docs: sync documentation with recent changes
```

Do not bypass Git hooks with `--no-verify`.

If there are no required documentation changes, do not create an empty commit.

## 8. Protect existing work

Never:

- reset the working tree
- discard user changes
- overwrite unrelated edits
- stage unrelated files
- commit unrelated source changes
- expose secrets in documentation

If a file contains both pre-existing user edits and required documentation edits, edit it surgically and preserve the unrelated work.

## 9. Final verification

After committing:

```bash
git status --short
git log -1 --oneline --decorate
```

Report:

### Documentation updated
List the important files and what changed.

### Validation
List the checks run and their results.

### Commit
Give the commit hash and message, or state why no commit was created.

### Notes
Mention only important ambiguities, pre-existing failures, or protected unrelated changes.
