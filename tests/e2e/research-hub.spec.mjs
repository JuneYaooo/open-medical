import { expect, test } from "@playwright/test";
import { capture, open } from "./helpers.mjs";

test("研究页：本机数据概况、提问、各阶段入口", async ({ page }) => {
  await open(page, "/?view=study");
  await expect(page.getByRole("heading", { name: "研究", exact: true })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "主要业务" });
  await expect(nav.getByRole("button", { name: "研究" })).toHaveAttribute("aria-current", "page");

  const data = page.getByLabel("本机数据概况");
  await expect(data).toContainText("患者");
  const diagnosis = page.getByRole("group", { name: "常见诊断" }).getByRole("button").first();
  await expect(diagnosis).toBeVisible();
  await diagnosis.click();
  await expect(page.getByLabel("研究问题")).toHaveValue(/^我的「.+」患者/);

  await expect(page.getByRole("heading", { name: "文献研究", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "科研统计", exact: true })).toBeVisible();
  await capture(page, "40-research-hub.png", { scroll: ".work-directory" });

  // 子页面的面包屑回到研究，侧栏仍高亮研究。
  await page.getByRole("heading", { name: "文献研究", exact: true }).click();
  const trail = page.getByRole("navigation", { name: "当前位置" });
  await expect(trail.getByRole("button", { name: "研究" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "研究" })).toHaveAttribute("aria-current", "page");
  await trail.getByRole("button", { name: "研究" }).click();

  // 写作模板带着模板回到新建任务。
  await page.getByRole("heading", { name: "个案报告写作", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "个案报告写作" })).toBeVisible();
  await expect(page.getByLabel("任务内容")).toHaveValue(/个案报告/);
});

test("研究页：不连模型按条件找患者，结果可导出、可加入分组", async ({ page }) => {
  await open(page, "/?view=study");
  const finder = page.getByRole("region", { name: "按条件找患者" });
  // 常用条件写的是“糖化血红蛋白”，档案里记的是 HbA1c，两种写法应认成同一项。
  await finder.getByRole("button", { name: "糖化血红蛋白 > 7" }).click();
  const table = finder.getByRole("table");
  await expect(table.getByRole("button", { name: "示例·李婉珍" })).toBeVisible();
  await capture(page, "41-research-find-patients.png", { scroll: ".work-directory" });

  const [download] = await Promise.all([page.waitForEvent("download"), finder.getByRole("button", { name: "导出当前名单（表格）" }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.csv$/);

  await finder.getByPlaceholder("分组名").fill("糖化未达标");
  await finder.getByRole("button", { name: "加入分组", exact: true }).click();
  await expect(finder.getByText(/已把 \d+ 位加入分组「糖化未达标」/)).toBeVisible();

  // 侧栏的首页入口回到今天的待办。
  await page.getByRole("navigation", { name: "主要业务" }).getByRole("button", { name: "首页" }).click();
  await expect(page.getByRole("region", { name: "今天" })).toBeVisible();
});
