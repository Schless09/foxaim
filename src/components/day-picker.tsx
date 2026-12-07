"use client";
import { cn } from "@/lib/utils";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function DayPicker({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Working days">
      {DAYS.map((d, i) => {
        const day = i + 1;
        const on = value.includes(day);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== day) : [...value, day].sort())}
            className={cn("h-8 w-11 rounded-md border text-xs font-medium transition-colors", on ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-muted")}
          >
            {d}
          </button>
        );
      })}
    </div>
  );
}
