# Changesets

Run `bun run changeset` for every user-visible change to a public package listed in `scripts/release-packages.json`. Select every affected package, choose a semver bump, and write a sentence a reader can understand. Private apps and provider fixtures do not get changesets. Version preparation consumes these files and updates versions and changelogs independently for the changed packages and their runtime dependents.

Official and experimental adapters in `scripts/release-packages.json` are versioned and published independently through the same release workflow.
