# Changelog entries

One markdown file per week, named `YYYY-MM-DD.md`. The filename is the page anchor (`/changelog/#YYYY-MM-DD`) and the `date` field must match it. The weekly workflow adds a file by opening a pull request. The page starts with no published entry: the first one waits until the Render adapter is on npm.

`README.md` is not an entry. `9999-12-31.md` is a build fixture so the empty collection does not warn; the page, the feed, and the weekly script skip it. Only other dated filenames are published.
