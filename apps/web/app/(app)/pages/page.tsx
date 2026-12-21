import { Suspense } from "react";
import { PagesIndex } from "./pages-index";

export default function Page() {
  return (
    <Suspense>
      <PagesIndex />
    </Suspense>
  );
}
