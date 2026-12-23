'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrainStore } from '../lib/store';
import { ownerView, viewerFetch } from '../lib/viewer';
import { nodeTitle } from '../lib/format';

type Cursor = [number, string];
type Turn = { role: string; ts: string | null; text: string };
const roles: Record<string, string> = { user: 'ผู้ใช้', assistant: 'ผู้ช่วย', tool: 'เครื่องมือ', summary: 'สรุป', notice: 'แจ้งเตือน', note: 'โน้ต' };

function Transcript({ node }: { node: string }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [after, setAfter] = useState<Cursor | null>(null);
  const [next, setNext] = useState<Cursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    (async () => {
      const response = await viewerFetch('turns', { method: 'POST', body: JSON.stringify({ node, after }), signal: controller.signal });
      if (!response.ok) throw new Error('อ่านไม่สำเร็จ');
      const page: { turns: Turn[]; next: Cursor | null } = await response.json();
      if (controller.signal.aborted) return;
      setTurns(old => after ? [...old, ...page.turns] : page.turns);
      setNext(page.next);
    })().catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [node, after, attempt]);

  return <>
    {turns.map((turn, i) => <article key={i}>
      <h3>{roles[turn.role] ?? turn.role} {turn.ts && <time>{new Date(turn.ts).toLocaleString('th-TH')}</time>}</h3>
      <div className="reader__text">{turn.text}</div>
    </article>)}
    {loading ? <p role="status">กำลังอ่าน…</p> : failed ?
      <button className="btn" onClick={() => setAttempt(n => n + 1)}>อ่านไม่สำเร็จ · ลองอีกครั้ง</button> :
      next ? <button className="btn" onClick={() => setAfter(next)}>โหลดข้อความถัดไป</button> :
      <p role="status">จบรายการ · {turns.length.toLocaleString('th-TH')} ข้อความ</p>}
  </>;
}

function Reader({ node, store, close }: { node: string; store?: BrainStore; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState(node);
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(50);
  const project = store?.nodes.get(node)?.type === 'project';
  const listing = project && source === node;
  const matches = listing && store ? [...store.nodes.values()].filter(n => n.p === node &&
    nodeTitle(n, store.hubOf(n)).toLowerCase().includes(filter.trim().toLowerCase())).sort((a,b) => b.t1 - a.t1) : [];
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => { dialog.current?.scrollTo(0, 0); }, [source]);

  return <dialog ref={dialog} className="reader" aria-label="อ่านความจำฉบับเต็ม" onCancel={close}>
    <header>
      {project && !listing && <button className="btn" onClick={() => setSource(node)}>กลับ</button>}
      <strong>{listing ? 'รายการในโปรเจกต์' : 'เนื้อหาฉบับเต็ม'}</strong>
      <button className="btn" onClick={close}>ปิด</button>
    </header>
    <section>
      {listing ? <>
        <input type="search" aria-label="ค้นหาชื่อในโปรเจกต์" placeholder="ค้นหาชื่อในโปรเจกต์" value={filter}
          onChange={e => { setFilter(e.target.value); setLimit(50); }} />
        <p>{matches.length.toLocaleString('th-TH')} รายการ</p>
        {matches.slice(0, limit).map(n => <button className="reader__row" key={n.id} onClick={() => setSource(n.id)}>
          <time>{new Date(n.t1 * 1000).toLocaleString('th-TH')}</time>
          <span>{nodeTitle(n, store?.hubOf(n))}</span>
        </button>)}
        {matches.length > limit && <button className="btn" onClick={() => setLimit(n => n + 50)}>แสดงเพิ่ม</button>}
      </> : <Transcript key={source} node={source} />}
    </section>
  </dialog>;
}

export default function ReadMemory({ node, store }: { node: string; store?: BrainStore }) {
  const [open, setOpen] = useState(false);
  if (!ownerView()) return null;
  return <>
    <button type="button" className="btn read-memory" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {store?.nodes.get(node)?.type === 'project' ? 'ดูทุกรายการ' : 'อ่านฉบับเต็ม'}
    </button>
    {open && createPortal(<Reader node={node} store={store} close={() => setOpen(false)} />, document.body)}
  </>;
}
