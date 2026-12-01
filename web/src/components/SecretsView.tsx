/**
 * Secrets page: names of stored secrets, with add, replace and delete. Values are write-only; the
 * server never sends them back, so this page never shows one.
 */
import { BlurFade } from "@/components/ui/blur-fade";
import { confirm } from "./Confirm.tsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api.ts";
import { timeAgo } from "../lib/run-state.ts";
import type { SecretSummary } from "../types.ts";

/** Props for the page. */
interface Props {
  openMenu: () => void;
}

const NAME = /^[a-z0-9_]{1,64}$/;

/** The add-or-replace form. With `fixedName` it replaces that secret's value. */
function SecretForm({ fixedName, onSaved, onCancel }: { fixedName?: string; onSaved: (message: string) => void; onCancel?: () => void }) {
  const [name, setName] = useState(fixedName ?? "");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = fixedName ? `replace-${fixedName}` : "new-secret";

  /** Validates locally for a fast message, then saves. */
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!NAME.test(name)) return setError("Use 1 to 64 lowercase letters, digits or underscores, like github_token.");
    if (!value) return setError("Enter the value to store.");
    setBusy(true);
    try {
      await api.putSecret(name, value);
      setValue("");
      if (!fixedName) setName("");
      setError(null);
      onSaved(fixedName ? `Replaced the value of ${name}.` : `Saved ${name}. Use it as {{ secrets.${name} }}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="secret-form" onSubmit={(e) => void save(e)}>
      {!fixedName && (
        <div className="field">
          <label className="field-label" htmlFor={`${id}-name`}>
            Name
          </label>
          <Input id={`${id}-name`} className="input mono" value={name} onChange={(e) => setName(e.target.value)} aria-describedby={`${id}-name-help`} autoComplete="off" spellCheck={false} />
          <p className="field-help" id={`${id}-name-help`}>
            Lowercase letters, digits and underscores, for example <code>github_token</code>.
          </p>
        </div>
      )}
      <div className="field">
        <label className="field-label" htmlFor={`${id}-value`}>
          {fixedName ? `New value for ${fixedName}` : "Value"}
        </label>
        <Input id={`${id}-value`} className="input mono" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" spellCheck={false} />
      </div>
      {error && <p className="field-error">{error}</p>}
      <div className="row">
        <Button variant="default" className="btn btn-primary" type="submit" disabled={busy}>
          {fixedName ? "Replace value" : "Save secret"}
        </Button>
        {onCancel && (
          <Button variant="ghost" className="btn btn-quiet" type="button" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** The page. */
export function SecretsView({ openMenu }: Props) {
  const [items, setItems] = useState<SecretSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<string | null>(null);

  /** Reloads the list of names. */
  const load = useCallback(async () => {
    try {
      setItems(await api.secrets());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Deletes after confirmation; runs that read it will fail validation until it is added back. */
  const remove = async (name: string) => {
    if (!(await confirm(`Delete ${name}? Workflows that read {{ secrets.${name} }} won't run until you add it again.`, "Delete secret"))) return;
    try {
      await api.deleteSecret(name);
      setNote(`Deleted ${name}.`);
      void load();
    } catch (e) {
      setNote((e as Error).message);
    }
  };

  return (
    <section className="approvals-page">
      <header className="topbar">
        <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        <h1 className="page-title">Secrets</h1>
      </header>
      <div className="approvals-body">
        <BlurFade className="page-stack">
        <p className="muted">
          Use a secret in any step as <code>{"{{ secrets.name }}"}</code>. Values stay on this machine and are replaced with <code>[secret:name]</code> in run history.
        </p>
        {note && (
          <p className="note" role="status">
            {note}
          </p>
        )}
        {error ? (
          <div className="empty-state">
            <p className="issue issue-error">Couldn't load secrets: {error}</p>
            <Button variant="outline" className="btn" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : items === null ? (
          <p role="status">Loading secrets…</p>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <h2 className="display-heading">No secrets yet</h2>
            <p>Add one for a token or password a step needs, then read it in a header or body template.</p>
          </div>
        ) : (
          <ul className="secret-list">
            {items.map((s) => (
              <li key={s.name} className="secret-row">
                <div className="secret-row-main">
                  <code className="secret-name">{s.name}</code>
                  <span className="muted secret-time">updated {timeAgo(s.updatedAt)}</span>
                  <div className="row">
                    <Button variant="ghost" className="btn btn-quiet" aria-expanded={replacing === s.name} onClick={() => setReplacing((r) => (r === s.name ? null : s.name))}>
                      Replace
                    </Button>
                    <Button variant="ghost" className="btn btn-quiet danger-text" onClick={() => void remove(s.name)}>
                      Delete
                    </Button>
                  </div>
                </div>
                {replacing === s.name && (
                  <SecretForm
                    fixedName={s.name}
                    onCancel={() => setReplacing(null)}
                    onSaved={(m) => {
                      setReplacing(null);
                      setNote(m);
                      void load();
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        <section className="approval">
          <h2 className="field-label">Add a secret</h2>
          <SecretForm
            onSaved={(m) => {
              setNote(m);
              void load();
            }}
          />
        </section>
        </BlurFade>
      </div>
    </section>
  );
}
