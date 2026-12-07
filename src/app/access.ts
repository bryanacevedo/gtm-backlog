/* What the signed-in caller may do. The server decides; this only hides the control the server would refuse.
   The demo, and a real space that is not enforcing roles yet, keeps every control. */

import type { Item } from "../shared/domain";
import { canAct, type Act } from "../shared/roles";
import { useStore } from "./store";

export function useRights() {
  const access = useStore((s) => s.data?.meta.access);
  const demo = useStore((s) => s.data?.meta.demo ?? true);
  const open = demo || !access?.enforce;
  return {
    access: access ?? null,
    /** Full access: the demo, the shared key, or no owner yet. */
    open,
    /** The Members screen: an owner, including before the first owner row exists. */
    manage: !demo && !!access && (access.role === "owner" || !access.enforce),
    can(act: Act, item?: Pick<Item, "owner" | "team" | "stage">): boolean {
      if (open) return true;
      if (!access?.role || !access.member) return false;
      return canAct({ ...access.member, role: access.role, enforce: true }, act, item) === null;
    },
  };
}
