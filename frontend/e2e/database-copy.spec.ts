import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mongoEval } from "../../scripts/validate-database-copies.mjs";

test("copy a database with confirmation and recover progress after navigation and reload", async ({
  page,
}) => {
  test.skip(
    process.env.DATAHELM_TEST_INTERNAL_NETWORK !== "1",
    "Database replacement requires the disposable fixture runner",
  );
  test.setTimeout(150000);
  // Earlier browser workflows exercise failed sign-ins and password changes.
  // Respect the production login window instead of disabling authentication limits.
  await new Promise((resolve) => setTimeout(resolve, 61000));
  const name = `browser_copy_${randomUUID().replaceAll("-", "")}`;
  const shell = (version: number, code: string) =>
    execFileSync(
      "docker",
      [
        "exec",
        `datahelm-test-mongo${version}`,
        "mongosh",
        "-u",
        "admin",
        "-p",
        "datahelm-test-only",
        "--authenticationDatabase",
        "admin",
        "--quiet",
        "--eval",
        mongoEval(code),
      ],
      { encoding: "utf8" },
    );
  shell(
    8,
    `db.getSiblingDB('${name}').events.insertMany([{_id:1,n:1},{_id:2,n:2}]);`,
  );
  shell(
    9,
    `db.getSiblingDB('${name}').stale.insertOne({_id:1});assert.commandWorked(db.adminCommand({configureFailPoint:'failCommand',mode:{times:1},data:{failCommands:['insert'],blockConnection:true,blockTimeMS:5000,appName:'Datahelm'}}));`,
  );
  await page.goto("/");
  await page.getByLabel("Username").fill("admin");
  await page
    .getByLabel("Password", { exact: true })
    .fill(readFileSync(process.env.DATAHELM_E2E_PASSWORD_FILE!, "utf8").trim());
  await page.getByRole("button", { name: /Sign in/ }).click();
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeVisible();
  const session = await (await page.request.get("/api/v1/auth/session")).json();
  const ids: string[] = [];
  try {
    for (const version of [8, 9]) {
      const response = await page.request.post("/api/v1/connections", {
        headers: { "X-CSRF-Token": session.csrf_token },
        data: {
          name: `Browser copy server ${version}`,
          mode: "uri",
          uri: `mongodb://admin:datahelm-test-only@mongo${version}:27017/?authSource=admin&directConnection=true`,
          monitoring: false,
        },
      });
      expect(response.ok()).toBeTruthy();
      ids.push((await response.json()).id);
    }
    await page.reload();
    const sidebar = page.getByRole("complementary");
    await sidebar
      .getByRole("button", { name: /Browser copy server 8 MongoDB/ })
      .click();
    await page.getByRole("button", { name: "Databases", exact: true }).click();
    await page.getByRole("button", { name, exact: false }).click();
    await page
      .getByRole("button", { name: "Copy database", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Copy database",
      exact: true,
    });
    await dialog
      .getByRole("combobox", { name: "Destination connection" })
      .click();
    await page
      .getByRole("option", { name: "Browser copy server 9", exact: true })
      .click();
    const submit = dialog.getByRole("button", {
      name: "Drop destination and copy",
    });
    await expect(submit).toBeDisabled();
    await dialog
      .getByLabel("Type the destination database name to confirm")
      .fill(name);
    await submit.click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await page.reload();
    await sidebar
      .getByRole("button", { name: /Browser copy server 9 MongoDB/ })
      .click();
    await page.getByRole("button", { name: "Databases", exact: true }).click();
    const recent = page
      .getByRole("region", { name: "Database copies" })
      .getByLabel("Recent database copies");
    await expect(recent).toContainText("succeeded", { timeout: 30000 });
    await expect(recent).toContainText("2 documents acknowledged");
    shell(
      9,
      `const d=db.getSiblingDB('${name}');assert.eq(2,d.events.countDocuments({}));assert.eq(0,d.getCollectionInfos({name:'stale'}).length);`,
    );
  } finally {
    // Jobs finish even if a browser assertion fails; do not remove in-use saved connections.
    await expect
      .poll(
        async () => {
          const jobs = await (
            await page.request.get("/api/v1/database-copies")
          ).json();
          return jobs.some((j: { status: string }) =>
            ["queued", "running"].includes(j.status),
          );
        },
        { timeout: 30000 },
      )
      .toBe(false);
    for (const id of ids)
      await page.request.delete(`/api/v1/connections/${id}`, {
        headers: { "X-CSRF-Token": session.csrf_token },
      });
    shell(9, "db.adminCommand({configureFailPoint:'failCommand',mode:'off'})");
    for (const version of [8, 9])
      shell(version, `db.getSiblingDB('${name}').dropDatabase()`);
  }
});
