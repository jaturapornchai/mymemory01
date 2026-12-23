'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fmtDate, fmtInt } from '../lib/format';
import { ownerView, viewerFetch } from '../lib/viewer';
import './Usage.css';

const metrics = {
  calls: 'เรียก MCP', searches: 'ค้นหา', opened: 'เปิดอ่านต่อ',
  misses: 'ค้นไม่พบ', fallback: 'ค้นด้วยคำอย่างเดียว', injections: 'ส่งบริบทอัตโนมัติ',
};
type Metric = keyof typeof metrics;
type Day = Record<Metric, number> & { client: string; date: string };
type Report = { days: Day[]; alerts: string[] };
const keys = Object.keys(metrics) as Metric[];

function Breakdown({ days }: { days: Day[] }) {
  const [date, setDate] = useState('');
  const dates = [...new Set(days.map(d => d.date))].sort().reverse();
  const selected = dates.includes(date) ? date : '';
  return <>
    <label>ช่วงเวลาไทย
      <select value={selected} onChange={e => setDate(e.target.value)}>
        <option value="">รวม 30 วันถึงวันนี้</option>
        {dates.map(d => <option key={d} value={d}>{fmtDate(Date.parse(d) / 1000)}</option>)}
      </select>
    </label>
    <div className="usage__grid">
      {[...new Set(days.map(d => d.client))].map(client => {
        const rows = days.filter(d => d.client === client && (!selected || d.date === selected));
        const total = (key: Metric) => rows.reduce((sum, row) => sum + row[key], 0);
        const percent = total('searches') ? (100 * total('opened') / total('searches')).toFixed(1) + '%' : '—';
        return <article key={client}>
          <h3>{client}</h3>
          <dl>{keys.map(key => <div key={key}>
            <dt>{metrics[key]}</dt>
            <dd>{fmtInt(total(key))}{key === 'opened' && <small> ({percent})</small>}</dd>
          </div>)}</dl>
        </article>;
      })}
    </div>
    <p>เปิดอ่านต่อ คิดจากคำค้นที่ AI เปิดผลลัพธ์เดิมในเซสชันเดียวกันภายใน 10 นาที ยังยืนยันไม่ได้ว่าใช้ข้อมูลนั้นตอบจริง</p>
    <p>การส่งบริบทอัตโนมัติเมื่อเริ่มแชตแยกจากยอดเรียก MCP</p>
  </>;
}

export default function Usage() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<Report>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    async function refresh() {
      if (document.hidden || busy || !ownerView()) return;
      busy = true;
      try {
        const res = await viewerFetch('usage', { signal });
        if (!res.ok) throw new Error();
        const data: Report = await res.json();
        if (!signal.aborted) { setReport(data); setFailed(false); }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally { busy = false; }
    }
    void refresh();
    const timer = setInterval(refresh, 300_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [attempt]);
  if (!ownerView()) return null;
  const count = report?.alerts.length ?? 0;
  return <>
    <button className="btn usage-btn" type="button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
      สถิติ AI
      {(failed || count > 0) && <b role="status" aria-label={failed ? 'โหลดไม่สำเร็จ' : `แจ้งเตือน ${count} รายการ`}>{failed ? '!' : count}</b>}
    </button>
    {createPortal(<dialog className="reader usage" ref={dialog} aria-label="การใช้ Memory Hub">
      <header><strong>การใช้ Memory Hub</strong><button className="btn" onClick={() => dialog.current?.close()}>ปิด</button></header>
      <section>
        {failed ? <button className="btn" onClick={() => setAttempt(n => n + 1)}>โหลดสถิติไม่สำเร็จ · ลองอีกครั้ง</button>
          : !report ? <p role="status">กำลังโหลดสถิติ…</p> : <>
            {count > 0 && <ul>{report.alerts.map(alert => <li key={alert}>{alert}</li>)}</ul>}
            <Breakdown days={report.days} />
          </>}
      </section>
    </dialog>, document.body)}
  </>;
}
