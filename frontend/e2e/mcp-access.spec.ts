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
          { db: "mcp_browser_archive", role: "read" },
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
    const rpc = (method: string, params = {}, bearer = secret) =>
      page.request.post("/mcp", {
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
        },
        data: { jsonrpc: "2.0", id: 1, method, params },
      });
    expect((await (await rpc("tools/list")).json()).result.tools).toHaveLength(
      25,
    );
    const listTargets = async (bearer = secret) => {
      const discovery = await rpc(
        "tools/call",
        {
          name: "list-connections",
          arguments: {},
        },
        bearer,
      );
      expect(discovery.ok()).toBeTruthy();
      return (await discovery.json()).result.structuredContent.connections as {
        database: string;
        connectionId: string;
      }[];
    };
    const before = await listTargets();
    expect(before).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ database: "mcp_browser" }),
        expect.objectContaining({ database: "mcp_browser_reports" }),
      ]),
    );
    await result.getByRole("button", { name: "Done" }).click();
    await expect(page.getByLabel("Token secret")).toHaveCount(0);
    await page
      .getByRole("button", { name: `Edit token for ${recipient}` })
      .click();
    const edit = page.getByRole("dialog", { name: "Edit MCP token" });
    const databaseInputs = edit.getByLabel("Database name");
    const reports =
      (await databaseInputs.first().inputValue()) === "mcp_browser_reports"
        ? databaseInputs.first()
        : databaseInputs.last();
    await reports.fill("mcp_browser_archive");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(edit).toHaveCount(0);
    const after = await listTargets();
    expect(after.map((target) => target.database).sort()).toEqual([
      "mcp_browser",
      "mcp_browser_archive",
    ]);
    expect(after.find((target) => target.database === "mcp_browser")).toEqual(
      before.find((target) => target.database === "mcp_browser"),
    );
    const removed = await rpc("tools/call", {
      name: "disconnect",
      arguments: {
        connectionId: before.find(
          (target) => target.database === "mcp_browser_reports",
        )!.connectionId,
      },
    });
    expect((await removed.json()).result.isError).toBe(true);

    async function regenerate() {
      await page
        .getByRole("button", { name: `Regenerate token for ${recipient}` })
        .click();
      await page
        .getByRole("dialog", { name: "Regenerate MCP token?" })
        .getByRole("button", { name: "Regenerate token" })
        .click();
      const regenerated = page.getByRole("dialog", {
        name: "MCP token regenerated",
      });
      await expect(regenerated.getByLabel("Token secret")).toHaveValue(/^dhm_/);
      const replacement = await regenerated
        .getByLabel("Token secret")
        .inputValue();
      await regenerated.getByRole("button", { name: "Done" }).click();
      return replacement;
    }

    const rotated = await regenerate();
    expect(rotated).not.toBe(secret);
    expect((await rpc("tools/list")).status()).toBe(401);
    expect(await listTargets(rotated)).toEqual(after);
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
    expect((await rpc("tools/list", {}, rotated)).status()).toBe(401);
    const reactivated = await regenerate();
    expect(await listTargets(reactivated)).toEqual(after);
    await page
      .getByRole("button", { name: `Delete token for ${recipient}` })
      .click();
    const deletion = page.getByRole("dialog", { name: "Delete MCP token?" });
    await deletion.getByRole("button", { name: "Delete token" }).click();
    await expect(deletion).toHaveCount(0);
    await expect(
      page.getByRole("row").filter({ hasText: recipient }),
    ).toHaveCount(0);
    expect((await rpc("tools/list", {}, reactivated)).status()).toBe(401);
  } finally {
    await page.request.delete(users, {
      headers,
      data: { db: "admin", name: user },
    });
    await page.request.delete(`/api/v1/connections/${id}`, { headers });
  }
});
