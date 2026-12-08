export function PageLayout({ title, description, actions, children }: { title: string; description?: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return <div className="page-layout">
    <header className="page-heading"><div><h1>{title}</h1>{description && <p className="muted">{description}</p>}</div>{actions && <div className="action-row">{actions}</div>}</header>
    {children}
  </div>;
}

export function LoadingBlock({ label }: { label: string }) {
  return <div role="status" className="surface data-state"><div className="skeleton" aria-hidden="true" />{label}</div>;
}

export function DataState({ message, action, onAction, error = false }: { message: string; action: string; onAction: () => void; error?: boolean }) {
  return <div className="data-state" role={error ? "alert" : "status"}><p>{message}</p><button type="button" className="quiet" onClick={onAction}>{action}</button></div>;
}
