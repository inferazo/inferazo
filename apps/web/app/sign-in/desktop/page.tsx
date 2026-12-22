import { signInOptions } from "@inferazo/auth";
import { ApproveDesktop } from "./approve";

export const dynamic = "force-dynamic";

/** Opened in the system browser by the desktop app (packages/auth/src/handoff.ts). */
export default function DesktopSignIn() {
  return <ApproveDesktop google={signInOptions().google} />;
}
