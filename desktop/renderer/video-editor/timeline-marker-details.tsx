import { Button } from "@app/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@app/ui/components/dialog";
import { Input } from "@app/ui/components/input";
import { Textarea } from "@app/ui/components/textarea";
import type {
  MarkerDetails,
  MountMarkerDetails,
} from "@nothing-sdk/n4-editor/viewer";
import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";

function MarkerDialog({
  details,
  opener,
}: {
  details: MarkerDetails;
  opener: HTMLElement | null;
}) {
  const [open, setOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      await details.save({
        label: String(fields.get("label")),
        start: String(fields.get("start")),
        end: String(fields.get("end")),
      });
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-role="marker-details"
        onCloseAutoFocus={(event) => {
          if (opener?.isConnected) {
            event.preventDefault();
            opener.focus({ preventScroll: true });
          }
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <DialogTitle>Edit marker</DialogTitle>
        <DialogDescription>
          Enter a frame number or a time such as 1.5s. Add an end to mark a
          range.
        </DialogDescription>
        <form className="grid gap-3" onSubmit={submit}>
          <label className="grid gap-1 text-sm">
            Note
            <Textarea name="label" rows={2} defaultValue={details.label} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-sm">
              Start
              <Input required name="start" defaultValue={details.start} />
            </label>
            <label className="grid gap-1 text-sm">
              End
              <Input
                name="end"
                defaultValue={details.end}
                placeholder="Optional"
              />
            </label>
          </div>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export const mountVideoMarkerDetails: MountMarkerDetails = (parent, signal) => {
  const node = parent.ownerDocument.createElement("div");
  parent.append(node);
  const root = createRoot(node);
  let opened = 0;
  signal.addEventListener(
    "abort",
    () => {
      root.unmount();
      node.remove();
    },
    { once: true }
  );
  return (details) => {
    const active = parent.ownerDocument.activeElement;
    const opener = active instanceof HTMLElement ? active : null;
    root.render(
      <MarkerDialog key={++opened} details={details} opener={opener} />
    );
  };
};
