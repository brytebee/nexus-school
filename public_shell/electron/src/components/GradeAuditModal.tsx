import React, { useEffect, useState } from "react";

interface GradeAuditRow {
  id: number;
  student_id: string;
  student_name: string | null;
  class_name: string | null;
  subject: string;
  assessment: string;
  academic_session: string;
  term: string;
  previous_score: number | null;
  new_score: number | null;
  previous_breakdown: string | null;
  new_breakdown: string | null;
  action: string;
  actor_teacher_id: string;
  actor_name: string | null;
  channel: string;
  ip_address: string | null;
  created_at: string;
}

const CHANNEL_LABEL: Record<string, string> = {
  web_staff: "Web Staff",
  lan_staff: "LAN Staff",
  desktop_app: "Desktop App",
  desktop_sync: "Desktop Sync",
  mobile_app: "Mobile App",
};

export function GradeAuditModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [logs, setLogs] = useState<GradeAuditRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [channel, setChannel] = useState("");
  const [action, setAction] = useState("");

  const loadLogs = async () => {
    setLoading(true);
    try {
      const api = (window as any).nexusAPI || (window as any).electronAPI;
      const res = await api?.grades?.getAuditLogs?.({
        channel: channel || undefined,
        action: action || undefined,
        student: search.trim() || undefined,
        limit: 250,
      });
      if (res?.ok && Array.isArray(res.logs)) {
        setLogs(res.logs);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) loadLogs();
  }, [open, channel, action]);

  if (!open) return null;

  const filtered = logs.filter((r) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      r.student_id.toLowerCase().includes(q) ||
      (r.student_name || "").toLowerCase().includes(q) ||
      (r.class_name || "").toLowerCase().includes(q) ||
      r.subject.toLowerCase().includes(q) ||
      r.actor_teacher_id.toLowerCase().includes(q) ||
      (r.actor_name || "").toLowerCase().includes(q)
    );
  });

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(4, 9, 24, 0.78)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: "1060px",
          maxHeight: "86vh",
          background: "var(--surface, #0f172a)",
          border: "1px solid var(--border, #1e293b)",
          borderRadius: "16px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          color: "var(--text, #f1f5f9)",
        }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--border, #1e293b)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700 }}>
              🛡️ Score Change Audit Log (Read-Only)
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--text-dim, #94a3b8)" }}>
              Append-only trail of score entries, overwrites, and deletions across Desktop, LAN, Web &amp; Mobile.
            </p>
          </div>
          <button onClick={onClose} className="secondary-btn" style={{ padding: "6px 14px" }}>
            Close
          </button>
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderBottom: "1px solid var(--border, #1e293b)",
            display: "flex",
            gap: "10px",
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search student, class, subject, actor..."
            className="input-field"
            style={{ flex: "1 1 220px", padding: "7px 10px", fontSize: "12px" }}
          />
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            className="input-field"
            style={{ padding: "7px 10px", fontSize: "12px" }}
          >
            <option value="">All Channels</option>
            <option value="web_staff">Web Staff</option>
            <option value="lan_staff">LAN Staff</option>
            <option value="desktop_app">Desktop App</option>
            <option value="desktop_sync">Desktop Sync</option>
            <option value="mobile_app">Mobile App</option>
          </select>
          <select
            value={action}
            onChange={(e) => setAction(e.target.value)}
            className="input-field"
            style={{ padding: "7px 10px", fontSize: "12px" }}
          >
            <option value="">All Actions</option>
            <option value="update">Overwrites (update)</option>
            <option value="insert">New Entries (insert)</option>
            <option value="delete">Deletions (delete)</option>
          </select>
          <button onClick={loadLogs} disabled={loading} className="secondary-btn" style={{ padding: "7px 14px", fontSize: "12px" }}>
            {loading ? "Refreshing..." : "🔄 Refresh"}
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "12px 20px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--border, #1e293b)", color: "var(--text-dim, #94a3b8)" }}>
                <th style={{ padding: "8px 6px" }}>Timestamp</th>
                <th style={{ padding: "8px 6px" }}>Student</th>
                <th style={{ padding: "8px 6px" }}>Subject / Item</th>
                <th style={{ padding: "8px 6px" }}>Change</th>
                <th style={{ padding: "8px 6px" }}>Action</th>
                <th style={{ padding: "8px 6px" }}>Actor</th>
                <th style={{ padding: "8px 6px" }}>Channel</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: "center", padding: "32px", color: "var(--text-dim, #94a3b8)" }}>
                    {loading ? "Loading audit records..." : "No score audit records found."}
                  </td>
                </tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} style={{ borderBottom: "1px solid rgba(148,163,184,0.12)" }}>
                    <td style={{ padding: "8px 6px", fontFamily: "monospace", whiteSpace: "nowrap" }}>
                      {row.created_at}
                    </td>
                    <td style={{ padding: "8px 6px" }}>
                      <div style={{ fontWeight: 600 }}>{row.student_name || row.student_id}</div>
                      <div style={{ fontSize: "11px", color: "var(--text-dim, #94a3b8)" }}>
                        {row.student_id}
                        {row.class_name ? ` · ${row.class_name}` : ""}
                      </div>
                    </td>
                    <td style={{ padding: "8px 6px" }}>
                      <div>{row.subject}</div>
                      <div style={{ fontSize: "11px", color: "var(--text-dim, #94a3b8)" }}>
                        {row.assessment} · {row.term}
                      </div>
                    </td>
                    <td style={{ padding: "8px 6px", fontFamily: "monospace", fontWeight: 700 }}>
                      {row.previous_score ?? "∅"} → {row.new_score ?? "DEL"}
                    </td>
                    <td style={{ padding: "8px 6px", textTransform: "uppercase", fontWeight: 700 }}>
                      {row.action}
                    </td>
                    <td style={{ padding: "8px 6px" }}>
                      <div>{row.actor_name || row.actor_teacher_id}</div>
                      <div style={{ fontSize: "11px", color: "var(--text-dim, #94a3b8)" }}>
                        {row.actor_teacher_id}
                      </div>
                    </td>
                    <td style={{ padding: "8px 6px", whiteSpace: "nowrap" }}>
                      {CHANNEL_LABEL[row.channel] || row.channel}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
