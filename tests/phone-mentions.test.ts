// Composer mentions: bucketed vs flat skill lists, marketplace plugins, and the
// `@token` resolution that turns text into structured turn/start input items.

import { expect, test } from "nsh/test";
import {
  decodePlugins,
  decodeSkills,
  mentionablePlugins,
  mentionInputItems,
  mergeSkills,
  pluginMatchesQuery,
  pluginMentionPath,
  resolveMentionTokens,
  skillLabel,
} from "../src/ui/phone-mentions";

const skill = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `${name} description`,
  path: `/skills/${name}/SKILL.md`,
  scope: "user",
  ...extra,
});

test("skills decode from bucketed, flat and empty containers", () => {
  const bucketed = decodeSkills({
    data: [
      { cwd: "/repo/a", skills: [skill("review"), skill("deploy")] },
      { cwd: "/repo/b", skills: [skill("debug")] },
    ],
  });
  expect(bucketed?.length).toBe(3);
  expect(bucketed?.[0]?.id).toBe("review");

  // A flat `data` array of skills (no bucket wrapper).
  const flat = decodeSkills({ data: [skill("review")] });
  expect(flat?.map((entry) => entry.name)).toEqual(["review"]);

  // `skills` at the top level.
  const top = decodeSkills({ skills: [skill("Review", { enabled: false })] });
  expect(top?.[0]?.id).toBe("review");
  expect(top?.[0]?.enabled).toBe(false);
  // No enabled flag means enabled.
  expect(decodeSkills({ skills: [skill("x")] })?.[0]?.enabled).toBe(true);

  // An empty container is "no skills"; a missing one is a shape error.
  expect(decodeSkills({ data: [] })).toEqual([]);
  expect(decodeSkills({})).toBe(null);
  expect(decodeSkills(null)).toBe(null);
  // Entries without a name are dropped rather than rendered blank.
  expect(decodeSkills({ skills: [{ description: "nameless" }] })).toEqual([]);
});

test("merged skills prefer the enabled duplicate and sort by name", () => {
  const merged = mergeSkills(
    decodeSkills({ skills: [skill("zeta"), skill("alpha", { enabled: false })] }) ?? [],
    decodeSkills({ skills: [skill("alpha", { enabled: true, path: "/global/alpha" }), skill("beta")] }) ?? []
  );
  expect(merged.map((entry) => entry.name)).toEqual(["alpha", "beta", "zeta"]);
  expect(merged[0]?.enabled).toBe(true);
  expect(merged[0]?.path).toBe("/global/alpha");
  expect(mergeSkills([]).length).toBe(0);
  expect(skillLabel(merged[0]!)).toBe("alpha · user");
});

test("plugins decode from marketplaces and only offerable ones are mentionable", () => {
  expect(decodePlugins({})).toBe(null);
  expect(decodePlugins({ marketplaces: "nope" })).toBe(null);

  const plugins = decodePlugins({
    marketplaces: [
      { name: "  ", plugins: [{ id: "p0", name: "dropped", installed: true }] },
      {
        name: "Remodex Team",
        path: "/marketplaces/team",
        plugins: [
          {
            id: "p1",
            name: "pr-review",
            installed: true,
            enabled: false,
            interface: { displayName: "PR Review", shortDescription: "Reviews pull requests" },
          },
          { id: "p2", name: "browse-only", installed: false, enabled: false },
          { id: "p3", name: "shopify", installed: false, enabled: false, installPolicy: "INSTALLED_BY_DEFAULT" },
        ],
      },
    ],
  });
  expect(plugins?.length).toBe(3);
  expect(plugins?.[0]?.displayTitle).toBe("PR Review");
  expect(pluginMentionPath(plugins![0]!)).toBe("plugin://pr-review@Remodex Team");

  const offerable = mentionablePlugins(plugins ?? []);
  expect(offerable.map((entry) => entry.name)).toEqual(["pr-review", "shopify"]);
  // Browse-only entries are not offered, even though they decoded.
  expect(offerable.some((entry) => entry.name === "browse-only")).toBe(false);

  // Search ignores case and separators on both sides.
  expect(pluginMatchesQuery(plugins![0]!, "PR review")).toBe(true);
  expect(pluginMatchesQuery(plugins![0]!, "pull-requests")).toBe(true);
  expect(pluginMatchesQuery(plugins![0]!, "shopify")).toBe(false);
  expect(pluginMatchesQuery(plugins![0]!, "  ")).toBe(true);
});

test("mention tokens resolve to structured input items", () => {
  const skills = decodeSkills({ skills: [skill("review"), skill("deploy")] }) ?? [];
  const plugins = mentionablePlugins(
    decodePlugins({
      marketplaces: [
        {
          name: "team",
          path: "/marketplaces/team",
          plugins: [{ id: "p1", name: "pr-review", installed: true, enabled: true }],
        },
      ],
    }) ?? []
  );
  const selection = resolveMentionTokens("Please @review and @pr-review this, then @deploy.", skills, plugins);
  expect(selection.skills.map((entry) => entry.name)).toEqual(["review", "deploy"]);
  expect(selection.plugins.map((entry) => entry.name)).toEqual(["pr-review"]);

  const items = mentionInputItems(selection);
  expect(items.length).toBe(3);
  expect((items[0] as Record<string, unknown>).type).toBe("skill");
  expect((items[0] as Record<string, unknown>).id).toBe("review");
  expect((items[0] as Record<string, unknown>).path).toBe("/skills/review/SKILL.md");
  expect((items[2] as Record<string, unknown>).type).toBe("mention");
  expect((items[2] as Record<string, unknown>).name).toBe("@pr-review");
  expect((items[2] as Record<string, unknown>).path).toBe("/marketplaces/team");

  // No tokens, no items; an unknown token resolves to nothing.
  expect(resolveMentionTokens("plain words only", skills, plugins)).toEqual({ skills: [], plugins: [] });
  expect(mentionInputItems(resolveMentionTokens("@nobody", skills, plugins))).toEqual([]);
  // A token inside a word is not a mention.
  expect(resolveMentionTokens("mail me at a@review.com", skills, plugins).skills).toEqual([]);
});
