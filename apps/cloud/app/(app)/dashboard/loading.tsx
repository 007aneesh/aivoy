/** Shown while a console page loads, so a click answers at once on a slow connection or a waking database. */
export default function Loading() {
  return (
    <div role="status" aria-label="Loading">
      <div className="skeleton" style={{ height: 32, width: 220, marginBottom: 12 }} />
      <div className="skeleton" style={{ height: 16, width: '60%', marginBottom: 32 }} />
      <div className="skeleton" style={{ height: 180, marginBottom: 16 }} />
      <div className="skeleton" style={{ height: 120 }} />
    </div>
  );
}
