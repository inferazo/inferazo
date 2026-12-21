import { DocEditor } from "./doc-editor";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <DocEditor id={(await params).id} />;
}
