/**
 * Settings: where AI steps run. Local Ollama by default, or a hosted service with your own API key.
 * The key is sent to this machine's server once and never comes back to the page.
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { BlurFade } from "@/components/ui/blur-fade";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { api } from "../api.ts";
import { AlertsCard } from "./AlertsCard.tsx";
import type { AiSettings, AiTestResult, Health } from "../types.ts";

const PRESETS = [
  { id: "openrouter", name: "OpenRouter", url: "https://openrouter.ai/api/v1", keys: "https://openrouter.ai/keys", note: "Many models behind one key, some free." },
  { id: "groq", name: "Groq", url: "https://api.groq.com/openai/v1", keys: "https://console.groq.com/keys", note: "Fast hosted open models." },
  { id: "gemini", name: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai", keys: "https://aistudio.google.com/apikey", note: "Gemini models with a Google AI Studio key." },
  { id: "openai", name: "OpenAI", url: "https://api.openai.com/v1", keys: "https://platform.openai.com/api-keys", note: "OpenAI models. Paid." },
  { id: "custom", name: "Other server", url: "", keys: "", note: "Any OpenAI-compatible address, including one on this machine." },
];

interface Props {
  openMenu: () => void;
  health: Health | null;
  /** Re-reads health after the provider changes. */
  onChanged: () => void;
}

export function SettingsView({ openMenu, health, onChanged }: Props) {
  const [saved, setSaved] = useState<AiSettings | null>(null);
  const [preset, setPreset] = useState("openrouter");
  const [baseUrl, setBaseUrl] = useState(PRESETS[0]!.url);
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [slots, setSlots] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<"load" | "save" | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  /** Fills the form from what the server holds. */
  const show = useCallback((s: AiSettings) => {
    setSaved(s);
    setApiKey("");
    if (s.source !== "saved") return;
    setBaseUrl(s.baseUrl);
    setModel(s.model);
    setSlots(String(s.slots ?? ""));
    setPreset(PRESETS.find((p) => p.url === s.baseUrl)?.id ?? "custom");
  }, []);

  useEffect(() => {
    api.aiSettings().then(show, (e: Error) => setResult({ ok: false, text: e.message }));
  }, [show]);

  const choose = (id: string) => {
    setPreset(id);
    setBaseUrl(PRESETS.find((p) => p.id === id)!.url);
    setModel("");
    setModels([]);
    setSlots("");
    setResult(null);
  };

  const form = () => ({ baseUrl, apiKey, model, slots });

  /** Without a model: lists them. With one: also sends it a one-word message. */
  const test = async () => {
    setBusy("load");
    setResult(null);
    try {
      const r: AiTestResult = await api.testAi(form());
      if (!r.ok) return setResult({ ok: false, text: r.error ?? "The test failed." });
      setModels(r.models);
      setResult({ ok: true, text: r.chatted ? `${model} answered. Press Save to use it.` : `Found ${r.models.length} models. Choose one, then test it.` });
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("save");
    try {
      show(await api.saveAi(form()));
      setResult({ ok: true, text: "Saved. AI steps now use this service." });
      onChanged();
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const forget = async () => {
    try {
      show(await api.clearAi());
      setModel("");
      setResult({ ok: true, text: "Key removed. Back to the server's default." });
      onChanged();
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message });
    }
  };

  const current = PRESETS.find((p) => p.id === preset)!;

  return (
    <section className="approvals-page">
      <header className="topbar">
        <Button variant="ghost" className="menu-btn" onClick={openMenu} aria-label="Open workflow list">
          Workflows
        </Button>
        <h1 className="page-title">Settings</h1>
      </header>
      <div className="approvals-body">
        <BlurFade className="grid w-full max-w-xl gap-4">
          <p className="muted" role="status">
            {health === null ? "Checking the model…" : health.ai.reachable ? `AI steps are using ${health.ai.defaultModel} (${health.ai.provider}).` : "AI steps have no model to use yet. Add a key below, or start Ollama on this machine."}
          </p>
          <Card>
            <CardHeader>
              <CardTitle>
                <h2>AI service</h2>
              </CardTitle>
              <CardDescription>Use your own API key when you don't run Ollama. The service bills you for what your workflows send it. Each run report shows the tokens used; drafting workflows or fields, testing a model and asking why a step failed use some too, which no run shows.</CardDescription>
            </CardHeader>
            <form onSubmit={(e) => void save(e)}>
              <CardContent className="grid gap-5">
                <RadioGroup value={preset} onValueChange={choose} aria-label="Service" className="gap-0 divide-y rounded-md border">
                  {PRESETS.map((p) => (
                    <Label key={p.id} htmlFor={`ai-${p.id}`} className="min-h-12 cursor-pointer items-start gap-3 px-3 py-2.5 first:rounded-t-md last:rounded-b-md has-[[data-state=checked]]:bg-accent [@media(hover:hover)]:hover:bg-accent">
                      <RadioGroupItem id={`ai-${p.id}`} value={p.id} className="mt-0.5" />
                      <span className="grid gap-0.5">
                        <span>{p.name}</span>
                        <span className="text-xs font-normal text-muted-foreground">{p.note}</span>
                      </span>
                    </Label>
                  ))}
                </RadioGroup>
                {preset === "custom" && (
                  <div className="grid gap-2">
                    <Label htmlFor="ai-url">Server address</Label>
                    <Input id="ai-url" className="font-mono" inputMode="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://example.com/v1" spellCheck={false} />
                  </div>
                )}
                <div className="grid gap-2">
                  <Label htmlFor="ai-key">API key</Label>
                  <Input id="ai-key" className="font-mono" type="password" autoComplete="new-password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} spellCheck={false} placeholder={saved?.source === "saved" && saved.keyTail ? `Saved, ends in ${saved.keyTail}` : ""} />
                  <p className="text-xs text-muted-foreground">
                    Stored encrypted in StepBoard's database on this machine, and never shown again.
                    {current.keys && (
                      <>
                        {" "}
                        <a href={current.keys} target="_blank" rel="noreferrer">
                          {current.name} key page
                        </a>
                      </>
                    )}
                  </p>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="ai-model">Model</Label>
                  {models.length ? (
                    <NativeSelect id="ai-model" value={model} onChange={(e) => setModel(e.target.value)}>
                      <option value="">Choose a model</option>
                      {models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </NativeSelect>
                  ) : (
                    <Input id="ai-model" className="font-mono" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model id" spellCheck={false} />
                  )}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="ai-slots">Requests at once</Label>
                  <Input id="ai-slots" type="number" min={1} max={16} inputMode="numeric" value={slots} onChange={(e) => setSlots(e.target.value)} placeholder="Auto" aria-describedby="ai-slots-help" />
                  <p id="ai-slots-help" className="text-xs text-muted-foreground">
                    Auto is 4 for a hosted service and 1 for this machine. If the service says it is busy, StepBoard sends fewer for a while.
                  </p>
                </div>
                {result && (
                  <Alert variant={result.ok ? "default" : "destructive"} role={result.ok ? "status" : "alert"}>
                    <AlertTitle>{result.ok ? "Done" : "That didn't work"}</AlertTitle>
                    <AlertDescription className="break-words">{result.text}</AlertDescription>
                  </Alert>
                )}
              </CardContent>
              <CardFooter className="mt-6 flex-wrap gap-2">
                <Button type="submit" disabled={busy !== null || !model || !baseUrl}>
                  {busy === "save" ? "Saving…" : "Save"}
                </Button>
                <Button type="button" variant="outline" disabled={busy !== null || !baseUrl} onClick={() => void test()}>
                  {busy === "load" ? "Testing…" : model ? "Test this model" : "Load models"}
                </Button>
                {saved?.source === "saved" && (
                  <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => void forget()}>
                    Remove key
                  </Button>
                )}
              </CardFooter>
            </form>
          </Card>
          <AlertsCard />
        </BlurFade>
      </div>
    </section>
  );
}
