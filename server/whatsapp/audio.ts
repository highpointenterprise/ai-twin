export class WhatsAppAudioQueue {
  private items: Array<{ audio?: Buffer; mark?: string }> = [];
  private tail = Buffer.alloc(0);
  private bytes = 0;
  push(raw: { event?: string; media?: { payload: string }; mark?: { name: string } }) {
    if (raw.event === "clear") { this.items = []; this.tail = Buffer.alloc(0); this.bytes = 0; return; }
    if (raw.event === "mark" && raw.mark) {
      if (this.tail.length) { const frame = Buffer.alloc(160, 255); this.tail.copy(frame); this.items.push({ audio: frame }); this.tail = Buffer.alloc(0); }
      this.items.push({ mark: raw.mark.name }); return;
    }
    if (raw.event !== "media" || !raw.media) return;
    const audio = Buffer.from(raw.media.payload, "base64"); this.bytes += audio.length;
    if (this.bytes > 240000 || this.items.length > 2000) throw new Error("WhatsApp audio backpressure.");
    const combined = Buffer.concat([this.tail, audio]); let offset = 0;
    for (; offset + 160 <= combined.length; offset += 160) this.items.push({ audio: combined.subarray(offset, offset + 160) });
    this.tail = combined.subarray(offset);
  }
  next(acknowledge: (mark: string) => void) {
    while (this.items[0]?.mark) acknowledge(this.items.shift()!.mark!);
    const audio = this.items.shift()?.audio;
    if (audio) this.bytes = Math.max(0, this.bytes - audio.length);
    return audio ?? Buffer.alloc(160, 255);
  }
}
