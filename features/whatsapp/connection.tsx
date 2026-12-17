"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/app/components/api";
import { WhatsAppSetupDiagnosticsPanel } from "./setup-diagnostics";
import type { WhatsAppStatus } from "@/lib/whatsapp";
type Signup = {
  state: string;
  appId: string;
  configId: string;
  version: string;
};
type MetaSdk = {
  init(value: object): void;
  login(
    callback: (value: { authResponse?: { code?: string } }) => void,
    options: object,
  ): void;
};
declare global {
  interface Window {
    FB?: MetaSdk;
  }
}
let sdk: Promise<void> | undefined;
async function loadSdk() {
  if (window.FB) return;
  sdk ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      sdk = undefined;
      script.remove();
      reject(new Error("Meta sign-in could not load. Check content blockers."));
    };
    document.head.appendChild(script);
  });
  await sdk;
}
export function WhatsAppConnection({
  status,
  onChange,
}: {
  status: WhatsAppStatus;
  onChange(value: WhatsAppStatus): void;
}) {
  const [signup, setSignup] = useState<Signup>(),
    [pin, setPin] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const cleanupRef = useRef<() => void>(() => {});
  useEffect(() => () => cleanupRef.current(), []);
  async function prepare() {
    setBusy(true);
    setError("");
    try {
      const value = await api<Signup>("/whatsapp/connection/start", "POST");
      await loadSdk();
      window.FB!.init({
        appId: value.appId,
        version: value.version,
        cookie: false,
        xfbml: false,
      });
      setSignup(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sign-in unavailable.");
    } finally {
      setBusy(false);
    }
  }
  function launch() {
    if (!signup || !window.FB || pin.length !== 6) return;
    setBusy(true);
    setError("");
    let code = "",
      wabaId = "",
      phoneNumberId = "",
      submitted = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
    };
    const finish = async () => {
      if (!code || !wabaId || !phoneNumberId || submitted) return;
      submitted = true;
      cleanup();
      try {
        onChange(
          await api<WhatsAppStatus>("/whatsapp/connection/complete", "POST", {
            state: signup.state,
            code,
            wabaId,
            phoneNumberId,
            pin,
          }),
        );
        setPin("");
      } catch (e) {
        setError(
          e instanceof Error
            ? e.message
            : "Connection could not be confirmed. Refresh status before retrying.",
        );
      } finally {
        setBusy(false);
        setSignup(undefined);
      }
    };
    const receive = (event: MessageEvent) => {
      if (
        !["https://www.facebook.com", "https://web.facebook.com"].includes(
          event.origin,
        )
      )
        return;
      let data;
      try {
        data =
          typeof event.data === "string" ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }
      if (data?.type !== "WA_EMBEDDED_SIGNUP") return;
      if (data.event === "FINISH") {
        wabaId = String(data.data?.waba_id ?? "");
        phoneNumberId = String(data.data?.phone_number_id ?? "");
        void finish();
      } else if (
        ["ERROR", "CANCEL", "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING"].includes(
          data.event,
        )
      ) {
        cleanup();
        setBusy(false);
        setSignup(undefined);
        setError(
          data.event === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING"
            ? "App coexistence is not supported by this connection. Keep your existing account intact."
            : "Meta connection was cancelled or could not finish.",
        );
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      setBusy(false);
      setSignup(undefined);
      setError("Meta sign-in timed out. Please try again.");
    }, 600000);
    cleanupRef.current = cleanup;
    window.addEventListener("message", receive);
    window.FB.login(
      (result) => {
        code = result.authResponse?.code ?? "";
        if (!code) {
          cleanup();
          setBusy(false);
          setSignup(undefined);
          setError("Meta sign-in was not authorized.");
        } else void finish();
      },
      {
        config_id: signup.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, sessionInfoVersion: "3" },
      },
    );
  }
  async function disconnect() {
    if (
      !window.confirm(
        "Stop both WhatsApp agents and disconnect this account? History stays in your workspace.",
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      onChange(await api<WhatsAppStatus>("/whatsapp/connection", "DELETE"));
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Disconnect failed. Agents were disabled; retry to remove the Meta subscription.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
    <section className="surface wa-connection">
      <div>
        <span className="wa-pill">
          {status.connected
            ? "Connected"
            : status.needsAttention
              ? "Setup needs attention"
              : "Not connected"}
        </span>
        <h2>{status.displayNumber || "Your number. Your customers."}</h2>
        <p className="muted">
          {status.verifiedName ||
            "Connect one WhatsApp Business number for voice and text. Your credentials stay private to this workspace."}
        </p>
        {status.phoneNumberId && (
          <p className="wa-small">Phone number ID: {status.phoneNumberId}</p>
        )}
      </div>
      <div className="wa-connect-actions">
        {status.connected || status.needsAttention ? (
          <button
            className="quiet"
            disabled={busy}
            onClick={() => void disconnect()}
          >
            Disconnect account
          </button>
        ) : signup ? (
          <>
            <label>
              Six-digit registration PIN
              <input
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={6}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              />
            </label>
            <p className="wa-small">
              Choose and retain this two-step verification PIN for the number.
            </p>
            <button disabled={busy || pin.length !== 6} onClick={launch}>
              {busy ? "Connecting…" : "Continue in Meta"}
            </button>
          </>
        ) : (
          <button
            disabled={!status.platformReady || busy}
            onClick={() => void prepare()}
          >
            {busy ? "Preparing…" : "Connect with Meta"}
          </button>
        )}
        {!status.platformReady && (
          <p className="wa-small">
            Connect is disabled because the running backend reports incomplete Meta configuration. See Setup diagnostics below.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
    <WhatsAppSetupDiagnosticsPanel status={status} onChange={onChange} />
    </>
  );
}
