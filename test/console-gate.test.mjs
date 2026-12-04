import { describe, it, expect } from "vitest";
import { classifyConsole, KNOWN } from "../test-e2e/lib/console-gate.mjs";

const TASHA = "[error] Error: Error thrown in hooked function 'insertReplacements' for hook "
  + "'dnd5e.initializeItemSource'. advancementList.values is not a function";
const ART_404 = "[error] Failed to load resource: the server responded with a status of 404 (Not Found)"
  + " — https://127.0.0.1:30099/modules/world/assets/art/barbarian.webp";

describe("console gate", () => {
  it("fails on errors, uncaught exceptions, failed loads and warnings, and not on chatter", () => {
    const { unexpected, warnings } = classifyConsole([
      "[log] Foundry VTT | Constructed index of dnd5e.rules Compendium containing 20 entries",
      "[warning] You are accessing a deprecated property",
      ART_404,
      "[pageerror] boom\nError: boom",
      "[error] [unhandledrejection] Item \"x\" does not exist!"
    ], { mode: "console-check" });
    expect(unexpected).toHaveLength(4);
    expect(unexpected[0]).toMatch(/^\[warning\]/);
    expect(unexpected[1]).toContain("modules/world/assets/art/barbarian.webp");
    expect(warnings).toBe(1);
  });

  it("allows a known error only in the suites it is scoped to", () => {
    expect(classifyConsole([TASHA], { mode: "content-update" }).unexpected).toEqual([]);
    expect(classifyConsole([TASHA], { mode: "content-update" }).allowed[0].reason).toMatch(/Tasha/);
    // Anywhere else it is exactly the regression the gate exists for.
    expect(classifyConsole([TASHA], { mode: "console-check" }).unexpected).toEqual([TASHA]);
    expect(classifyConsole([TASHA]).unexpected).toEqual([TASHA]);
  });

  it("allows a third-party error only in its world, and only when its stack names that package", () => {
    const ember = "[warning] Error: The value of CONFIG.DND5E.senses has been changed to an object.\n"
      + "    at #categorizeAdvancements (https://x/modules/ember/scripts/ember2.mjs:1:1)";
    const ours = "[warning] Error: The value of CONFIG.DND5E.senses has been changed to an object.\n"
      + "    at sensesText (https://x/modules/sogrom-dnd5e-character-creator/scripts/app/compare.mjs:1:1)";
    expect(classifyConsole([ember], { world: "playwright-ember" }).unexpected).toEqual([]);
    expect(classifyConsole([ember], { world: "playwright" }).unexpected).toEqual([ember]);
    expect(classifyConsole([ours], { world: "playwright-ember" }).unexpected).toEqual([ours]);
  });

  it("reads from an offset, to gate part of a session", () => {
    expect(classifyConsole([ART_404, "[log] fine"], { from: 1 }).unexpected).toEqual([]);
  });

  it("gives every known error a pattern and a written reason", () => {
    for ( const k of KNOWN ) {
      expect(k.pattern).toBeInstanceOf(RegExp);
      expect(k.reason.length).toBeGreaterThan(30);
    }
  });
});
