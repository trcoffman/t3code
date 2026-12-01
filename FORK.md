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

1. `jj git fetch --remote origin`
2. `jj rebase -b megamerge --onto 'trunk()'`
3. Resolve conflicts in each patch commit. For translation catalogs (`apps/*/src/i18n/translations/*.json`), take upstream's file and re-append the patch's keys instead of merging by hand.
4. Build and check, then `jj git push --remote fork --bookmark megamerge`.
5. Leave a dated snapshot, below.

## Dated snapshots

The work computer installs npm packages through a registry that only serves versions at least two weeks old, so it cannot build a fresh megamerge. Each update therefore leaves a frozen copy behind, `megamerge-YYYY-MM-DD` (the update's date), pushed to `fork`. The work computer builds a snapshot once it is two weeks old.

A bookmark on `megamerge` itself would follow the next rebase, so the snapshot is a duplicate of the whole stack:

```sh
jj duplicate 'jj-support | voice-control | fork-maintenance | megamerge'
# jj prints "Duplicated <old> as <new> ..." for each; use the new id of megamerge's copy.
jj bookmark create megamerge-YYYY-MM-DD -r <new id>
jj git push --remote fork --bookmark megamerge-YYYY-MM-DD
```

Never rewrite a snapshot. Delete one once the work computer has moved past it: `jj bookmark delete megamerge-YYYY-MM-DD`, then push that bookmark to `fork` to remove it there.
