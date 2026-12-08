"use client";
import { useRef, useState } from "react";

export function CodeEntry({ code, setCode }: { code: string; setCode: (value: string) => void }) {
  const [recovery, setRecovery] = useState(false);
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const [digits, setDigits] = useState<string[]>(Array(6).fill(""));
  function update(index: number, value: string) {
    const next = [...digits];
    const incoming = value.replace(/\D/g, "").slice(0, 6);
    const start = incoming.length === 6 ? 0 : index;
    if (!incoming) next[index] = "";
    else incoming.split("").forEach((digit, offset) => { if (start + offset < 6) next[start + offset] = digit; });
    setDigits(next);
    setCode(next.every(Boolean) ? next.join("") : "");
    if (incoming) refs.current[Math.min(5, start + incoming.length)]?.focus();
  }
  return <fieldset>
    <legend>Security code</legend>
    {recovery ? <label>Recovery code<input autoFocus autoComplete="one-time-code" spellCheck={false} value={code} maxLength={32} onChange={(e) => setCode(e.target.value)} /></label>
      : <div className="code-entry">{Array.from({ length: 6 }, (_, i) => <input key={i} ref={(el) => { refs.current[i] = el; }} autoFocus={i === 0} autoComplete={i === 0 ? "one-time-code" : "off"} inputMode="numeric" spellCheck={false} aria-label={`Digit ${i + 1} of 6`} value={digits[i]} onFocus={(e) => e.currentTarget.select()} onChange={(e) => update(i, e.target.value)} onPaste={(e) => { e.preventDefault(); update(i, e.clipboardData.getData("text")); }} onKeyDown={(e) => { if (e.key === "Backspace" && !digits[i]) refs.current[i - 1]?.focus(); }} />)}</div>}
    <button className="quiet" type="button" onClick={() => { setRecovery(!recovery); setCode(""); setDigits(Array(6).fill("")); }}>{recovery ? "Use authenticator code" : "Use a recovery code"}</button>
  </fieldset>;
}
