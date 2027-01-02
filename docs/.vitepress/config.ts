import { defineConfig } from "vitepress";

/** The brand's colors in code, like everywhere on the site (theme/style.css): comments are muted, and strings stand out a little. */
const code = (type: "light" | "dark", text: string, comment: string, string: string) => ({
  name: `slaim-${type}`,
  type,
  colors: { "editor.foreground": text, "editor.background": "#00000000" },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: comment } },
    { scope: ["string", "string punctuation"], settings: { foreground: string } },
  ],
});

/** Anchors as GitHub makes them, so that a link to a heading works in both places. */
const slugify = (heading: string) =>
  heading.trim().toLowerCase().replace(/[^\p{Letter}\p{Mark}\p{Number}\p{Connector_Punctuation}\- ]/gu, "").replaceAll(" ", "-");

export default defineConfig({
  title: "Slaim",
  description: "Slurm in the AI era: a lightweight cluster job scheduler for teams whose members submit work through AI agents.",
  lang: "en",
  base: "/slaim/",
  cleanUrls: true,
  // The internal specification, which is read on GitHub.
  srcExclude: ["requirements.md"],
  head: [["link", { rel: "icon", type: "image/svg+xml", href: "/slaim/huscarl_mark_light.svg" }]],
  markdown: {
    theme: { light: code("light", "#023047", "#5b7180", "#0e5c76"), dark: code("dark", "#e2e2e4", "#a4a3aa", "#8ecae6") },
    // GitHub does not know VitePress's `{...}` after an element, so it is not taken for such here either.
    attrs: { disable: true },
    anchor: { slugify },
  },
  // The lab's logo is the app's file.
  vite: { server: { fs: { allow: [".."] } } },
  themeConfig: {
    nav: [
      { text: "Documentation", link: "/install", activeMatch: "^/(?!index)" },
    ],
    sidebar: [
      { text: "Install Slaim", link: "/install" },
      {
        text: "Use and administer",
        items: [
          { text: "Machines", link: "/machines" },
          { text: "Slurm clusters", link: "/slurm" },
          { text: "The policy agent", link: "/policy-agent" },
          { text: "How tasks run", link: "/how-tasks-run" },
          { text: "Configuration", link: "/configuration" },
          { text: "Task sources", link: "/task-sources" },
          { text: "Notifications", link: "/notifications" },
        ],
      },
      {
        text: "Work on Slaim",
        items: [
          { text: "Development", link: "/development" },
          { text: "Requirements (on GitHub)", link: "https://github.com/sarchlab/slaim/blob/main/docs/requirements.md" },
        ],
      },
    ],
    outline: [2, 3],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: "https://github.com/sarchlab/slaim" }],
  },
});
