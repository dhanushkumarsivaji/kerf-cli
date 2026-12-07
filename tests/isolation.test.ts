import { describe, expect, it } from "vitest";
import { homedir, tmpdir, userInfo } from "node:os";
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { CLAUDE_DIR, KERF_DIR } from "../src/core/paths.js";

describe("tests never touch the developer's real ~/.kerf or ~/.claude", () => {
  it("the default kerf and Claude folders are inside a throwaway home", () => {
    const tmp = realpathSync(tmpdir());
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(homedir().startsWith(tmp + sep)).toBe(true);
    expect(KERF_DIR.startsWith(homedir() + sep)).toBe(true);
    expect(CLAUDE_DIR.startsWith(homedir() + sep)).toBe(true);
  });
});
