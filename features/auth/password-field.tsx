"use client";

import { useState } from "react";
import type { UseFormRegisterReturn } from "react-hook-form";

export function PasswordField({ field, label = "Password", password = "", fresh = false, autoFocus = false, error }: {
  field: UseFormRegisterReturn; label?: string; password?: string; fresh?: boolean; autoFocus?: boolean; error?: string;
}) {
  const [visible, setVisible] = useState(false);
  const strength = password.length < 12 ? 0 : 1 + Number(password.length >= 16) + Number(/[A-Z]/.test(password) && /[a-z]/.test(password)) + Number(/[^A-Za-z]/.test(password));
  return <div className="form-field">
    <label htmlFor={field.name}>{label}</label>
    <div className="password-control">
      <input autoFocus={autoFocus} id={field.name} {...field} type={visible ? "text" : "password"} autoComplete={fresh ? "new-password" : "current-password"} maxLength={128} aria-invalid={Boolean(error)} aria-describedby={[fresh && "password-help", error && `${field.name}-error`].filter(Boolean).join(" ") || undefined} />
      <button type="button" className="quiet" aria-controls={field.name} onClick={() => setVisible(!visible)}>{visible ? "Hide" : "Show"}</button>
    </div>
    {fresh && <div id="password-help"><p>Use 12–128 characters.</p>{password && <><meter min={0} max={4} value={strength} aria-label="Password strength" /> <span>{["Very weak", "Weak", "Fair", "Good", "Strong"][strength]}</span></>}</div>}
    {error && <p className="field-error" id={`${field.name}-error`} role="alert">{error}</p>}
  </div>;
}
