"use client";
import { can } from "@/lib/organizations";
import { TeamPanel } from "@/features/organizations/team";
import { ActivityPanel } from "@/features/organizations/activity";
import dynamic from "next/dynamic";
import { LoadingBlock } from "@/components/ui/page-layout";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ToolConfig, type ToolInput } from "@/lib/config";
import type { AgentConfig, PhoneNumberView } from "@/lib/types";
import { api, apiList } from "@/app/components/api";
import { Button } from "@/components/ui/button";
import type {
  TwilioConnectionResult,
  TwilioConnectionStatus,
} from "@/lib/twilio";
import { useDashboardShell } from "@/features/dashboard/shell";
import { Overview } from "@/features/dashboard/overview";

function PanelLoading() { return <LoadingBlock label="Loading workspace panel…" />; }
const AssistantsWorkspace = dynamic(() => import("@/app/components/assistants/workspace").then((module) => module.AssistantsWorkspace), { loading: PanelLoading });
const ToolEditor = dynamic(() => import("@/app/components/tool-editor").then((module) => module.ToolEditor), { loading: PanelLoading });
const ApiKeysPanel = dynamic(() => import("@/app/components/api-keys-panel").then((module) => module.ApiKeysPanel), { loading: PanelLoading });
const BillingPanel = dynamic(() => import("@/app/components/billing-panel").then((module) => module.BillingPanel), { loading: PanelLoading });
const CallsPanel = dynamic(() => import("@/app/components/calls-panel").then((module) => module.CallsPanel), { loading: PanelLoading });
const MeetingsPanel = dynamic(() => import("@/app/components/meetings-panel").then((module) => module.MeetingsPanel), { loading: PanelLoading });
const DiagnosticsPanel = dynamic(() => import("@/app/components/diagnostics-panel").then((module) => module.DiagnosticsPanel), { loading: PanelLoading });
const PhoneNumbersPanel = dynamic(() => import("@/app/components/phone-numbers/panel").then((module) => module.PhoneNumbersPanel), { loading: PanelLoading });
const WhatsAppPanel = dynamic(() => import("@/features/whatsapp/panel").then(m => m.WhatsAppPanel), { loading: PanelLoading });
const Settings = dynamic(() => import("@/features/dashboard/settings").then((module) => module.Settings), { loading: PanelLoading });

export default function Dashboard({ user }: { user: { id: string } }) {
  const { user: account, section, navigate, guard: leaveGuard, updateAccount } = useDashboardShell();
  const [loadVersion, setLoadVersion] = useState(0);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [tools, setTools] = useState<ToolConfig[]>([]);
  const [numbers, setNumbers] = useState<PhoneNumberView[]>([]);
  const [toolEdit, setToolEdit] = useState<ToolConfig | "new" | null>(null);
  const [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    [missing, setMissing] = useState<string[]>([]),
    [loaded, setLoaded] = useState(false);
  const [twilio, setTwilio] = useState<TwilioConnectionStatus | null>(null);
  const [loadingNumbers, setLoadingNumbers] = useState(false);
  const [preferredFrom, setPreferredFrom] = useState("");
  const numbersRequest = useRef(0);
  const needsWorkspace = !["Team", "Activity", "Help"].includes(section) && section !== "Overview" && section !== "Account settings" && section !== "WhatsApp Agent";
  useEffect(() => {
    setError("");
    setNotice("");
  }, [section]);
  const onError = useCallback((s: string) => setError(s), []);
  const loadNumbers = useCallback(async () => {
    const request = ++numbersRequest.current;
    setLoadingNumbers(true);
    setError("");
    try {
      const numbers = await api<PhoneNumberView[]>("/numbers");
      if (request === numbersRequest.current) setNumbers(numbers);
    } catch (e) {
      if (request === numbersRequest.current)
        setError(e instanceof Error ? e.message : "Cannot load numbers.");
    } finally {
      if (request === numbersRequest.current) setLoadingNumbers(false);
    }
  }, []);
  const connected = (result: TwilioConnectionResult) => {
    numbersRequest.current++;
    setLoadingNumbers(false);
    setNumbers(result.numbers);
    setTwilio(result.connection);
    setMissing(result.missing);
    setPreferredFrom("");
    setError("");
    setNotice(
      `Twilio connected. ${result.numbers.length} phone ${result.numbers.length === 1 ? "number" : "numbers"} loaded.`,
    );
  };
  useEffect(() => {
    if (!needsWorkspace || loaded) return;
    let cancelled = false;
    void Promise.all([
      apiList<AgentConfig>("/agents"),
      apiList<ToolConfig>("/tools"),
      api<{ missing: string[]; twilio: TwilioConnectionStatus }>("/health"),
    ])
      .then(([a, t, h]) => {
        if (cancelled) return;
        setAgents(a);
        setTools(t);
        setMissing(h.missing);
        setTwilio(h.twilio);
        setLoaded(true);
        if (h.twilio.configured) void loadNumbers();
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [loadNumbers, loadVersion, needsWorkspace, loaded]);
  const saveTool = async (value: ToolInput) => {
    const id = toolEdit && toolEdit !== "new" ? toolEdit.id : undefined;
    const saved = await api<ToolConfig>(
      id ? `/tools/${id}` : "/tools",
      id ? "PUT" : "POST",
      value,
    );
    setTools((t) =>
      id ? t.map((v) => (v.id === id ? saved : v)) : [...t, saved],
    );
    setToolEdit(null);
    setNotice("Tool saved. Attach it to an assistant to use it on calls.");
  };
  if (section === "Team") return <TeamPanel />;
  if (section === "Activity") return <ActivityPanel />;
  if (section === "Help") return <section className="workspace-main organization-panel"><h1>Workspace help</h1><p>Use the email menu in the sidebar to create or switch organizations. Every organization has separate assistants, tools, numbers, and API keys.</p><p>Administrators manage members in Team and review changes in Activity. Ask an organization administrator if a control is unavailable.</p><p>Manage your password, email, authenticator, and sessions in Account settings. Invitation links require signing in with the invited email.</p></section>;
  if (section === "WhatsApp Agent") return <WhatsAppPanel />;
  if (section === "Overview") return <Overview navigate={navigate} />;
  if (section === "Account settings") return <Settings onUser={updateAccount} />;
  return (
    <div className={section === "Assistants" ? "workspace-main" : "workspace-main legacy-content"}>
        {section === "Assistants" ? (
          <AssistantsWorkspace
            access={account.organization}
            agents={agents}
            tools={tools}
            loaded={loaded}
            error={error}
            missing={missing}
            leaveGuard={leaveGuard}
            onRetry={() => {
              setError("");
              setLoadVersion((v) => v + 1);
            }}
            onSaved={(saved) =>
              setAgents((current) =>
                current.some((a) => a.id === saved.id)
                  ? current.map((a) => (a.id === saved.id ? saved : a))
                  : [...current, saved],
              )
            }
          />
        ) : (
          <>
            <div className="section-head">
              <h2>{section}</h2>
              {section === "Tools" && loaded && (
                <Button disabled={!can(account.organization, "tools")} title="Requires tool editing permission" onClick={() => setToolEdit("new")}>
                  + Create tool
                </Button>
              )}
            </div>
            {error && (
              <div role="alert" className="notice error">
                {error}
              </div>
            )}
            {notice && (
              <div role="status" className="notice success">
                {notice}
              </div>
            )}
            {section !== "Meetings" &&
              section !== "Diagnostics" &&
              missing.length > 0 && (
                <details className="setup">
                  <summary>
                    Configure provider credentials to enable live calling
                  </summary>
                  <p>
                    You can create assistants and tools now. Missing
                    configuration:
                  </p>
                  <ul>
                    {missing.map((n) => (
                      <li key={n}>
                        <code>{n}</code>
                      </li>
                    ))}
                  </ul>
                  <p>
                    Connect Twilio in Phone numbers. Set the remaining provider
                    credentials and public callback URL on the server, then
                    restart it. Each assistant also needs an ElevenLabs voice
                    ID.
                  </p>
                </details>
              )}
            {!loaded && !error && <LoadingBlock label="Loading your workspace…" />}
            {!loaded && error && <button className="quiet" onClick={() => { setError(""); setLoadVersion((version) => version + 1); }}>Retry</button>}
            {section === "Meetings" && loaded && (
              <MeetingsPanel agents={agents} />
            )}
            {section === "Diagnostics" && <DiagnosticsPanel />}
            {section === "Tools" && loaded &&
              (toolEdit ? (
                <section className="editor">
                  <ToolEditor
                    key={toolEdit === "new" ? "new" : toolEdit.id}
                    existing={toolEdit === "new" ? undefined : toolEdit}
                    onSave={saveTool}
                    onCancel={() => setToolEdit(null)}
                  />
                </section>
              ) : (
                <div className="tool-grid">
                  {tools.length ? (
                    tools.map((t) => (
                      <section className="tool-card" key={t.id}>
                        <span className="badge">
                          {t.type === "transferCall"
                            ? t.transferMode === "warm"
                              ? "Warm transfer"
                              : "Blind transfer"
                            : t.type === "dtmf"
                              ? "DTMF / IVR"
                              : "Custom function"}
                        </span>
                        <h2>{t.name}</h2>
                        <p>{t.description}</p>
                        <div className="row">
                          <button
                            className="ghost"
                            disabled={!can(account.organization, "tools")} title="Requires tool editing permission"
                            onClick={() => setToolEdit(t)}
                          >
                            Edit tool
                          </button>
                          <button
                            className="text-button"
                            disabled={!can(account.organization, "tools")} title="Requires tool editing permission"
                            onClick={() =>
                              void api(`/tools/${t.id}`, "DELETE")
                                .then(() =>
                                  setTools((ts) =>
                                    ts.filter((v) => v.id !== t.id),
                                  ),
                                )
                                .catch((e) => setError(e.message))
                            }
                          >
                            Delete
                          </button>
                        </div>
                      </section>
                    ))
                  ) : (
                    <section className="empty">
                      <h2>Give your assistants the tools to act.</h2>
                      <p>
                        Create transfers, navigate IVRs, or connect your own
                        functions.
                      </p>
                      <button disabled={!can(account.organization, "tools")} onClick={() => setToolEdit("new")}>
                        Create your first tool
                      </button>
                    </section>
                  )}
                </div>
              ))}
            {section === "Phone numbers" && loaded && (
              <PhoneNumbersPanel
                key={twilio?.accountSid ?? "new"}
                connection={twilio}
                numbers={numbers}
                agents={agents}
                loading={loadingNumbers}
                onConnected={connected}
                onRefresh={loadNumbers}
                onNumbers={setNumbers}
                onCall={(number) => {
                  setPreferredFrom(number);
                  navigate("Calls");
                  setError("");
                  setNotice("");
                }}
              />
            )}
            {section === "API keys" && <ApiKeysPanel readOnly={!can(account.organization, "apiKeys")} userId={account.organization?.id || user.id} agents={agents} numbers={numbers} />}
            {section === "Usage & costs" && <BillingPanel />}
            {section === "Calls" && (
              <CallsPanel
                agents={agents}
                numbers={numbers}
                onError={onError}
                initialFrom={preferredFrom}
              />
            )}
          </>
        )}
    </div>
  );
}
