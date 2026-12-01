import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { initials } from "@/components/status";
import { cn } from "@/lib/utils";

export function PersonAvatar({ name, src, className }: { name?: string | null; src?: string | null; className?: string }) {
  return (
    <Avatar className={cn("size-8", className)}>
      {src && <AvatarImage src={src} alt="" />}
      <AvatarFallback className="bg-muted text-[11px] font-medium">{initials(name)}</AvatarFallback>
    </Avatar>
  );
}
