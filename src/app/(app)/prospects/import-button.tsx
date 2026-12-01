"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ImportWizard } from "@/components/import-wizard";

export function ImportButton() {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  return (
    <>
      <Button onClick={() => setOpen(true)}><Upload /> Import CSV</Button>
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) router.refresh(); }}>
        <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Import prospects</DialogTitle>
            <DialogDescription>Existing prospects (same LinkedIn URL) are not duplicated.</DialogDescription>
          </DialogHeader>
          <ImportWizard />
        </DialogContent>
      </Dialog>
    </>
  );
}
