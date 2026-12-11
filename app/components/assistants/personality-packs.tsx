"use client";
import { useId, useState } from "react";
import type { AgentInput } from "@/lib/types";
import { personalityPacks } from "@/lib/personality";
export function PersonalityPacks({ value, onChange }: { value: AgentInput; onChange: (value: AgentInput) => void }) {
  const id = useId();
  const [preview, setPreview] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const selected = value.personalityPacks ?? [];
  return <section className="assistant-card" aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`}>Personality packs</h2>
    <p className="hint">Mix styles to shape delivery. Your selections save with the assistant and are applied alongside your speaker instructions. Hover a pack to preview an exchange.</p>
    <p className="hint">Keyboard and touch users can select Preview exchange. Examples illustrate style, not generated audio.</p>
    <div className="personality-packs">
      {personalityPacks.map(pack => <div className="personality-pack" key={pack.id} data-selected={selected.includes(pack.id)}
        onPointerEnter={event => { if (event.pointerType === "mouse") setPreview(pack.id); }} onPointerLeave={() => setPreview(null)}>
        <label className="personality-choice"><input type="checkbox" checked={selected.includes(pack.id)}
          onChange={() => onChange({ ...value, personalityPacks: selected.includes(pack.id) ? selected.filter(p => p !== pack.id) : [...selected, pack.id] })} />{pack.name}</label>
        <button type="button" className="ghost" aria-label={`Preview ${pack.name.toLowerCase()} exchange`}
          aria-expanded={preview === pack.id || pinned === pack.id} aria-controls={`${id}-${pack.id}`}
          onClick={() => setPinned(pinned === pack.id ? null : pack.id)}>Preview exchange</button>
        <div id={`${id}-${pack.id}`} hidden={preview !== pack.id && pinned !== pack.id}>
          <p><strong>Caller:</strong> {pack.caller}</p><p><strong>Assistant:</strong> {pack.assistant}</p>
        </div>
      </div>)}
    </div>
    <label>Speaker instructions<textarea rows={3} maxLength={1000} value={value.speakerInstructions ?? ""}
      onChange={e => onChange({ ...value, speakerInstructions: e.target.value })} /></label>
    <p className="hint">Applies to generated replies. Fixed greetings and voicemail messages remain unchanged. Voice quality depends on the selected speech model.</p>
  </section>;
}
