import { notFound } from "next/navigation";

/** Any unknown address for a signed-in person renders the branded 404 inside the app (sidebar included). */
export default function Missing() {
  notFound();
}
