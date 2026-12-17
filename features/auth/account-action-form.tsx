"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useForm, useWatch } from "react-hook-form";
import { actionTokenSchema, emailSchema, passwordSchema } from "@/lib/auth";
import { PasswordField } from "./password-field";
import { VerificationInbox } from "./verification-inbox";

type Action = "forgot-password" | "reset-password" | "verify-email" | "resend-verification" | "confirm-email";
const titles: Record<Action, string> = { "forgot-password": "Forgot password", "reset-password": "Reset your password", "verify-email": "Verify your email", "resend-verification": "Verify your email", "confirm-email": "Confirm your new email" };
type Fields = { email: string; password: string; confirmPassword: string };

export function AccountActionForm({ action }: { action: Action }) {
  const [token, setToken] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [inbox, setInbox] = useState("");
  const [checking, setChecking] = useState(true);
  const locked = useRef(false);
  const readLink = useRef(false);
  const { register, control, handleSubmit, getValues, formState: { errors, isSubmitting } } = useForm<Fields>({ mode: "onTouched", defaultValues: { email: "", password: "", confirmPassword: "" } });
  const password = useWatch({ control, name: "password" });
  const reset = action === "reset-password";
  const verify = action === "verify-email" || action === "resend-verification";
  const requestLink = action === "forgot-password" || action === "resend-verification" || (action === "verify-email" && !token && !invalid);
  const recovery = reset ? "/forgot-password" : verify ? "/resend-verification" : "/dashboard";
  useEffect(() => {
    if (readLink.current) return;
    readLink.current = true;
    const url = new URL(window.location.href);
    const supplied = new URLSearchParams(url.hash.slice(1)).get("token") ?? url.searchParams.get("token");
    if (supplied !== null) {
      const parsed = actionTokenSchema.safeParse({ token: supplied });
      if (parsed.success) setToken(parsed.data.token);
      else setInvalid(true);
      url.searchParams.delete("token");
      url.hash = "";
      window.history.replaceState(window.history.state, "", url.pathname + url.search);
    }
    setChecking(false);
  }, []);

  async function submit(fields: Fields) {
    if (locked.current) return;
    locked.current = true;
    setError("");
    try {
      const endpoint = requestLink && verify ? "resend-verification" : action;
      const email = fields.email.trim().toLowerCase();
      const response = await fetch(`/api/account-auth/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestLink ? { email } : { token, ...(reset ? { password: fields.password } : {}) }),
      });
      if (response.status === 429) setError("Too many requests. Wait a few minutes and try again.");
      else if (!response.ok) {
        if (!requestLink && [400, 404, 410].includes(response.status)) {
          setInvalid(true);
          setToken(null);
        } else setError("We couldn’t complete your request. Try again shortly.");
      } else if (requestLink && verify) { const body = await response.json(); setChallengeId(body.challengeId); setInbox(email); }
      else {
        setNotice(requestLink ? "If an account can receive a reset link, we’ll send it to that address." : reset ? "Password updated. Sign in with your new password." : "Email confirmed. You can sign in now.");
        setToken(null);
      }
    } catch {
      setError("We couldn’t connect. Check your connection and try again.");
    } finally {
      locked.current = false;
    }
  }

  if (inbox) return <VerificationInbox challengeId={challengeId} email={inbox} changeEmail={() => setInbox("")} />;
  const validate = (schema: typeof emailSchema | typeof passwordSchema) => (value: string) => {
    const parsed = schema.safeParse(value);
    return parsed.success || parsed.error.issues[0].message;
  };
  return <>
    <h1>{titles[action]}</h1>
    {checking ? <p role="status">Checking your link…</p> : notice ? <p role="status" className="notice">{notice}</p> : invalid || (!requestLink && !token) ? <div><p role="alert" className="field-error">This link is missing, invalid, or expired.</p><Link href={recovery}>{action === "confirm-email" ? "Open account settings from the dashboard" : "Request a new link"}</Link></div> :
      <form className="auth-form" noValidate onSubmit={handleSubmit(submit)} aria-busy={isSubmitting}>
        <fieldset className="form-fields" disabled={isSubmitting}>
          {requestLink && <label className="form-field">Email address<input autoFocus type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} maxLength={254} aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? "request-email-error" : undefined} {...register("email", { validate: validate(emailSchema) })} />{errors.email && <span id="request-email-error" className="field-error" role="alert">{errors.email.message}</span>}</label>}
          {reset && <><PasswordField field={register("password", { validate: validate(passwordSchema) })} fresh autoFocus label="New password" password={password} error={errors.password?.message} />
            <label className="form-field">Confirm new password<input type="password" autoComplete="new-password" maxLength={128} aria-invalid={Boolean(errors.confirmPassword)} aria-describedby={errors.confirmPassword ? "confirm-password-error" : undefined} {...register("confirmPassword", { validate: (value) => value === getValues("password") || "Enter the same password again." })} />{errors.confirmPassword && <span id="confirm-password-error" className="field-error" role="alert">{errors.confirmPassword.message}</span>}</label></>}
          {error && <p role="alert" className="field-error">{error}</p>}
          <button type="submit" className="primary" disabled={isSubmitting}>{isSubmitting ? "Please wait…" : requestLink ? "Send email" : reset ? "Reset password" : "Confirm email"}</button>
        </fieldset>
      </form>}
    <div className="auth-links"><Link href="/login">{notice && !requestLink ? "Sign in" : "Back to sign in"}</Link></div>
  </>;
}
