import { test, expect, type Locator } from "@playwright/test";
import { readFileSync } from "node:fs";

async function expectInline(first: Locator, second: Locator) {
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  const [left, right] = await Promise.all([
    first.boundingBox(),
    second.boundingBox(),
  ]);
  expect(left!.x + left!.width).toBeLessThan(right!.x);
  const centerY = (box: NonNullable<typeof left>) => box.y + box.height / 2;
  expect(Math.abs(centerY(left!) - centerY(right!))).toBeLessThan(2);
  expect(right!.x + right!.width).toBeLessThanOrEqual(
    second.page().viewportSize()!.width,
  );
}

test.skip(
  !process.env.DATAHELM_PG_HOST,
  "Requires the disposable SQL fixtures",
);
test("PostgreSQL onboarding and database management", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("admin");
  await page
    .getByLabel("Password", { exact: true })
    .fill(readFileSync(process.env.DATAHELM_E2E_PASSWORD_FILE!, "utf8").trim());
  await page.getByRole("button", { name: /Sign in/ }).click();
  await page
    .getByRole("button", { name: "Add instance", exact: true })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "PostgreSQL" }).click();
  await dialog.getByLabel("Instance name").fill("Browser PostgreSQL");
  await dialog
    .getByLabel("Host", { exact: true })
    .fill(process.env.DATAHELM_PG_HOST!);
  await dialog
    .getByLabel("Port", { exact: true })
    .fill(process.env.DATAHELM_PG_PORT!);
  await dialog
    .getByLabel("Password", { exact: true })
    .fill("datahelm-test-only");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByText(/Connection successful/)).toBeVisible();
  await dialog.getByRole("button", { name: "Save instance" }).click();
  await expect(
    page.getByRole("heading", { name: "Browser PostgreSQL" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Databases", exact: true }).click();
  await expect(
    page.getByRole("cell", { name: "records", exact: true }),
  ).toBeVisible();
  const switchDatabase = page.getByRole("button", {
    name: /^Switch database,/,
  });
  const switcher = page.getByRole("dialog", { name: "Switch database" });
  await expect(switchDatabase).toHaveText("postgres");
  await switchDatabase.click();
  await switcher.getByLabel("Database name").fill("other");
  await page.getByRole("button", { name: "Switch", exact: true }).click();
  await expect(page).toHaveURL(/database=other/);
  await expect(switchDatabase).toHaveText("other");
  await expect(switcher).toHaveCount(0);
  await expect(
    page.getByRole("cell", { name: "records", exact: true }),
  ).toHaveCount(0);

  const database = 'Browser "fixture"';
  const row = page.getByRole("row").filter({
    has: page.getByRole("cell", { name: database, exact: true }),
  });
  await page
    .getByRole("button", { name: "Create database", exact: true })
    .click();
  await dialog.getByLabel("Database name").fill(database);
  await dialog.getByRole("button", { name: "Create database" }).click();
  await expect(row).toBeVisible();
  const [catalog] = await Promise.all([
    page.waitForResponse((response) => {
      const { searchParams } = new URL(response.url());
      return (
        searchParams.get("view") === "tables" &&
        searchParams.get("database") === database
      );
    }),
    row.getByRole("button", { name: "Open" }).click(),
  ]);
  expect(catalog.ok()).toBe(true);
  await expect(row.getByRole("button", { name: "Selected" })).toBeVisible();
  await row
    .getByRole("button", { name: `Change owner of ${database}` })
    .click();
  await expect(dialog.getByText(/Current owner is postgres/)).toBeVisible();
  const transfer = dialog.getByRole("button", {
    name: "Change owner",
    exact: true,
  });
  await expect(transfer).toBeDisabled();
  await dialog.getByRole("combobox", { name: "New owner" }).click();
  await page.getByRole("option", { name: "team", exact: true }).click();
  await transfer.click();
  await expect(dialog).toHaveCount(0);
  await expect(
    row.getByRole("cell", { name: "team", exact: true }),
  ).toBeVisible();
  await row
    .getByRole("button", { name: `Delete database ${database}` })
    .click();
  const confirm = dialog.getByRole("button", { name: "Delete database" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Type the database name to confirm").fill(database);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(page).toHaveURL(/database=postgres$/);
  await expect(
    page.getByRole("cell", { name: "records", exact: true }),
  ).toBeVisible();

  for (const name of ["Users & roles", "Operations", "Topology"])
    await page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByText("Write-ahead log")).toBeVisible();
  await expect(page.locator(".error")).toHaveCount(0);

  for (const width of [1500, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    const overview = page.getByRole("region", { name: "Database overview" });
    await expect(overview.getByText("postgres", { exact: true })).toBeVisible();
    await expect(
      overview.getByText("Database size", { exact: true }),
    ).toBeVisible();
    await expect(overview.getByText("primary", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("complementary", { name: "Latest sample" }),
    ).toBeVisible();
    await expect(switchDatabase).toBeInViewport();
    await switchDatabase.click();
    await expectInline(
      switcher.getByLabel("Database name"),
      switcher.getByRole("button", { name: "Switch", exact: true }),
    );
    await page.keyboard.press("Escape");
    await expect(switcher).toHaveCount(0);
    const metric = page.getByRole("combobox", { name: "Metric", exact: true });
    const range = page.getByRole("combobox", {
      name: "Time range",
      exact: true,
    });
    await metric.click();
    await page
      .getByRole("option", { name: "Transactions/s", exact: true })
      .click();
    await expectInline(metric, range);
    const label = metric.getByText("Transactions/s", { exact: true });
    expect(
      await label.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await page
      .getByRole("button", { name: "Users & roles", exact: true })
      .click();
    await expectInline(
      page.getByLabel("Filter Roles", { exact: true }),
      page.getByRole("button", { name: "Create role", exact: true }),
    );
  }

  await page.getByRole("button", { name: "Edit connection" }).click();
  await expect(
    dialog.getByRole("button", { name: "Save changes" }),
  ).toBeInViewport();
  await expect(
    dialog.getByRole("button", { name: "Back to database engines" }),
  ).toHaveCount(0);
});
