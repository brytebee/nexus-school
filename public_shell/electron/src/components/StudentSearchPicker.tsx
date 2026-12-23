import React, { useEffect, useRef, useState } from 'react';

export interface SearchableStudent {
  id: string;
  name: string;
  class_name?: string;
  class_arm?: string;
  admission_no?: string;
  reg_no?: string;
  parent_name?: string;
  parent_phone?: string;
  parent_phone_2?: string;
  parent_email?: string;
  prior_arrears?: number;
  total_billed?: number;
  total_paid?: number;
  is_active?: number;
}

interface StudentSearchPickerProps {
  selectedStudent: SearchableStudent | null;
  onSelect: (student: SearchableStudent | null) => void;
  disabled?: boolean;
  includeInactive?: boolean;
  limit?: number;
  placeholder?: string;
  autoFocus?: boolean;
}

function formatPhones(primary?: string, secondary?: string): string {
  const parts = [primary?.trim(), secondary?.trim()].filter(Boolean) as string[];
  return Array.from(new Set(parts)).join(' / ');
}

/**
 * Reusable debounced multi-key student search picker for the Electron Desktop app.
 * Uses `window.electronAPI.getAllStudents` to search across id, name, admission_no,
 * reg_no, class/arm, parent_name, parent_email, parent_phone, and parent_phone_2,
 * while passing the canonical `student.id` cleanly behind the scenes.
 */
export function StudentSearchPicker({
  selectedStudent,
  onSelect,
  disabled = false,
  includeInactive = true,
  limit = 15,
  placeholder = 'Search by name, ID, admission/reg no, or phone…',
  autoFocus = false,
}: StudentSearchPickerProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchableStudent[]>([]);
  const [loading, setLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqSeqRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const handleQueryChange = (val: string) => {
    setQuery(val);
    setErrorMsg(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);

    const trimmed = val.trim();
    if (trimmed.length < 2) {
      reqSeqRef.current += 1;
      setLoading(false);
      setResults([]);
      setIsOpen(false);
      return;
    }

    const api = (window as any).electronAPI?.getAllStudents;
    if (!api) {
      setErrorMsg('Student search API unavailable');
      setIsOpen(true);
      return;
    }

    setLoading(true);
    const seq = ++reqSeqRef.current;

    debounceRef.current = setTimeout(async () => {
      try {
        const res = await api({
          search: trimmed,
          limit,
          include_inactive: includeInactive,
          minimal: true,
        });
        if (seq !== reqSeqRef.current) return;

        if (res?.ok) {
          setResults(Array.isArray(res.data) ? res.data : []);
          setIsOpen(true);
        } else {
          setResults([]);
          setErrorMsg(res?.error || 'Failed to search students');
          setIsOpen(true);
        }
      } catch (err: any) {
        if (seq !== reqSeqRef.current) return;
        setResults([]);
        setErrorMsg(err?.message || 'Search failed');
        setIsOpen(true);
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    }, 250);
  };

  if (selectedStudent) {
    const classLabel = [selectedStudent.class_name, selectedStudent.class_arm].filter(Boolean).join(' ');
    const phoneText = formatPhones(selectedStudent.parent_phone, selectedStudent.parent_phone_2);

    return (
      <div
        style={{
          width: '100%',
          background: 'rgba(245, 158, 11, 0.08)',
          border: '1px solid rgba(245, 158, 11, 0.38)',
          borderRadius: '8px',
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: '3px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: '13px', color: 'var(--text-main, #fff)' }}>
              {selectedStudent.name}
            </span>
            {classLabel && (
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  padding: '2px 7px',
                  borderRadius: '4px',
                  background: 'rgba(255,255,255,0.08)',
                  color: 'var(--text-main, #e2e8f0)',
                }}
              >
                {classLabel}
              </span>
            )}
            {selectedStudent.is_active === 0 && (
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  padding: '2px 7px',
                  borderRadius: '4px',
                  background: 'rgba(239,68,68,0.15)',
                  color: '#fca5a5',
                }}
              >
                Inactive
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--text-dim, #94a3b8)' }}>
            <span>
              ID: <strong style={{ color: '#f59e0b', fontFamily: 'monospace' }}>{selectedStudent.id}</strong>
            </span>
            {selectedStudent.admission_no && <span>Adm: {selectedStudent.admission_no}</span>}
            {selectedStudent.reg_no && <span>Reg: {selectedStudent.reg_no}</span>}
          </div>
          {(selectedStudent.parent_name || phoneText) && (
            <div style={{ fontSize: '11px', color: 'var(--text-dim, #94a3b8)' }}>
              {[selectedStudent.parent_name, phoneText].filter(Boolean).join(' · ')}
            </div>
          )}
        </div>

        {!disabled && (
          <button
            type="button"
            onClick={() => {
              onSelect(null);
              setQuery('');
              setResults([]);
              setIsOpen(false);
            }}
            title="Change student"
            style={{
              background: 'rgba(255,255,255,0.06)',
              border: '1px solid rgba(255,255,255,0.12)',
              color: 'var(--text-dim, #cbd5e1)',
              borderRadius: '6px',
              width: '26px',
              height: '26px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '14px',
              lineHeight: 1,
              flexShrink: 0,
            }}
          >
            ✕
          </button>
        )}
      </div>
    );
  }

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
        <input
          type="text"
          disabled={disabled}
          autoFocus={autoFocus}
          value={query}
          onChange={e => handleQueryChange(e.target.value)}
          onFocus={() => {
            if (results.length > 0 || errorMsg) setIsOpen(true);
          }}
          onKeyDown={e => {
            if (e.key === 'Escape') setIsOpen(false);
          }}
          placeholder={placeholder}
          className="modern-input"
          style={{ width: '100%', paddingRight: '34px', boxSizing: 'border-box' }}
        />
        {loading ? (
          <span
            style={{
              position: 'absolute',
              right: '10px',
              fontSize: '11px',
              color: '#f59e0b',
              pointerEvents: 'none',
            }}
          >
            …
          </span>
        ) : query ? (
          <button
            type="button"
            onClick={() => {
              reqSeqRef.current += 1;
              setQuery('');
              setResults([]);
              setErrorMsg(null);
              setIsOpen(false);
            }}
            title="Clear search"
            style={{
              position: 'absolute',
              right: '8px',
              background: 'transparent',
              border: 'none',
              color: 'var(--text-dim, #94a3b8)',
              cursor: 'pointer',
              fontSize: '13px',
              padding: '2px 4px',
            }}
          >
            ✕
          </button>
        ) : null}
      </div>

      {isOpen && (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            right: 0,
            background: '#0d1235',
            border: '1px solid var(--glass-border, rgba(255,255,255,0.12))',
            borderRadius: '8px',
            maxHeight: '240px',
            overflowY: 'auto',
            zIndex: 9999,
            boxShadow: '0 12px 28px rgba(0,0,0,0.6)',
          }}
        >
          {errorMsg ? (
            <div style={{ padding: '10px 12px', fontSize: '12px', color: '#fca5a5', textAlign: 'center' }}>
              {errorMsg}
            </div>
          ) : results.length === 0 ? (
            <div style={{ padding: '10px 12px', fontSize: '12px', color: 'var(--text-dim, #94a3b8)', textAlign: 'center', fontStyle: 'italic' }}>
              No matching student found for &quot;{query.trim()}&quot;
            </div>
          ) : (
            <div>
              <div
                style={{
                  padding: '6px 12px',
                  fontSize: '10px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: 'var(--text-dim, #94a3b8)',
                  background: 'rgba(255,255,255,0.03)',
                  borderBottom: '1px solid rgba(255,255,255,0.06)',
                }}
              >
                Select Student ({results.length})
              </div>
              {results.map(stu => {
                const classLabel = [stu.class_name, stu.class_arm].filter(Boolean).join(' ');
                const phoneText = formatPhones(stu.parent_phone, stu.parent_phone_2);
                const existingDebt = Math.round(Number(stu.prior_arrears || 0));

                return (
                  <div
                    key={stu.id}
                    onClick={() => {
                      onSelect(stu);
                      setQuery('');
                      setResults([]);
                      setIsOpen(false);
                    }}
                    style={{
                      padding: '9px 12px',
                      cursor: 'pointer',
                      borderBottom: '1px solid rgba(255,255,255,0.05)',
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: '8px',
                      transition: 'background 0.12s',
                    }}
                    onMouseEnter={e => {
                      e.currentTarget.style.background = 'rgba(255,255,255,0.07)';
                    }}
                    onMouseLeave={e => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, fontSize: '12.5px', color: '#fff' }}>{stu.name}</span>
                        {classLabel && (
                          <span
                            style={{
                              fontSize: '10px',
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: 'rgba(255,255,255,0.08)',
                              color: '#cbd5e1',
                            }}
                          >
                            {classLabel}
                          </span>
                        )}
                        {stu.is_active === 0 && (
                          <span
                            style={{
                              fontSize: '10px',
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: 'rgba(239,68,68,0.15)',
                              color: '#fca5a5',
                            }}
                          >
                            Inactive
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '10.5px', color: 'var(--text-dim, #94a3b8)', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ color: '#f59e0b', fontFamily: 'monospace' }}>{stu.id}</span>
                        {stu.admission_no && <span>Adm: {stu.admission_no}</span>}
                        {stu.reg_no && <span>Reg: {stu.reg_no}</span>}
                      </div>
                      {(stu.parent_name || phoneText) && (
                        <div style={{ fontSize: '10.5px', color: 'var(--text-dim, #64748b)' }}>
                          {[stu.parent_name, phoneText].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </div>

                    {existingDebt > 0 && (
                      <span
                        style={{
                          fontSize: '10px',
                          fontWeight: 700,
                          color: '#f59e0b',
                          background: 'rgba(245, 158, 11, 0.14)',
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        Old Debt: ₦{existingDebt.toLocaleString('en-NG')}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
