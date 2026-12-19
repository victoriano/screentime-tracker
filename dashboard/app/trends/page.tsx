import { Suspense } from "react";
import TrendsView from "@/components/TrendsView";

export default function Page() {
  return (
    <Suspense>
      <TrendsView />
    </Suspense>
  );
}
