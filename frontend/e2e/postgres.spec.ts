import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
test.skip(
  !process.env.DATAHELM_PG_HOST,
  "Requires the disposable SQL fixtures",
);
test("PostgreSQL onboarding and database switching", async ({ page }) => {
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
  await page.getByLabel("Switch database").fill("other");
  await page.getByRole("button", { name: "Switch", exact: true }).click();
  await expect(page).toHaveURL(/database=other/);
  await expect(
    page.getByRole("cell", { name: "records", exact: true }),
  ).toHaveCount(0);
  for (const name of ["Users & roles", "Operations", "Topology"])
    await page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByText("Write-ahead log")).toBeVisible();
  await expect(page.locator(".error")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Edit connection" }).click();
  await expect(
    dialog.getByRole("button", { name: "Save changes" }),
  ).toBeInViewport();
  await expect(
    dialog.getByRole("button", { name: "Back to database engines" }),
  ).toHaveCount(0);
});
