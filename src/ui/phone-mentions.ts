// Composer mentions: the skills and plugins a task can pull in.
//
// The original app autocompletes `@skill` and `@plugin` tokens and sends them as
// structured `turn/start` input items (`CodexService+ThreadsTurns.swift:2419`
// for skills, `:2445` for mentions) so the model gets the resolved path rather
// than a bare word. The two list methods answer several shapes, and skills come
// back both bucketed per cwd and flat, so the replies are merged here.

import { asArray, asTrimmedString, isJsonObject } from "../core/json";
import type { JsonValue } from "../core/json";

export interface PhoneSkill {
  /** Lowercased name — the app's stable id for a skill. */
  id: string;
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
}

export interface PhonePlugin {
  id: string;
  name: string;
  marketplaceName: string;
  marketplacePath: string;
  displayTitle: string;
  shortDescription: string;
  installed: boolean;
  enabled: boolean;
  installPolicy: string;
}

/** `@plugin` mentions resolve through this path, exactly like the original. */
export function pluginMentionPath(plugin: PhonePlugin): string {
  return `plugin://${plugin.name}@${plugin.marketplaceName}`;
}

function skillFrom(value: unknown): PhoneSkill | null {
  if (!isJsonObject(value)) return null;
  const name = asTrimmedString(value.name);
  if (!name) return null;
  return {
    id: name.trim().toLowerCase(),
    name: name.trim(),
    description: asTrimmedString(value.description),
    path: asTrimmedString(value.path),
    scope: asTrimmedString(value.scope),
    // A skill without an explicit flag is enabled.
    enabled: typeof value.enabled === "boolean" ? value.enabled : true,
  };
}

/**
 * `skills/list` answers `{data:[{cwd, skills:[…]}]}`, a flat `{skills:[…]}`, or
 * `{data:[…skills]}`. An empty container is a valid "no skills", a missing one
 * is an error, so the caller can tell the two apart.
 */
export function decodeSkills(result: unknown): PhoneSkill[] | null {
  if (!isJsonObject(result)) return null;
  const collected: PhoneSkill[] = [];
  let hasContainer = false;

  const data = asArray(result.data);
  if (Array.isArray(result.data)) {
    hasContainer = true;
    for (const item of data) {
      if (!isJsonObject(item)) continue;
      for (const entry of asArray(item.skills)) {
        const skill = skillFrom(entry);
        if (skill) collected.push(skill);
      }
    }
    if (!collected.length) {
      for (const entry of data) {
        const skill = skillFrom(entry);
        if (skill) collected.push(skill);
      }
    }
  }

  if (!collected.length && result.skills !== undefined) {
    hasContainer = true;
    for (const entry of asArray(result.skills)) {
      const skill = skillFrom(entry);
      if (skill) collected.push(skill);
    }
  }

  return hasContainer ? collected : null;
}

/**
 * Skills arrive twice when `cwds` is used: the cwd-scoped list first, then the
 * global list. An enabled duplicate wins, and the result is name-sorted.
 */
export function mergeSkills(...groups: PhoneSkill[][]): PhoneSkill[] {
  const byName = new Map<string, PhoneSkill>();
  for (const group of groups) {
    for (const skill of group) {
      const existing = byName.get(skill.id);
      if (!existing || (!existing.enabled && skill.enabled)) byName.set(skill.id, skill);
    }
  }
  return [...byName.values()].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
  );
}

/**
 * `plugin/list` only returns what a marketplace knows about, so a plugin is
 * offerable when it is installed, enabled, or installed by default.
 */
export function decodePlugins(result: unknown): PhonePlugin[] | null {
  if (!isJsonObject(result)) return null;
  if (!Array.isArray(result.marketplaces)) return null;
  const plugins: PhonePlugin[] = [];
  for (const marketplace of asArray(result.marketplaces)) {
    if (!isJsonObject(marketplace)) continue;
    const marketplaceName = asTrimmedString(marketplace.name).trim();
    const marketplacePath = asTrimmedString(marketplace.path);
    if (!marketplaceName) continue;
    for (const entry of asArray(marketplace.plugins)) {
      if (!isJsonObject(entry)) continue;
      const name = asTrimmedString(entry.name).trim();
      if (!name) continue;
      const iface = isJsonObject(entry.interface) ? entry.interface : null;
      const installPolicy = asTrimmedString(entry.installPolicy);
      plugins.push({
        id: asTrimmedString(entry.id) || `${name}@${marketplaceName}`,
        name,
        marketplaceName,
        marketplacePath,
        displayTitle: asTrimmedString(iface?.displayName).trim() || name,
        shortDescription: asTrimmedString(iface?.shortDescription),
        installed: entry.installed === true,
        enabled: entry.enabled === true,
        installPolicy,
      });
    }
  }
  return plugins;
}

/** Only these plugins can be mentioned; the rest are browse-only entries. */
export function mentionablePlugins(plugins: PhonePlugin[]): PhonePlugin[] {
  const seen = new Map<string, PhonePlugin>();
  for (const plugin of plugins) {
    const offerable = plugin.installed || plugin.enabled || plugin.installPolicy === "INSTALLED_BY_DEFAULT";
    if (!offerable) continue;
    const key = pluginMentionPath(plugin);
    if (!seen.has(key)) seen.set(key, plugin);
  }
  return [...seen.values()];
}

/** Case- and separator-insensitive, so "PR Review" matches "pr-review". */
export function normalizedDiscoveryText(value: string): string {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join(" ");
}

export function pluginMatchesQuery(plugin: PhonePlugin, query: string): boolean {
  const needle = normalizedDiscoveryText(query.trim());
  if (!needle) return true;
  return normalizedDiscoveryText(
    [plugin.name, plugin.displayTitle, plugin.shortDescription, plugin.marketplaceName].join(" ")
  ).includes(needle);
}

export interface PhoneMentionSelection {
  skills: PhoneSkill[];
  plugins: PhonePlugin[];
}

/**
 * Builds the `turn/start` input items for a selection. A skill carries its id
 * (and name/path when known); a plugin mention carries the `@name` token the
 * runtime resolves, with the plugin path attached when the marketplace has one.
 */
export function mentionInputItems(selection: PhoneMentionSelection): JsonValue[] {
  const items: JsonValue[] = [];
  for (const skill of selection.skills) {
    if (!skill.id) continue;
    const payload: Record<string, JsonValue> = { type: "skill", id: skill.id };
    if (skill.name) payload.name = skill.name;
    if (skill.path) payload.path = skill.path;
    items.push(payload as JsonValue);
  }
  for (const plugin of selection.plugins) {
    const name = plugin.name.trim();
    if (!name) continue;
    const payload: Record<string, JsonValue> = { type: "mention", name: `@${name}` };
    payload.path = plugin.marketplacePath || pluginMentionPath(plugin);
    items.push(payload as JsonValue);
  }
  return items;
}

/** Resolves `@name` tokens in a prompt against the known skills and plugins. */
export function resolveMentionTokens(
  text: string,
  skills: PhoneSkill[],
  plugins: PhonePlugin[]
): PhoneMentionSelection {
  const tokens = new Set(
    (text.match(/(?:^|\s)@([a-z0-9][a-z0-9._-]*)/gi) ?? []).map((match) =>
      // A sentence-ending dot is punctuation, not part of the name.
      match.trim().slice(1).replace(/\.+$/, "").toLowerCase()
    )
  );
  // A mentioned plugin implies its display name too, so "@pr-review" and
  // "@Pr Review" both land on the same plugin.
  const pickedSkills = skills.filter((skill) => tokens.has(skill.id));
  const pickedPlugins = plugins.filter((plugin) => tokens.has(plugin.name.toLowerCase()));
  return { skills: pickedSkills, plugins: pickedPlugins };
}

export function skillLabel(skill: PhoneSkill): string {
  const scope = skill.scope ? ` · ${skill.scope}` : "";
  return `${skill.name}${scope}`;
}
