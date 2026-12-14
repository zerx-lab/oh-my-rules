import { expect, open, test } from "nsh/test";

test("search filters skills and resets the detail pane", async () => {
  const app = await open(".", { width: 800, height: 384 });
  await app.waitFor("id:detail >> text:init-memory");
  const directory = app.layout("id:directory")!;
  const detail = app.layout("id:detail")!;
  expect(detail.x).toBeGreaterThanOrEqual(directory.x + directory.width);
  await app.type("label:搜索技能", "no-such-skill-000");
  await app.waitFor("没有匹配的技能");
  expect(app.shows("id:detail >> text:init-memory")).toBe(false);
  await app.press("清空");
  await app.waitFor("id:detail >> text:init-memory");
  await app.press("F5 刷新");
  await app.waitFor("text:/^已同步 · 本地 /");
});

test("picking agents adds and drops their install locations", async () => {
  const app = await open(".", { width: 800, height: 384 });
  const claude = "id:detail >> text:/[.]claude[\\\\/]skills[\\\\/]init-memory$/";
  await app.waitFor("id:detail >> text:init-memory");
  const before = app.shows(claude);
  const toggle = async () => {
    await app.press("F3 目标 Agent");
    await app.press("label:Claude Code");
    await app.press("完成");
  };
  await toggle();
  await app.waitUntil(() => app.shows(claude) !== before);
  expect(app.storage().agents.split("\n").includes("Claude Code")).toBe(!before);
  await toggle();
  await app.waitUntil(() => app.shows(claude) === before);
  expect(app.storage().agents.split("\n").includes("Claude Code")).toBe(before);
});

test("the agents picked last time are picked again", async () => {
  const app = await open(".", { width: 800, height: 384, storage: { agents: "Claude Code" } });
  await app.waitFor("id:detail >> text:/[.]claude[\\\\/]skills[\\\\/]init-memory$/");
  expect(app.shows("id:detail >> text:安装位置 · 2 处")).toBe(true);
});

test("compact terminal stacks the list above the selected skill", async () => {
  const app = await open(".", { width: 400, height: 384 });
  await app.waitFor("id:detail >> text:init-memory");
  const directory = app.layout("id:directory")!;
  const detail = app.layout("id:detail")!;
  expect(detail.y).toBeGreaterThanOrEqual(directory.y + directory.height);
  expect(detail.height).toBeGreaterThan(0);
  await app.press("label:可更新");
  expect(app.shows("没有可更新的技能") || app.shows("F7 更新")).toBe(true);
  await app.press("label:全部");
  await app.waitFor("id:detail >> text:init-memory");
});
