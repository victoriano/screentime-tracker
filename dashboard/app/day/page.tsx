import { Suspense } from "react";
import DayView from "@/components/DayView";

export default function Page() {
  return (
    <Suspense>
      <DayView />
    </Suspense>
  );
}
