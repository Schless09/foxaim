"use client";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ImageUp, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { removeWorkspaceLogo, setWorkspaceLogo } from "@/lib/workspace/actions";

const MAX_BYTES = 256 * 1024;
const ACCEPT = "image/png,image/jpeg,image/webp,image/svg+xml";

export function WorkspaceLogoForm({ logo, name, canEdit }: { logo: string | null; name: string; canEdit: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  const onFile = (file: File | undefined) => {
    setError(null);
    if (!file) return;
    if (!ACCEPT.split(",").includes(file.type)) return void setError("Upload a PNG, JPEG, WebP or SVG image.");
    if (file.size > MAX_BYTES) return void setError("Logos can be up to 256 KB.");
    const reader = new FileReader();
    reader.onload = () =>
      start(async () => {
        const r = await setWorkspaceLogo({ dataUrl: String(reader.result) });
        if (!r.ok) return void setError(r.error);
        toast.success("Logo updated");
        router.refresh();
      });
    reader.readAsDataURL(file);
  };

  return (
    <div className="flex flex-wrap items-center gap-5">
      <div className="grid size-20 shrink-0 place-items-center rounded-xl border bg-background p-2">
        {logo ? (
          // eslint-disable-next-line @next/next/no-img-element -- inline data URL
          <img src={logo} alt={`${name} logo`} className="max-h-full max-w-full object-contain" />
        ) : (
          <span className="text-2xl font-semibold text-muted-foreground">{name.slice(0, 1).toUpperCase()}</span>
        )}
      </div>
      <div className="grid gap-2">
        <p className="text-xs text-muted-foreground">Shown on share links so people know whose workspace they&apos;re connecting their LinkedIn to. PNG, JPEG, WebP or SVG, up to 256 KB.</p>
        {canEdit ? (
          <div className="flex gap-2">
            <input ref={input} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
            <Button size="sm" variant="outline" disabled={pending} onClick={() => input.current?.click()}><ImageUp />{logo ? "Replace logo" : "Upload logo"}</Button>
            {logo && (
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => start(async () => { const r = await removeWorkspaceLogo({}); if (!r.ok) return void setError(r.error); toast.success("Logo removed"); router.refresh(); })}>
                <Trash2 />Remove
              </Button>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Only admins can change the logo.</p>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    </div>
  );
}
