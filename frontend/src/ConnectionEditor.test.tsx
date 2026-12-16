import { expect, test, vi } from "vitest";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import ConnectionEditor from "./ConnectionEditor";
test("URI mode offers a protected credential input and hidden SSH secrets", async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  render(<ConnectionEditor onClose={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "MongoDB" }));
  fireEvent.keyDown(
    screen.getByRole("combobox", { name: "Connection method" }),
    { key: "ArrowDown" },
  );
  fireEvent.click(
    await screen.findByRole("option", { name: "Connection URI" }),
  );
  expect(screen.getByLabelText(/MongoDB URI/)).toHaveAttribute(
    "autocomplete",
    "off",
  );
  fireEvent.click(screen.getByRole("button", { name: "SSH tunnel" }));
  expect(screen.getByLabelText("SSH password")).toHaveAttribute(
    "type",
    "password",
  );
  expect(screen.getByLabelText("Key passphrase")).toHaveAttribute(
    "type",
    "password",
  );
  cleanup();
});

test("engine drafts keep PostgreSQL credentials isolated", () => {
  render(<ConnectionEditor onClose={vi.fn()} onSaved={vi.fn()} />);
  const choose = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }));
  choose("PostgreSQL");
  expect(screen.getByLabelText("Port")).toHaveValue(5432);
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "local-draft" },
  });
  choose("Back to database engines");
  choose("ClickHouse");
  expect(screen.getByLabelText("Password")).toHaveValue("");
  choose("Back to database engines");
  choose("PostgreSQL");
  expect(screen.getByLabelText("Password")).toHaveValue("local-draft");
  choose("TLS / SSL");
  expect(screen.queryByLabelText(/Allow invalid/)).not.toBeInTheDocument();
  cleanup();
});
