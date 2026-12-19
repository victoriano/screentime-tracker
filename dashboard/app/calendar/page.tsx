import { Suspense } from "react";
import CalendarView from "@/components/CalendarView";

export default function Page() {
  return (
    <Suspense>
      <CalendarView />
    </Suspense>
  );
}
