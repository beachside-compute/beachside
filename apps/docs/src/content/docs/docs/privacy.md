---
title: Privacy
description: The SDK does not track usage. Learn what the websites, Beachside Cloud and CLI telemetry collect, and which of them you can turn off.
---

**The Beachside SDK and provider packages do not track your usage or send telemetry to Beachside. The CLI collects basic usage telemetry, and Beachside Cloud records product analytics for signed-in accounts.**

## Website analytics

The docs and the `/beta/` and `/remote/` pages ask before recording anything. Until you accept, they send no analytics and set no analytics cookies. If you accept, they use PostHog to record page views, clicks and errors, and the `/beta/` and `/remote/` pages also load the Reddit Pixel so we can measure our Reddit ads. A copied install command is reported as a conversion.

To change your choice, use **Analytics preferences** at the bottom of the page. Rejecting stops capture and removes the stored analytics data.

beachsidecompute.com also asks before recording anything. Unlike beachside.run, its analytics cookie is shared with Beachside Cloud: if you accept it and later sign up, your earlier visits on beachsidecompute.com are linked to your account. Rejecting it there removes the cookie, so a later sign-up is not linked; visits already linked stay linked.

## Beachside Cloud analytics

Beachside Cloud records product analytics in PostHog, in the same project as the websites, to understand how the product is used and where people get stuck.

- **From our servers, for every signed-in account:** signing up and in, creating orgs, inviting and removing members, connecting credentials and GitHub, creating tokens and boards, saving config, and sandboxes reported to your org (with the provider name). These events carry your user ID and org ID, and your email and name are stored with your account's analytics profile. They are part of running the service and can't be turned off. These analytics events never include credentials, token values, environment values, sandbox names, or command output; your org's Fleet still shows sandbox names to its members.
- **From the dashboard:** which pages you open, recorded by page type rather than by org or record names. In the EU, EEA, UK and Switzerland, the dashboard asks first and records nothing in your browser until you allow it. Change your choice under **Analytics cookies** in the account menu; declining stops the dashboard's analytics and removes its stored ID, but not the server events above.

Session recordings and automatic click capture are off.

## CLI telemetry

Telemetry is enabled by default outside CI. It helps us understand command and provider usage and identify failures.

Events include the command (for `init`, whether it ran as the guided setup or from flags), provider category, outcome, fixed error category, duration bucket, CLI version, operating system, architecture, runtime major version, and whether the command ran in CI or a terminal. A random, locally stored installation ID recognizes returning installations. Events go to a dedicated Beachside CLI PostHog project.

We do not collect command arguments, input/output, file paths, environment variables, credentials, sandbox names or IDs, raw error messages, or stack traces. Help, version, completion, and telemetry controls send no events.

## Disable telemetry

```sh
beachside telemetry disable
```

Or set `BEACHSIDE_TELEMETRY=0` or `DO_NOT_TRACK=1`. When disabled, no telemetry requests are sent. CI collection stays off unless explicitly enabled.

Use `beachside telemetry status` to check your preference or `beachside telemetry enable` to enable it again. Preferences and the installation ID are stored under `$XDG_CONFIG_HOME/beachside` (default `~/.config/beachside`).
