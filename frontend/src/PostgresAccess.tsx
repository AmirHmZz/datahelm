import { useState } from "react";
import {
  Table,
  type Apply,
  type Change,
  type Row,
  type Scope,
} from "./PostgreSQLViews";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { SelectControl } from "./components/ui/select";
import { ErrorBox } from "./App";

const privileges: Record<string, string[]> = {
  database: ["CONNECT", "CREATE", "TEMPORARY"],
  schema: ["USAGE", "CREATE"],
  table: [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
  ],
  column: ["SELECT", "INSERT", "UPDATE", "REFERENCES"],
  sequence: ["USAGE", "SELECT", "UPDATE"],
  routine: ["EXECUTE"],
};
function role(r?: Row): Change {
  return {
    action: "role",
    name: String(r?.name ?? ""),
    create: !r,
    login: r ? !!r.login : true,
    inherit: r ? !!r.inherit : true,
    createdb: !!r?.createdb,
    createrole: !!r?.createrole,
    password: null,
  };
}
export default function PostgresAccess({
  scope,
  apply,
}: {
  scope: Scope;
  apply: Apply;
}) {
  const [edit, setEdit] = useState<Change>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  function open(c: Change) {
    setError("");
    setEdit(c);
  }
  function field(key: string, label: string, disabled = false) {
    const value = String(edit?.[key as keyof Change] ?? "");
    return (
      <label>
        {label}
        <input
          required={key !== "password"}
          type={key === "password" ? "password" : "text"}
          autoComplete="off"
          disabled={disabled}
          value={value}
          onChange={(e) => setEdit({ ...edit!, [key]: e.target.value })}
        />
      </label>
    );
  }
  function check(key: string, label: string) {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={Boolean(edit?.[key as keyof Change])}
          onChange={(e) => setEdit({ ...edit!, [key]: e.target.checked })}
        />
        {label}
      </label>
    );
  }
  return (
    <>
      <p className="notice">
        Roles and memberships apply to the entire PostgreSQL cluster. Object
        privileges below apply to {scope.database}.
      </p>
      <Table
        scope={scope}
        view="roles"
        title="Roles"
        buttons={
          <Button size="sm" onClick={() => open(role())}>
            Create role
          </Button>
        }
        action={(r) => (
          <div className="toolbar">
            <Button variant="outline" size="sm" onClick={() => open(role(r))}>
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => open({ action: "drop", name: String(r.name) })}
            >
              Drop
            </Button>
          </div>
        )}
      />
      <Table
        scope={scope}
        view="memberships"
        title="Memberships"
        buttons={
          <Button
            size="sm"
            onClick={() =>
              open({
                action: "membership",
                role: "",
                member: "",
                admin: false,
                revoke: false,
              })
            }
          >
            Grant membership
          </Button>
        }
        action={(r) => (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              open({
                action: "membership",
                role: String(r.role),
                member: String(r.member),
                revoke: true,
                admin: false,
              })
            }
          >
            Revoke
          </Button>
        )}
      />
      <Table
        scope={scope}
        view="privileges"
        title={"Access control lists · " + scope.database}
        buttons={
          <Button
            size="sm"
            onClick={() =>
              open({
                action: "privilege",
                role: "",
                kind: "table",
                schema: "public",
                object: "",
                column: "",
                privilege: "SELECT",
                revoke: false,
                defaults: false,
                grant_option: false,
              })
            }
          >
            Manage privileges
          </Button>
        }
      />
      {edit && (
        <Dialog
          open
          onOpenChange={(v) => !v && !busy && setEdit(undefined)}
          title={
            edit.action === "role"
              ? edit.create
                ? "Create role"
                : "Edit role"
              : edit.action === "drop"
                ? "Drop role " + edit.name + "?"
                : edit.action === "membership"
                  ? edit.revoke
                    ? "Revoke membership?"
                    : "Grant membership"
                  : "Manage privileges"
          }
          description={
            edit.action === "privilege"
              ? "Database · " + scope.database
              : "Cluster-wide change"
          }
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError("");
              try {
                await apply(edit);
                setEdit(undefined);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <fieldset disabled={busy}>
              {edit.action === "role" && (
                <>
                  <div className="form-grid">
                    {field("name", "Role name", !edit.create)}
                    {field("password", "New password")}
                  </div>
                  {check("login", "Allow login")}
                  {check("inherit", "Inherit privileges")}
                  {check("createdb", "Create databases")}
                  {check("createrole", "Create roles")}
                  <p className="notice">
                    Leave the password blank to skip password changes.
                  </p>
                </>
              )}
              {edit.action === "membership" && (
                <>
                  <div className="form-grid">
                    {field("role", "Role", edit.revoke)}
                    {field("member", "Member", edit.revoke)}
                  </div>
                  {!edit.revoke && check("admin", "With admin option")}
                </>
              )}
              {edit.action === "privilege" && (
                <>
                  <div className="form-grid">
                    {field("role", "Role")}
                    <label>
                      Object type
                      <SelectControl
                        label="Object type"
                        options={Object.keys(privileges).map((value) => ({
                          value,
                          label: value,
                        }))}
                        value={edit.kind}
                        onValueChange={(kind) =>
                          setEdit({
                            ...edit,
                            kind,
                            defaults: false,
                            privilege: privileges[kind][0],
                          })
                        }
                      />
                    </label>
                    {edit.kind !== "database" &&
                      !(edit.defaults && edit.kind === "schema") &&
                      field("schema", "Schema")}
                    {!edit.defaults &&
                      !["database", "schema"].includes(edit.kind) &&
                      field("object", "Object name")}
                    {edit.kind === "column" && field("column", "Column")}
                    <label>
                      Privilege
                      <SelectControl
                        label="Privilege"
                        options={[...privileges[edit.kind], "ALL"].map(
                          (value) => ({ value, label: value }),
                        )}
                        value={edit.privilege}
                        onValueChange={(privilege) =>
                          setEdit({ ...edit, privilege })
                        }
                      />
                    </label>
                  </div>
                  {!["database", "column"].includes(edit.kind) &&
                    check(
                      "defaults",
                      "Default privileges for future objects created by the connected account",
                    )}
                  {check("revoke", "Revoke privilege")}
                  {check(
                    "grant_option",
                    edit.revoke
                      ? "Revoke grant option only"
                      : "With grant option",
                  )}
                </>
              )}
              {edit.action === "drop" && (
                <p>
                  This removes the role across all databases and revokes its
                  Datahelm MCP tokens.
                </p>
              )}
              <ErrorBox error={error} />
              <div className="form-footer">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setEdit(undefined)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant={
                    edit.action === "drop" || ("revoke" in edit && edit.revoke)
                      ? "destructive"
                      : "default"
                  }
                >
                  {edit.action === "drop"
                    ? "Drop role"
                    : "revoke" in edit && edit.revoke
                      ? "Revoke"
                      : "Save changes"}
                </Button>
              </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  );
}
