"use client";
import { api } from "@/lib/client";

export interface Member {
  id: string;
  userId: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
}
export interface Invite {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
}

/**
 * The person's name, or one made from their email ("ann.reyes@x" -> "Ann Reyes") when they signed in with an email
 * link and never gave one.
 */
export function displayName(m: Pick<Member, "name" | "email">): string {
  const n = m.name?.trim();
  if (n && n !== m.email) return n;
  const local = (m.email.split("@")[0] ?? m.email).replace(/\+.*$/, "");
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

export const ROLE_LABEL: Record<string, string> = { owner: "Owner", admin: "Admin", member: "Member" };

/** Why a member's role can't be changed or they can't be removed here, or null. */
export function lockedReason(m: Member, members: Member[], me: string, myRole: string): string | null {
  const owners = members.filter((x) => x.role === "owner").length;
  if (m.role === "owner" && owners <= 1)
    return m.userId === me
      ? "You are the only owner. Make someone else an owner before changing your own role."
      : "The only owner. Make someone else an owner first.";
  if (m.role === "owner" && myRole !== "owner") return "Only an owner can change another owner.";
  return null;
}

export async function loadMembers(): Promise<{ members: Member[]; invitations: Invite[]; me: string; myRole: string }> {
  return api("/api/admin/members");
}
