import { signInOptions } from "@inferazo/auth";
import { SignInForm } from "./sign-in-form";

// Read at request time: which methods are on comes from the server's environment (packages/auth/src/auth.ts).
export const dynamic = "force-dynamic";

export default function SignIn() {
  return <SignInForm {...signInOptions()} />;
}
