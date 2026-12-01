/**
 * Files page: the shared library of files workflows read. Upload once, then link a file in any
 * workflow's trigger step. PDF, text and Markdown files show their extracted text for fixing;
 * CSV shows its first rows, JSON its value.
 */
import { BlurFade } from "@/components/ui/blur-fade";
import { confirm } from "./Confirm.tsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api.ts";
import { timeAgo } from "../lib/run-state.ts";
import type { FileDetail, FileSummary, JsonObject } from "../types.ts";

interface Props {
  openMenu: () => void;
}

const NAME = /^[A-Za-z0-9_]{1,64}$/;
const ACCEPT = ".pdf,.txt,.md,.markdown,.csv,.json";
const TYPE_LABEL: Record<FileSummary["type"], string> = { pdf: "PDF", text: "Text", markdown: "Markdown", csv: "CSV", json: "JSON" };

/** A valid library name from a file name: extension dropped, other characters turned into `_`. */
export function nameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return (base || "file").slice(0, 64);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The upload form: pick or drop a file, choose its name. */
function UploadForm({ onDone }: { onDone: (message: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const choose = (f: File | undefined) => {
    if (!f) return;
    setFile(f);
    setName(nameFromFile(f.name));
    setError(null);
  };

  const upload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return setError("Choose a file first.");
    if (!NAME.test(name)) return setError("Use 1 to 64 letters, digits or underscores, like resume.");
    setBusy(true);
    try {
      await api.uploadFile(name, file, false);
      setFile(null);
      setName("");
      if (input.current) input.current.value = "";
      setError(null);
      onDone(`Added ${name}. Link it in a workflow's trigger step, then read it as {{ files.${name}.text }}.`);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? `${err.message}. Use Replace on it instead, or pick another name.` : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="secret-form" onSubmit={(e) => void upload(e)}>
      <label
        className={`file-drop ${over ? "is-over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          choose(e.dataTransfer.files[0]);
        }}
      >
        <input ref={input} className="visually-hidden" type="file" accept={ACCEPT} onChange={(e) => choose(e.target.files?.[0])} />
        <span>{file ? `${file.name} (${formatSize(file.size)})` : "Drop a file here or choose one"}</span>
        <span className="field-help">PDF, text, Markdown, CSV or JSON, up to 10 MB.</span>
      </label>
      <div className="field">
        <label className="field-label" htmlFor="new-file-name">
          Name
        </label>
        <Input id="new-file-name" className="input mono" value={name} onChange={(e) => setName(e.target.value)} aria-describedby="new-file-name-help" autoComplete="off" spellCheck={false} />
        <p className="field-help" id="new-file-name-help">
          Steps read it as <code>{`{{ files.${name || "name"}.text }}`}</code>.
        </p>
      </div>
      {error && <p className="field-error">{error}</p>}
      <Button variant="default" className="btn btn-primary" type="submit" disabled={busy || !file}>
        {busy ? "Reading the file…" : "Add file"}
      </Button>
    </form>
  );
}

/** What is inside one file: editable text, a table, or formatted JSON. */
function FileBody({ name, onSaved }: { name: string; onSaved: (message: string) => void }) {
  const [detail, setDetail] = useState<FileDetail | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .file(name)
      .then((d) => {
        if (!live) return;
        setDetail(d);
        setText(d.text);
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [name]);

  if (error) return <p className="issue issue-error">{error}</p>;
  if (!detail) return <p role="status">Loading…</p>;

  if (detail.type === "csv") {
    const rows = Array.isArray(detail.preview) ? (detail.preview as JsonObject[]) : [];
    const cols = rows.length ? Object.keys(rows[0]!) : [];
    return rows.length ? (
      <div className="file-table-wrap">
        <Table className="report-table">
          <caption className="field-help">First {rows.length} rows. Steps read all of them as {`{{ files.${name}.data }}`}.</caption>
          <TableHeader>
            <TableRow>{cols.map((c) => <TableHead key={c} scope="col">{c}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => (
              <TableRow key={i}>{cols.map((c) => <TableCell key={c}>{String(r[c] ?? "")}</TableCell>)}</TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    ) : (
      <p className="muted">This CSV has a header row and no data rows.</p>
    );
  }
  if (detail.type === "json") return <pre className="file-json">{JSON.stringify(detail.preview, null, 2)}</pre>;

  const save = async () => {
    setBusy(true);
    try {
      const meta = await api.saveFileText(name, text);
      setDetail({ ...detail, ...meta, text });
      onSaved(`Saved the text of ${name}. Runs from now on read this version.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <label className="field-label" htmlFor={`text-${name}`}>
        Text that steps read
      </label>
      <p className="field-help" id={`text-${name}-help`}>
        {detail.type === "pdf" ? "Pulled out of the PDF. Fix anything the reader got wrong; the PDF itself is not changed." : "Edit it here or replace the file."}
      </p>
      <Textarea id={`text-${name}`} className="input mono file-text" rows={14} value={text} onChange={(e) => setText(e.target.value)} aria-describedby={`text-${name}-help`} spellCheck={false} />
      <div className="row">
        <Button variant="default" className="btn btn-primary" onClick={() => void save()} disabled={busy || text === detail.text}>
          Save text
        </Button>
        {text !== detail.text && (
          <Button variant="ghost" className="btn btn-quiet" onClick={() => setText(detail.text)}>
            Undo changes
          </Button>
        )}
      </div>
    </div>
  );
}

/** One library row with its actions. */
function FileRow({ f, onChanged }: { f: FileSummary; onChanged: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(f.name);
  const [error, setError] = useState<string | null>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const users = f.usedBy.map((u) => u.name).join(", ");

  const replace = async (file: File | undefined) => {
    if (!file) return;
    if (f.edited && !(await confirm("Replacing this file discards your edits to its text.", "Replace file"))) return;
    try {
      await api.uploadFile(f.name, file, true);
      setError(null);
      onChanged(`Replaced ${f.name}. Workflows that use it read the new version on their next run.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (replaceInput.current) replaceInput.current.value = "";
    }
  };

  const rename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!NAME.test(newName)) return setError("Use 1 to 64 letters, digits or underscores.");
    try {
      await api.renameFile(f.name, newName);
      setRenaming(false);
      onChanged(`Renamed ${f.name} to ${newName}. Templates that spell the old name are flagged on their board.`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async () => {
    if (!(await confirm(f.usedBy.length ? `Used by ${users}. Delete anyway?` : `Delete ${f.name}?`, "Delete file"))) return;
    try {
      await api.deleteFile(f.name);
      onChanged(`Deleted ${f.name}.`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <li className="secret-row">
      <div className="secret-row-main">
        <code className="secret-name">{f.name}</code>
        <span className="muted secret-time">
          {TYPE_LABEL[f.type]}, {formatSize(f.size)}, updated {timeAgo(f.updatedAt)}
          {f.edited ? ", text edited" : ""}
        </span>
        <div className="row">
          <Button variant="ghost" className="btn btn-quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "Close" : "Open"}
          </Button>
          <Button variant="ghost" onClick={() => replaceInput.current?.click()}>
            Replace
          </Button>
          <input ref={replaceInput} className="visually-hidden" type="file" accept={ACCEPT} onChange={(e) => void replace(e.target.files?.[0])} />
          <Button variant="ghost" className="btn btn-quiet" aria-expanded={renaming} onClick={() => setRenaming((r) => !r)}>
            Rename
          </Button>
          <Button asChild variant="ghost"><a href={api.fileDownloadUrl(f.name)} download={f.originalName}>
            Download
          </a></Button>
          <Button variant="ghost" className="btn btn-quiet danger-text" onClick={() => void remove()}>
            Delete
          </Button>
        </div>
      </div>
      <p className="field-help">{f.usedBy.length ? `Used by ${users}.` : "Not used by any workflow yet."}</p>
      {renaming && (
        <form className="row" onSubmit={(e) => void rename(e)}>
          <label className="visually-hidden" htmlFor={`rename-${f.name}`}>
            New name for {f.name}
          </label>
          <Input id={`rename-${f.name}`} className="input mono input-narrow" value={newName} onChange={(e) => setNewName(e.target.value)} spellCheck={false} />
          <Button variant="default" className="btn btn-primary" type="submit">
            Rename
          </Button>
        </form>
      )}
      {error && <p className="field-error">{error}</p>}
      {open && <FileBody name={f.name} onSaved={onChanged} />}
    </li>
  );
}

export function FilesView({ openMenu }: Props) {
  const [items, setItems] = useState<FileSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.files());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const changed = (message: string) => {
    setNote(message);
    void load();
  };

  return (
    <section className="approvals-page">
      <header className="topbar">
        <Button variant="ghost" className="btn btn-quiet menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        <h1 className="page-title">Files</h1>
      </header>
      <div className="approvals-body">
        <BlurFade className="page-stack">
        <p className="muted">
          Add a resume, notes or a spreadsheet once and use it from any workflow. Link a file in a workflow's trigger step, then read it as <code>{"{{ files.name.text }}"}</code> or with a Read file step. Files stay on this machine.
        </p>
        {note && (
          <p className="note" role="status">
            {note}
          </p>
        )}
        {error ? (
          <div className="empty-state">
            <p className="issue issue-error">Couldn't load files: {error}</p>
            <Button variant="outline" className="btn" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : items === null ? (
          <p role="status">Loading files…</p>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <h2 className="display-heading">No files yet</h2>
            <p>Add your resume as a PDF to score job postings against it, or a CSV of companies to check.</p>
          </div>
        ) : (
          <ul className="secret-list">
            {items.map((f) => (
              <FileRow key={`${f.name}-${f.version}`} f={f} onChanged={changed} />
            ))}
          </ul>
        )}
        <section className="approval">
          <h2 className="field-label">Add a file</h2>
          <UploadForm onDone={changed} />
        </section>
        </BlurFade>
      </div>
    </section>
  );
}
