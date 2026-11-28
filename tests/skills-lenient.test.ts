import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSkills } from "../src/index.js";

const skill = (description: string) =>
  `---\ndescription: ${description}\n---\nDo the thing.`;

it("skips invalid, duplicate and symlinked skills when lenient", async () => {
  const base = await mkdtemp(join(tmpdir(), "yada-lenient-"));
  const first = join(base, "first");
  const second = join(base, "second");
  for (const [dir, name, source] of [
    [first, "good", skill("first")],
    [first, "plain", "no frontmatter"],
    [second, "good", skill("second")],
    [second, "other", skill("other")],
  ] as const) {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, "SKILL.md"), source);
  }
  await symlink(join(base, "first"), join(second, "linked"));
  const options = {
    directories: [first, second],
    authorize: () => Promise.resolve(true),
  };
  const lenient = await loadSkills({ ...options, lenient: true });
  expect(lenient.skills.map((item) => item.name)).toEqual(["good", "other"]);
  expect(lenient.skills[0]?.description).toBe("first");
  expect(lenient.warnings.join("\n")).toMatch(/plain[\s\S]*Skipped/i);
  await expect(loadSkills(options)).rejects.toThrow();
});
