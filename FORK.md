# Maintaining this fork

This is a personal fork of T3 Code (`trcoffman/t3code`). Upstream takes no outside pull requests, so the fork's changes are patches kept on top of upstream for good. Use jj for all history changes, never `git commit`, `git rebase`, or `git checkout`.

## Layout

- `megamerge` is an empty merge whose parents are the patches. It is what gets built and run. Day-to-day work happens in a new change on top of it.
- Each patch is one commit with its own bookmark, all on the same upstream commit:
  - `jj-support`: Jujutsu support
  - `voice-control`: voice control
  - `fork-maintenance`: this file
- Fold a change into the patch it belongs to (`jj squash --into <patch>`) so each patch stays one commit. A new patch is a new commit on the same upstream base, added as another parent of `megamerge`.
- `origin` is upstream and fetch-only. `fork` is `trcoffman/t3code`, and the repo's jj config sets `git.push = fork`.

## Updating onto upstream

1. Leave a dated snapshot of the current stack, below.
2. `jj git fetch --remote origin`
3. `jj rebase -b megamerge --onto 'trunk()'`
4. Resolve conflicts in each patch commit. For translation catalogs (`apps/*/src/i18n/translations/*.json`), take upstream's file and re-append the patch's keys instead of merging by hand.
5. Build and check, then `jj git push --remote fork --bookmark megamerge`.

## Dated snapshots

The work computer installs npm packages through a registry that only serves versions at least two weeks old, so it cannot build a fresh megamerge. Each update therefore first freezes the stack it is about to replace as `megamerge-YYYY-MM-DD` (the update's date), pushed to `fork`. The work computer builds a snapshot once it is two weeks old.

A bookmark on `megamerge` itself would follow the rebase, so before rebasing, duplicate everything from the patches up through `megamerge`. The copies stay on the old upstream commit while the rebase moves the originals:

```sh
jj duplicate 'roots(main..megamerge)::'
# jj prints "Duplicated <old> as <new>" for each commit; use the new id of megamerge's copy.
jj bookmark create megamerge-YYYY-MM-DD -r <new id>
jj git push --remote fork --bookmark megamerge-YYYY-MM-DD
```

Never rewrite a snapshot. Delete one once the work computer has moved past it: `jj bookmark delete megamerge-YYYY-MM-DD`, then push that bookmark to `fork` to remove it there.
