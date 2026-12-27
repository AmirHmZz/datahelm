import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

test("manage access from the fleet workspace on desktop and mobile", async ({
  page,
}) => {
  const uri = process.env.DATAHELM_E2E_MONGO_URI;
  const passwordFile = process.env.DATAHELM_E2E_PASSWORD_FILE;
  test.skip(
    !uri || !passwordFile,
    "Requires a disposable MongoDB and Datahelm fixture",
  );
  const password = readFileSync(passwordFile!, "utf8").trim();
  await page.goto("/");
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /Sign in/ }).click();
  await expect(
    page.getByRole("heading", { name: "Database instances" }),
  ).toBeVisible();

  const session = await (await page.request.get("/api/v1/auth/session")).json();
  const headers = { "X-CSRF-Token": session.csrf_token };
  const instance = await page.request.post("/api/v1/connections", {
    headers,
    data: { name: "Browser MCP fixture", mode: "uri", uri, monitoring: false },
  });
  expect(instance.ok()).toBeTruthy();
  const { id } = await instance.json();
  const users = `/api/v1/connections/${id}/users`;
  const user = `browser_mcp_${randomUUID().replaceAll("-", "")}`;
  const recipient = `Browser recipient ${user.slice(-8)}`;
  try {
    const created = await page.request.post(users, {
      headers,
      data: {
        db: "admin",
        user,
        password: randomUUID(),
        roles: [
          { db: "mcp_browser", role: "read" },
          { db: "mcp_browser_reports", role: "read" },
        ],
      },
    });
    expect(created.ok()).toBeTruthy();
    await page.reload();
    await page
      .getByRole("textbox", { name: "Search instances" })
      .fill("Browser MCP");
    await expect(
      page.getByRole("row").filter({ hasText: "Browser MCP fixture" }),
    ).toHaveCount(1);
    await page
      .getByRole("button", { name: "Open Browser MCP fixture" })
      .click();
    await expect(page).toHaveURL(/\/instances\/.*\/overview/);
    await page
      .getByRole("button", { name: "Users & roles", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Database users" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Database users" }),
    ).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Toggle navigation" }).click();
    await page.getByRole("button", { name: "MCP Access", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "MCP Access" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Issue token", exact: true })
      .click();
    const issue = page.getByRole("dialog", { name: "Issue MCP token" });
    await issue.getByLabel("Recipient").fill(recipient);
    await issue
      .getByRole("combobox", { name: "Database instance", exact: true })
      .click();
    await page
      .getByRole("option", {
        name: "Browser MCP fixture · MongoDB",
        exact: true,
      })
      .click();
    await issue.getByLabel("Database name").fill("mcp_browser");
    await issue.getByLabel("MongoDB username").fill(user);
    await issue.getByRole("button", { name: "Add database target" }).click();
    const second = issue.getByRole("group", { name: "Database target 2" });
    await second.getByRole("combobox", { name: "Database instance" }).click();
    await page
      .getByRole("option", { name: "Browser MCP fixture · MongoDB" })
      .click();
    await second.getByLabel("Database name").fill("mcp_browser_reports");
    await second.getByLabel("MongoDB username").fill(user);
    await issue
      .getByRole("button", { name: "Issue token", exact: true })
      .click();
    const result = page.getByRole("dialog", { name: "MCP token issued" });
    await expect(result.getByLabel("Token secret")).toHaveValue(/^dhm_/);
    const secret = await result.getByLabel("Token secret").inputValue();
    const rpc = (method: string, params = {}) =>
      page.request.post("/mcp", {
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
        },
        data: { jsonrpc: "2.0", id: 1, method, params },
      });
    expect((await (await rpc("tools/list")).json()).result.tools).toHaveLength(
      25,
    );
    const discovery = await rpc("tools/call", {
      name: "list-connections",
      arguments: {},
    });
    expect(
      (await discovery.json()).result.structuredContent.connections,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ database: "mcp_browser" }),
        expect.objectContaining({ database: "mcp_browser_reports" }),
      ]),
    );
    await result.getByRole("button", { name: "Done" }).click();
    await expect(page.getByLabel("Token secret")).toHaveCount(0);
    await page
      .getByRole("button", { name: `Revoke token for ${recipient}` })
      .click();
    await page
      .getByRole("dialog", { name: "Revoke MCP token?" })
      .getByRole("button", { name: "Revoke token" })
      .click();
    await expect(
      page.getByRole("row").filter({ hasText: recipient }),
    ).toContainText("Revoked");
    expect((await rpc("tools/list")).status()).toBe(401);
  } finally {
    await page.request.delete(users, {
      headers,
      data: { db: "admin", name: user },
    });
    await page.request.delete(`/api/v1/connections/${id}`, { headers });
  }
});
