"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { useForm, useWatch } from "react-hook-form";
import { loginSchema, signupSchema } from "@/lib/auth";
import { safeNext } from "@/lib/navigation";
import { PasswordField } from "./password-field";
import { VerificationInbox } from "./verification-inbox";
import { GoogleButton } from "./google-button";
import { CodeEntry } from "./code-entry";

type Fields = { name: string; email: string; password: string; confirmPassword: string; terms: boolean; remember: boolean };
const rateLimited = "Too many attempts. Wait a few minutes and try again.";

export function AuthForm({ mode, registered, expired, next, googleEnabled, oauthError }: { googleEnabled?: boolean; oauthError?: string; mode: "login" | "signup"; registered?: boolean; expired?: boolean; next?: string }) {
  const signup = mode === "signup";
  const { register, handleSubmit, setError, getValues, control, formState: { errors, isSubmitting } } = useForm<Fields>({
    mode: "onTouched",
    defaultValues: { name: "", email: "", password: "", confirmPassword: "", terms: false, remember: true },
  });
  const password = useWatch({ control, name: "password" });
  const locked = useRef(false);
  const [message, setMessage] = useState(oauthError ? "Google sign-in could not be completed. Try again or use your password." : "");
  const [challengeId, setChallengeId] = useState("");
  const [code, setCode] = useState("");
  const [mfa, setMfa] = useState(false);
  const [registeredEmail, setRegisteredEmail] = useState("");
  if (registeredEmail) return <VerificationInbox challengeId={challengeId} email={registeredEmail} changeEmail={() => setRegisteredEmail("")} />;

  const schema = signup ? signupSchema : loginSchema;
  async function submit(fields: Fields) {
    if (locked.current) return;
    setMessage("");
    const input = schema.safeParse(fields);
    if (!input.success) {
      for (const issue of input.error.issues) setError(issue.path[0] as keyof Fields, { message: issue.message });
      return;
    }
    locked.current = true;
    try {
      if (signup) {
        const response = await fetch("/api/signup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input.data),
        });
        if (response.ok) { const result = await response.json(); setChallengeId(result.challengeId); setRegisteredEmail(input.data.email); }
        else setMessage(response.status === 429 ? rateLimited : "We couldn’t create your account. Check your details and try again.");
        return;
      }
      const result = await signIn("credentials", { ...input.data, code, redirect: false, callbackUrl: "/dashboard" });
      if (result?.ok && !result.error) {
        const user = await fetch("/api/account").then(r => r.json());
        window.location.replace(sessionStorage.getItem("organization-invitation") ? "/invite" : next && next !== "/dashboard" ? safeNext(next) : user.user?.organization?.role === "admin" ? "/admin" : "/dashboard");
        return;
      }
      if (result?.error === "MfaRequired" || result?.error === "MfaInvalid") {
        setMfa(true);
        setMessage(result.error === "MfaInvalid" ? "That code didn’t work. Try a fresh code." : "");
      } else if (result?.error === "EmailNotVerified") { setRegisteredEmail(input.data.email); setChallengeId("");
      } else {
        setMessage(result?.error === "RateLimited" || result?.status === 429 ? rateLimited : "We couldn’t sign you in. Check your details or use the account recovery links below.");
      }
    } catch {
      setMessage("We couldn’t connect. Check your connection and try again.");
    } finally {
      locked.current = false;
    }
  }

  function field(name: "name" | "email") {
    const label = name === "email" ? "Email address" : "Full name";
    return <label htmlFor={name} className="form-field">{label}
      <input id={name} autoFocus={name === (signup ? "name" : "email")} type={name === "email" ? "email" : "text"} autoComplete={name} spellCheck={name === "name"} autoCapitalize={name === "email" ? "none" : "words"} maxLength={name === "email" ? 254 : 80}
        aria-invalid={Boolean(errors[name])} aria-describedby={errors[name] ? `${name}-error` : undefined}
        {...register(name, { validate: (value) => { const parsed = signupSchema.shape[name].safeParse(value); return parsed.success || parsed.error.issues[0].message; } })} />
      {errors[name] && <span role="alert" className="field-error" id={`${name}-error`}>{errors[name].message}</span>}
    </label>;
  }

  return <>
    <h1>{mfa ? "Confirm it’s you" : signup ? "Create your account" : "Welcome back"}</h1>
    <p className="muted">{mfa ? "Enter a code from your authenticator app." : signup ? "Set up your Zynapt AI workspace." : "Sign in to your Zynapt AI workspace."}</p>
    {expired && <p className="notice" role="status">Your session expired. Sign in to continue.</p>}
    {registered && <p className="notice" role="status">Check your inbox for a verification code.</p>}
    {!mfa && <GoogleButton enabled={!!googleEnabled} />}
    <form className="auth-form" noValidate onSubmit={handleSubmit(submit)} aria-busy={isSubmitting}>
      <fieldset disabled={isSubmitting} className="form-fields">
        <div hidden={mfa}>
          {signup && field("name")}
          {field("email")}
          <PasswordField field={register("password", { validate: (value) => { const parsed = schema.shape.password.safeParse(value); return parsed.success || parsed.error.issues[0].message; } })} fresh={signup} password={password} error={errors.password?.message} />
          {!signup && <label className="checkbox"><input type="checkbox" {...register("remember")} />Keep me signed in</label>}
          {signup && <>
            <label className="form-field">Confirm password<input type="password" autoComplete="new-password" maxLength={128} aria-invalid={Boolean(errors.confirmPassword)} aria-describedby={errors.confirmPassword ? "signup-confirm-error" : undefined} {...register("confirmPassword", { validate: (value) => value === getValues("password") || "Your passwords do not match." })} />
            {errors.confirmPassword && <span role="alert" className="field-error" id="signup-confirm-error">{errors.confirmPassword.message}</span>}</label>
            <label className="checkbox"><input type="checkbox" {...register("terms", { required: "Confirm your agreement to continue." })} /> I agree to the terms of service.</label>{errors.terms && <p className="field-error" role="alert">{errors.terms.message}</p>}</>}
        </div>
        {mfa && <><CodeEntry code={code} setCode={setCode} /><button type="button" className="quiet" onClick={() => { setMfa(false); setCode(""); setMessage(""); }}>Back to sign in</button></>}
        {message && <p className="field-error" role="alert">{message}</p>}
        <button className="primary" type="submit" disabled={isSubmitting || (mfa && !code.trim())}>{isSubmitting ? signup ? "Creating…" : "Signing in…" : mfa ? "Verify code" : signup ? "Create account" : "Sign in"}</button>
      </fieldset>
    </form>
    <div className="auth-links">
      {signup ? <Link href="/login">Already have an account? Sign in</Link> : <><Link href="/forgot-password">Forgot password?</Link><Link href="/verify-email">Verify email</Link><Link href="/signup">Don’t have an account? Sign up</Link></>}
    </div>
  </>;
}

