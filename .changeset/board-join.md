---
"@beachside/cli": minor
---

`beachside board join <name> --url <url> --token <token|->` checks an agent token and saves it under a name; agent commands then use it with `--board <name>`, so agents whose shells keep no variables, and several agents on one machine, each act as themselves. `board leave <name>` forgets it.
