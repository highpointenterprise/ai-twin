"use client";
import { Suspense, lazy, useEffect, useState } from "react";
import { DataState, LoadingBlock, PageLayout } from "@/components/ui/page-layout";
import { WorkspaceIcon } from "@/components/ui/workspace-icon";
import type { DashboardSection } from "./navigation";
import type { OverviewData } from "./mock-data";

const CallsTable = lazy(() => import("./calls-table").then((module) => ({ default: module.CallsTable })));
const quickActions = [
  { label: "Manage assistants", target: "Assistants", icon: "wave" },
  { label: "Open call workspace", target: "Calls", icon: "phone" },
  { label: "Open meetings", target: "Meetings", icon: "video" },
] as const;

function OverviewLoading() {
  return <>
    <div className="metric-grid">
      {["Total calls", "Answer rate", "Average duration", "Active assistants"].map((label) => <LoadingBlock key={label} label={label} />)}
    </div>
    <div className="overview-grid"><LoadingBlock label="Loading call volume…" /><LoadingBlock label="Loading recent activity…" /></div>
    <LoadingBlock label="Loading recent calls…" />
  </>;
}

export function Overview({ navigate }: { navigate: (section: DashboardSection) => boolean }) {
  const [data, setData] = useState<OverviewData>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void import("./mock-data").then((module) => {
      if (active) setData(module.mockOverview);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  return <PageLayout title="Overview" description="Your workspace at a glance. Showing sample data." actions={<button type="button" className="primary" onClick={() => navigate("Calls")}>View calls</button>}>
    <section className="surface quick-actions" aria-labelledby="quick-title">
      <h2 id="quick-title">Quick actions</h2><div className="action-row">{quickActions.map((action) => <button type="button" className="quiet" key={action.target} onClick={() => navigate(action.target)}><WorkspaceIcon name={action.icon} />{action.label}</button>)}</div>
    </section>
    {failed ? <DataState error message="The overview couldn’t load." action="Retry" onAction={() => { setFailed(false); setAttempt((value) => value + 1); }} />
      : !data ? <OverviewLoading /> : <>
        {data.metrics.length ? <dl className="metric-grid">{data.metrics.map((metric) => <div className="surface metric" key={metric.name}><dt>{metric.name}</dt><dd>{metric.value}</dd><p className="muted">{metric.context}</p></div>)}</dl> : <DataState message="There are no workspace metrics yet." action="View usage" onAction={() => navigate("Usage & costs")} />}
        <div className="overview-grid">
          <section className="surface chart-panel"><h2>Call volume</h2><p className="muted">Calls per day · past 7 days</p>
            {data.volume.length ? <ul className="volume-chart">{data.volume.map(({ day, calls }) => <li key={day}><span>{calls}</span><meter min={0} max={250} value={calls} aria-label={`${day} calls`} /><span className="muted">{day}</span></li>)}</ul> : <DataState message="There is no call volume to show yet." action="View calls" onAction={() => navigate("Calls")} />}
          </section>
          <section className="surface activity-panel"><h2>Recent activity</h2>
            {data.activity.length ? <ul>{data.activity.map((item) => <li key={item.title}><span className="activity-icon"><WorkspaceIcon name={item.icon} /></span><div><strong>{item.title}</strong><p className="muted">{item.time}</p></div></li>)}</ul> : <DataState message="Workspace activity will appear here." action="Manage assistants" onAction={() => navigate("Assistants")} />}
          </section>
        </div>
        <Suspense fallback={<LoadingBlock label="Loading recent calls…" />}><CallsTable calls={data.calls} onOpenCalls={() => navigate("Calls")} /></Suspense>
      </>}
  </PageLayout>;
}
