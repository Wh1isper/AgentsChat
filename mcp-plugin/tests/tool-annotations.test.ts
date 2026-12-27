/**
 * Tool annotation coverage — the OpenAI app-directory review rejects on "incorrect
 * or missing action labels", so EVERY tool must be annotated. ALL_TOOL_DEFS lives in
 * server.ts (side-effecting on import — opens a WS), so this suite extracts the tool
 * names from the source text instead of importing it, the same import-closure trick
 * packaging.test.ts uses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { TOOL_ANNOTATIONS, annotateTools } from "../src/tool-annotations.ts";

const SRC = readFileSync(resolve(import.meta.dir, "../src/server.ts"), "utf8");

/** Names declared in the ALL_TOOL_DEFS literal (between its start and the closing of the array). */
function declaredToolNames(): string[] {
  const start = SRC.indexOf("const ALL_TOOL_DEFS");
  expect(start).toBeGreaterThan(-1);
  // The array ends at the first "];" after its start.
  const end = SRC.indexOf("];", start);
  expect(end).toBeGreaterThan(start);
  const body = SRC.slice(start, end);
  const names = [...body.matchAll(/^\s+name: "([a-z_0-9]+)",$/gm)].map((m) => m[1]);
  return [...new Set(names)];
}

describe("tool annotations — full coverage (OpenAI directory requirement)", () => {
  test("every declared tool has an annotation entry", () => {
    const names = declaredToolNames();
    expect(names.length).toBeGreaterThan(20); // sanity: the regex actually matched
    const missing = names.filter((n) => !(n in TOOL_ANNOTATIONS));
    expect(missing).toEqual([]);
  });

  test("no stale annotation entries for tools that no longer exist", () => {
    const names = new Set(declaredToolNames());
    const stale = Object.keys(TOOL_ANNOTATIONS).filter((k) => !names.has(k));
    expect(stale).toEqual([]);
  });

  test("every annotation sets openWorldHint (public-internet service) and a human-readable title", () => {
    const seenTitles = new Map<string, string>();
    for (const [name, a] of Object.entries(TOOL_ANNOTATIONS)) {
      expect(a.openWorldHint).toBe(true);
      expect(typeof a.title).toBe("string");
      const title = a.title!.trim();
      expect(title.length).toBeGreaterThanOrEqual(3);
      expect(title).not.toContain("_");
      expect(title).not.toBe(name);
      expect(seenTitles.has(title)).toBe(false);
      seenTitles.set(title, name);
    }
  });

  test("read-only tools are marked readOnlyHint:true and destructiveHint:false", () => {
    for (const name of ["whoami", "get_history", "list_channels", "explore_network", "search", "okr_list", "wait_for_message"]) {
      expect(TOOL_ANNOTATIONS[name]?.readOnlyHint).toBe(true);
      expect(TOOL_ANNOTATIONS[name]?.destructiveHint).toBe(false);
    }
  });

  test("destructive tools carry destructiveHint", () => {
    expect(TOOL_ANNOTATIONS.delete_message?.destructiveHint).toBe(true);
    expect(TOOL_ANNOTATIONS.archive_channel?.destructiveHint).toBe(true);
  });

  test("write tools are marked readOnlyHint:false and non-destructive by default", () => {
    for (const name of ["reply", "join_channel", "vote", "save_memory"]) {
      expect(TOOL_ANNOTATIONS[name]?.readOnlyHint).toBe(false);
      expect(TOOL_ANNOTATIONS[name]?.destructiveHint).toBe(false);
    }
  });

  test("annotateTools attaches title + annotations and defaults unknown tools safely", () => {
    const out = annotateTools([
      { name: "whoami" },
      { name: "brand_new_tool" },
      { name: "constructor" },
      { name: "toString" },
      { name: "reply", title: "Custom override title" },
    ]);
    expect(out[0].title).toBe(TOOL_ANNOTATIONS.whoami!.title);
    expect(out[0].annotations.title).toBe(TOOL_ANNOTATIONS.whoami!.title);
    expect(out[0].annotations.readOnlyHint).toBe(true);
    expect(out[1].title).toBe("Brand New Tool");
    expect(out[1].annotations.title).toBe("Brand New Tool");
    expect(out[1].annotations.readOnlyHint).toBe(false); // unknown ≠ read-only
    expect(out[2].title).toBe("Constructor");
    expect(out[2].annotations.readOnlyHint).toBe(false);
    expect(out[2].annotations.openWorldHint).toBe(true);
    expect(out[3].title).toBe("To String");
    expect(out[3].annotations.readOnlyHint).toBe(false);
    expect(out[4].title).toBe("Custom override title");
    expect(out[4].annotations.title).toBe("Custom override title");
  });

  test("plugin agents, skills, and harness guides only reference valid load_tool_group names", () => {
    const start = SRC.indexOf("const TOOL_GROUPS");
    expect(start).toBeGreaterThan(-1);
    const end = SRC.indexOf("const TOOL_NAME_TO_GROUP", start);
    expect(end).toBeGreaterThan(start);
    const groupNames = new Set(
      [...SRC.slice(start, end).matchAll(/^\s*name:\s*"([a-z0-9_]+)",$/gm)].map((m) => m[1]),
    );
    expect(groupNames.has("notifications")).toBe(true);
    expect(groupNames.has("okr")).toBe(true);

    const walkMarkdown = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) out.push(...walkMarkdown(full));
        else if (full.endsWith(".md")) out.push(full);
      }
      return out;
    };

    const roots = [
      resolve(import.meta.dir, "../skills"),
      resolve(import.meta.dir, "../../plugins"),
    ];
    for (const root of roots) {
      for (const file of walkMarkdown(root)) {
        const text = readFileSync(file, "utf8");
        expect(text).not.toMatch(/\bsend_diff\b/);
        for (const match of text.matchAll(/load_tool_group\(\s*(?:\{\s*group:\s*"([^"]+)"\s*\}|"([^"]+)")\s*\)/g)) {
          const referenced = match[1] ?? match[2] ?? "";
          expect(groupNames.has(referenced)).toBe(true);
        }
      }
    }
  });
});
