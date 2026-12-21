import { PageView } from "../page-view";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <PageView id={(await params).id} />;
}
