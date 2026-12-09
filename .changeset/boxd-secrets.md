---
"@beachside/boxd": minor
---

Brokered secrets: `secret(value, { hosts })` becomes a private unattached boxd secret bound to those hosts and listed in the machine spec, so the machine only holds a `bxds_` placeholder. Needs the default image; destroy deletes the secret once no machine lists it.
