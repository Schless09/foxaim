"use client";
import { useTransition } from "react";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { postHandoffsToSlack } from "./actions";

/** Posts the waiting hand-offs to Slack: for ones queued before Slack was set up, and to check it works. */
export function SlackRepostButton({ count }: { count: number }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending || count === 0}
      onClick={() =>
        start(async () => {
          const r = await postHandoffsToSlack({});
          if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
          toast.success(`Posted ${r.data.posted} hand-off${r.data.posted === 1 ? "" : "s"} to Slack`);
        })
      }
    >
      {pending ? <Loader2 className="animate-spin" /> : <Send />} Post to Slack
    </Button>
  );
}
