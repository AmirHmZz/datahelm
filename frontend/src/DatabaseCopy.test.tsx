import { afterEach, expect, test, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DatabaseCopy from "./DatabaseCopy";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const connections = [
  { id: "source", config: { name: "Server A", engine: "mongodb" } },
  { id: "destination", config: { name: "Server B", engine: "mongodb" } },
  { id: "warehouse", config: { name: "Warehouse", engine: "clickhouse" } },
];
const queued = {
  id: "copy1",
  source_connection_id: "source",
  source_connection_name: "Server A",
  source_database: "app",
  destination_connection_id: "destination",
  destination_connection_name: "Server B",
  destination_database: "app",
  status: "queued",
  phase: "queued",
  documents_copied: "0",
  collections_completed: 0,
  collections_total: 0,
  destination_drop_started: false,
  created_at: Date.now(),
};
function mount(jobs: unknown[] = []) {
  let currentJobs = jobs;
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, options) => {
      if (options?.method === "POST") currentJobs = [queued, ...currentJobs];
      const value = String(input).endsWith("/connections")
        ? connections
        : options?.method === "POST"
          ? queued
          : currentJobs;
      return new Response(JSON.stringify(value), {
        status: options?.method === "POST" ? 202 : 200,
      });
    });
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={cache}>
      <DatabaseCopy id="source" database="app" />
    </QueryClientProvider>,
  );
  return { fetch, cache };
}
async function openForm() {
  const button = screen.getByRole("button", { name: "Copy database" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  fireEvent.keyDown(
    screen.getByRole("combobox", { name: "Destination connection" }),
    { key: "ArrowDown" },
  );
  expect(
    screen.queryByRole("option", { name: "Warehouse" }),
  ).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole("option", { name: "Server B" }));
}
test("replacement requires the exact destination name and submits only once", async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const { fetch, cache } = mount();
  await openForm();
  const submit = screen.getByRole("button", {
    name: "Drop destination and copy",
  });
  expect(submit).toBeDisabled();
  const confirmation = screen.getByLabelText(
    "Type the destination database name to confirm",
  );
  fireEvent.change(confirmation, { target: { value: "APP" } });
  expect(submit).toBeDisabled();
  fireEvent.change(confirmation, { target: { value: "app" } });
  fireEvent.click(submit);
  await screen.findByText("queued", { selector: "strong" });
  const posts = fetch.mock.calls.filter(
    ([, options]) => options?.method === "POST",
  );
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0][1]!.body as string)).toEqual({
    source_connection_id: "source",
    source_database: "app",
    destination_connection_id: "destination",
    destination_database: "app",
    confirmation: "app",
  });
  cache.clear();
});
test("active jobs survive remount and block another copy", async () => {
  const { cache } = mount([
    {
      ...queued,
      status: "running",
      phase: "copying_documents",
      documents_copied: "9007199254740993",
      destination_drop_started: true,
    },
  ]);
  await screen.findByText(/9007199254740993 documents acknowledged/);
  expect(screen.getByRole("button", { name: "Copy database" })).toBeDisabled();
  expect(screen.getByText(/Destination replacement began/)).toBeVisible();
  cache.clear();
});
test("terminal jobs refresh destination metadata and expose partial failures", async () => {
  const { cache } = mount([
    {
      ...queued,
      status: "failed",
      destination_drop_started: true,
      error: "Destination insert timed out",
    },
  ]);
  const invalidate = vi.spyOn(cache, "invalidateQueries");
  await screen.findByText("Destination insert timed out");
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ["databases", "destination"],
  });
  expect(screen.getByText(/Destination replacement began/)).toBeVisible();
  cache.clear();
});
test("a lost start response refreshes jobs without retrying the destructive request", async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const { fetch, cache } = mount();
  await openForm();
  fetch.mockImplementation(async (input, options) => {
    if (options?.method === "POST") throw new Error("Network response lost");
    return new Response(
      JSON.stringify(
        String(input).endsWith("/connections") ? connections : [queued],
      ),
    );
  });
  fireEvent.change(
    screen.getByLabelText("Type the destination database name to confirm"),
    { target: { value: "app" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Drop destination and copy" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Network response lost",
  );
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Drop destination and copy" }),
    ).toBeDisabled(),
  );
  expect(
    fetch.mock.calls.filter(([, options]) => options?.method === "POST"),
  ).toHaveLength(1);
  cache.clear();
});
