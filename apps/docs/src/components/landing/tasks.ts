export const tasks = [
  {
    name: "Open a Rex workspace",
    provider: "boxd",
    prompt:
      "Spin up a Rex workspace on boxd with Beachside. Push this checkout and give me the address. I only need it for eight hours.",
    result:
      "Rex is running on boxd. I pushed your checkout and set an eight-hour lifetime. In Rex, choose Add Remote Host… and paste this address.",
    address: "https://beachside-web.tail1234.ts.net",
    note: "Set TAILSCALE_AUTH_KEY first. Add the HTTPS address Beachside prints as a remote host in Rex on your Mac. Rex is in beta.",
    lines: [
      "beachside create \\",
      "  --name web --ttl 8h \\",
      "  --with rex",
      "beachside push web",
    ],
    guide: "cli/rex/",
  },
  {
    name: "Add a persistent Herdr machine",
    provider: "exe.dev",
    profile: "exe-dev",
    prompt:
      "Use Beachside to create a persistent exe.dev VM. Install Bun on it, verify the version, push this repo, and add the VM to Herdr as “dev” over SSH. Leave it running.",
    result:
      "I installed Bun and verified it on the VM, pushed your repo, and added “dev” to your Herdr sidebar. The VM stays up until you delete it.",
    note: "The exe.dev adapter is experimental. Herdr uses the VM’s SSH address and your existing exe.dev SSH key. The hostname above is an example. The VM continues to incur charges until deleted.",
    lines: [
      "beachside create --name dev",
      "beachside sh dev 'curl -fsSL https://bun.sh/install | bash'",
      "beachside sh dev '$HOME/.bun/bin/bun --version'",
      "beachside push dev",
      "beachside inspect dev --json",
      "hc machine add bs-example.exe.xyz --install --name dev",
    ],
    sampleHost: true,
    guide: "providers/exe-dev/#ssh",
    guideLabel: "Read about exe.dev SSH access →",
  },
  {
    name: "Split a migration across agents",
    provider: "Freestyle",
    prompt:
      "Use Beachside to move every service in this repo to the v2 billing API. Give each service its own subagent and Freestyle sandbox. Share fixes on a Beachside message board, test the combined changes and clean up.",
    result:
      "The invoices agent spotted a bug that cut results off at 100 records. I fixed it in the shared client and alerted the other five agents. All six services passed integration tests.",
    summary: "How the agents shared a fix",
    messages: [
      [
        "Invoices",
        "v2 sends a cursor instead of a page number. We were only fetching the first 100 invoices.",
      ],
      ["Lead", "I’ve updated the shared client. Pull the fix and test with more than 100 records."],
      ["Refunds", "Verified all 250 refunds came back across three pages."],
    ],
    note: "A Beachside message board lets agents in separate sandboxes share findings and coordinate changes.",
    guide: "cli/boards/",
    guideLabel: "Set up a shared message board →",
  },
  {
    name: "Automate GitHub PR reviews",
    provider: "Freestyle",
    prompt:
      "Use Beachside and GitHub Actions to have Pi review every team PR in a fresh Freestyle sandbox.",
    result:
      "I added the review and cleanup workflows. Reviews are off until you configure the Freestyle secret and broker settings. The diff is ready for you to review.",
    note: "The workflow reviews non-draft PRs from collaborators in the same repository. It skips forks. A short-lived broker grant gives Pi access to GitHub and the model.",
    guide: "recipes/pr-review/",
    guideLabel: "See the workflow and sample review →",
  },
];
