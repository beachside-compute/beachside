import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { ExpressiveCodeTheme } from "@astrojs/starlight/expressive-code";
import { oceanDriveCodeTheme } from "./src/ocean-drive-code-theme.mjs";

const fonts =
  "https://fonts.googleapis.com/css2?family=Unbounded:wght@500;700;800&family=Instrument+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400&family=JetBrains+Mono:wght@400;500;600&display=swap";

// The landing page links to /docs/?search to open the Pagefind dialog on arrival.
const openSearchFromQuery = `addEventListener("DOMContentLoaded", () => {
  if (!new URLSearchParams(location.search).has("search")) return;
  let tries = 0;
  const open = () => {
    const button = document.querySelector("site-search button[data-open-modal]");
    if (button && !button.disabled) return button.click();
    if (++tries < 40) setTimeout(open, 50);
  };
  open();
});`;

export default defineConfig({
  redirects: {
    "/docs/providers/live-qualification/": "/docs/providers/support/",
    "/docs/guides/credential-broker/": "/docs/credential-broker/",
    "/docs/guides/model-gateways/": "/docs/credential-broker/model-gateways/",
    "/docs/guides/runnable-agent-examples/": "/docs/recipes/opencode/",
  },
  site: "https://beachside.run",
  output: "static",
  // The tab renderer uses a native parser; keep its platform binding beside its package.
  vite: { ssr: { external: ["satteri"] } },
  integrations: [
    starlight({
      title: "Beachside",
      description:
        "The TypeScript SDK for sandboxes. Getting started, provider support, guides, and adapter authoring.",
      favicon: "/favicon.svg",
      head: [
        { tag: "link", attrs: { rel: "preconnect", href: "https://fonts.googleapis.com" } },
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: true },
        },
        { tag: "link", attrs: { rel: "stylesheet", href: fonts } },
        { tag: "script", content: openSearchFromQuery },
      ],
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/beachside-compute/beachside" },
        { icon: "x.com", label: "X", href: "https://x.com/pandemicsyn" },
      ],
      customCss: ["./src/styles/tokens.css", "./src/styles/docs.css"],
      routeMiddleware: "./src/docs-route-middleware.ts",
      components: {
        Footer: "./src/components/DocsFooter.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        TableOfContents: "./src/components/DocsTableOfContents.astro",
        ThemeSelect: "./src/components/ThemeToggle.astro",
      },
      expressiveCode: {
        themes: [new ExpressiveCodeTheme(oceanDriveCodeTheme)],
        useStarlightUiThemeColors: false,
        styleOverrides: {
          borderRadius: "12px",
          borderColor: "transparent",
          codeFontFamily: "var(--sb-font-mono)",
          uiFontFamily: "var(--sb-font-mono)",
          codeFontSize: "0.875rem",
          codeLineHeight: "1.8",
          codePaddingInline: "1.25rem",
          frames: {
            shadowColor: "transparent",
            editorActiveTabIndicatorTopColor: "#EF4F91",
            editorActiveTabIndicatorBottomColor: "transparent",
            editorTabBarBorderBottomColor: "transparent",
            terminalTitlebarBorderBottomColor: "transparent",
            terminalTitlebarDotsForeground: "#8189AE",
            frameBoxShadowCssValue: "none",
          },
        },
      },
      sidebar: [
        {
          label: "Getting started",
          items: [{ slug: "docs", label: "Overview" }, { slug: "docs/direct-quickstart" }],
        },
        {
          label: "Cloud",
          items: [
            { slug: "docs/cloud" },
            { slug: "docs/cloud/fleet" },
            { slug: "docs/cloud/agent-inbox" },
            { slug: "docs/cloud/credentials" },
            { slug: "docs/cloud/tracing" },
            { slug: "docs/cloud/operations" },
            { slug: "docs/cloud/config" },
            { slug: "docs/cloud/tokens" },
            { slug: "docs/cloud/workflows" },
            { slug: "docs/cloud/usage" },
            { slug: "docs/cloud/audit" },
            { slug: "docs/cloud/members" },
            { slug: "docs/cloud/boards", badge: "Coming soon" },
          ],
        },
        {
          label: "Recipes",
          items: [
            { slug: "docs/recipes", label: "Overview" },
            { slug: "docs/recipes/pr-review" },
            { slug: "docs/recipes/issue-triager" },
            { slug: "docs/recipes/code-gardener" },
            { slug: "docs/recipes/cloud-pr-review" },
            { slug: "docs/recipes/sdk-pr-review" },
            { slug: "docs/recipes/cloud" },
            { slug: "docs/recipes/pi-tracing" },
            { slug: "docs/recipes/opencode" },
          ],
        },
        {
          label: "Build with an agent",
          items: [
            { slug: "docs/agents/skills" },
            { slug: "docs/agents/build-with-sdk" },
            { slug: "docs/agents/build-a-provider" },
          ],
        },
        {
          label: "Command line",
          items: [
            { slug: "docs/cli", label: "Overview" },
            { slug: "docs/cli/configuration" },
            { slug: "docs/cli/setup" },
            { slug: "docs/cli/shell-and-agents" },
            { slug: "docs/cli/ci" },
            { slug: "docs/cli/rex", badge: "exp" },
            { slug: "docs/cli/cloud" },
            { slug: "docs/cli/boards" },
            { slug: "docs/cli/reference" },
          ],
        },
        {
          label: "Using the SDK",
          items: [
            { slug: "docs/guides/resources" },
            { slug: "docs/guides/setup" },
            { slug: "docs/guides/snapshots-and-volumes" },
            { slug: "docs/guides/files-and-output" },
            { slug: "docs/guides/text-streaming", label: "Processes and streaming" },
            { slug: "docs/guides/preview-access", label: "HTTP previews" },
            { slug: "docs/guides/ssh-access", label: "SSH access" },
            { slug: "docs/guides/images-and-networking" },
            { slug: "docs/guides/secrets" },
            { slug: "docs/guides/recovery" },
            { slug: "docs/observability" },
            { slug: "docs/guides/troubleshooting" },
          ],
        },
        {
          label: "Credential broker",
          items: [
            { slug: "docs/credential-broker", label: "Overview" },
            { slug: "docs/credential-broker/quickstart" },
            { slug: "docs/credential-broker/cli" },
            { slug: "docs/credential-broker/sdk" },
            { slug: "docs/credential-broker/github" },
            { slug: "docs/credential-broker/model-gateways" },
            { slug: "docs/credential-broker/operate" },
            { slug: "docs/credential-broker/canary-tokens" },
          ],
        },
        {
          label: "Providers",
          items: [
            { slug: "docs/providers/support" },
            { slug: "docs/providers/boxd", label: "boxd" },
            { slug: "docs/providers/freestyle", label: "Freestyle" },
            { slug: "docs/providers/daytona" },
            { slug: "docs/providers/e2b" },
            { slug: "docs/providers/archil", label: "Archil" },
            { slug: "docs/providers/boat", label: "Boat", badge: "exp" },
            { slug: "docs/providers/exe-dev", label: "exe.dev", badge: "exp" },
            { slug: "docs/providers/render", label: "Render" },
            { slug: "docs/providers/upstash-box", label: "Upstash Box" },
            { slug: "docs/providers/vercel", badge: "exp" },
          ],
        },
        {
          label: "Build a provider",
          collapsed: true,
          items: [
            { slug: "docs/guides/write-an-adapter" },
            { slug: "docs/guides/adapter-capabilities" },
            { slug: "docs/guides/adapter-recovery" },
            { slug: "docs/contributing/drivers" },
          ],
        },
        {
          label: "Reference",
          items: [
            { slug: "docs/reference/typescript" },
            { slug: "docs/reference/generated-typescript" },
          ],
        },
        { label: "Changelog", link: "/changelog/" },
        { slug: "docs/privacy", label: "Privacy" },
      ],
    }),
  ],
});
