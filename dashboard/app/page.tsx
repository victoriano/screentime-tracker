import { Suspense } from "react";
import Dashboard from "@/components/Dashboard";

export default function Page() {
  return (
    <Suspense fallback={<progress className="progress progress-primary m-6 w-full" />}>
      <Dashboard />
    </Suspense>
  );
}
