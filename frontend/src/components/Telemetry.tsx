import { lazy, Suspense, type ComponentProps } from "react";

const MetricChart = lazy(() => import("./MetricChart"));

export function Chart(props: ComponentProps<typeof MetricChart>) {
  return (
    <div className="chart">
      <Suspense
        fallback={
          <div className="skeleton" role="status" aria-label="Loading chart" />
        }
      >
        <MetricChart {...props} />
      </Suspense>
    </div>
  );
}
