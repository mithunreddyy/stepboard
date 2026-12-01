/** Handing the browser a file to save, and asking for one to read. */

export function saveFile(name: string, text: string, type = "application/json"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** The chosen file's text; resolves null if the picker is closed. */
export function pickFile(accept: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => void input.files?.[0]?.text().then(resolve, reject);
    input.oncancel = () => resolve(null);
    input.click();
  });
}
