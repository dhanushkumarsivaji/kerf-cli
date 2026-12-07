import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, ADVANCED_COMMANDS, ALIAS_COMMANDS, MAIN_COMMANDS } from "../src/cli/program.js";
import { REMOVED_COMMANDS, removedMessage } from "../src/cli/removed.js";
import { runCli } from "../src/cli/run.js";

/** Names listed in the "Commands:" section of the main help screen. */
function helpCommands(): string[] {
  const help = buildProgram("0.0.0-test").helpInformation();
  const section = help.split("Commands:")[1] ?? "";
  return section
    .split("\n")
    .map((l) => /^ {2}([a-z][a-z-]*)/.exec(l)?.[1])
    .filter((n): n is string => Boolean(n) && n !== "help");
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("4.0 command surface", () => {
  it("the main help shows exactly the six commands; advanced, aliases and stubs are hidden", () => {
    const shown = helpCommands();
    for (const name of [...ADVANCED_COMMANDS, ...Object.keys(REMOVED_COMMANDS)]) expect(shown).not.toContain(name);
    expect(shown).toEqual([...MAIN_COMMANDS]);
    expect(shown).toEqual(["init", "guard", "status", "report", "ci", "doctor"]);
    for (const name of ALIAS_COMMANDS) expect(shown).not.toContain(name);
  });

  it("the help footer names the advanced commands", () => {
    let out = "";
    const program = buildProgram("0.0.0-test").configureOutput({ writeOut: (s) => (out += s) }).exitOverride();
    try {
      program.parse(["node", "kerf", "--help"]);
    } catch {
      // commander throws after printing help when exitOverride is on
    }
    expect(out).toMatch(/Advanced: query, mcp, pricing, import, sync, statusline, hook, monitor/);
  });

  it("advanced commands still exist and have their own help", () => {
    const program = buildProgram("0.0.0-test");
    for (const name of ADVANCED_COMMANDS) {
      const cmd = program.commands.find((c) => c.name() === name);
      expect(cmd, name).toBeDefined();
      expect(cmd!.helpInformation()).toContain(name);
    }
  });
});

describe("removed commands leave a one-line stub", () => {
  it.each(Object.keys(REMOVED_COMMANDS))("kerf %s prints where to go and exits 1", async (name) => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const program = buildProgram("0.0.0-test").exitOverride();
    const result = await runCli(program, ["node", "kerf", name, "--json", "extra-arg"], { env: { KERF_PRICING_AUTO_REFRESH: "0" } });
    expect(result).toEqual({ code: 1, forced: true });
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines).toEqual([removedMessage(name) + "\n"]);
    expect(lines[0]).toMatch(new RegExp(`^kerf ${name} was removed in 4\\.0; use \`kerf `));
  });
});
