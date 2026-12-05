import { toast } from "sonner";

export function showVideoProjectError(message: string) {
  toast.error(message);
}
