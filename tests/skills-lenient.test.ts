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

it("ignores identical copies of a skill when lenient", async () => {
  const base = await mkdtemp(join(tmpdir(), "yada-lenient-"));
  for (const dir of ["first", "second"]) {
    await mkdir(join(base, dir, "same"), { recursive: true });
    await writeFile(join(base, dir, "same", "SKILL.md"), skill("same"));
  }
  const loaded = await loadSkills({
    directories: [join(base, "first"), join(base, "second")],
    authorize: () => Promise.resolve(true),
    lenient: true,
  });
  expect(loaded.skills.map((item) => item.name)).toEqual(["same"]);
  expect(loaded.warnings).toEqual([]);
});

it("loads a skill without its oversized files when lenient", async () => {
  const base = await mkdtemp(join(tmpdir(), "yada-lenient-"));
  await mkdir(join(base, "big"));
  await writeFile(join(base, "big", "SKILL.md"), skill("big"));
  await writeFile(join(base, "big", "diagram.js"), "a".repeat(65_537));
  const loaded = await loadSkills({
    directories: [base],
    authorize: () => Promise.resolve(true),
    lenient: true,
  });
  expect(loaded.skills.map((item) => item.name)).toEqual(["big"]);
  expect(loaded.warnings).toEqual([]);
});
