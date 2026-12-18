// §CRM-1 customer LINE booking + CRM UI.
// Appointments: day list on the queue tab (iPad) — confirm/reject requests, cancel.
// CrmSettings: owner — shop's own LINE OA, booking mode per branch, points, promotions.
import { useState, useEffect } from 'react'
import { api } from './api'

const STATUS = { pending: 'รอยืนยัน', confirmed: 'ยืนยันแล้ว', rejected: 'ปฏิเสธ', expired: 'หมดเวลา', cancelled: 'ยกเลิก' }
const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
const sep = { borderTop: '1px solid var(--line, #eee)', paddingTop: 10, marginTop: 10 }
const small = { width: 'auto', padding: '4px 10px' }
const bkkToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date())
const hm = (d) => new Date(d).toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' })

export function Appointments({ flash }) {
  const [date, setDate] = useState(bkkToday)
  const [list, setList] = useState(null)
  const [busy, setBusy] = useState(false)
  const [techs, setTechs] = useState({}) // location_id → bookable technicians
  const [pickTech, setPickTech] = useState({}) // appointment id → chosen technician
  const load = () => api.appointments(date).then(setList).catch(() => setList([]))
  useEffect(() => { api.appointmentTechnicians().then(setTechs).catch(() => {}) }, [])
  useEffect(() => { load(); const iv = setInterval(load, 30000); return () => clearInterval(iv) }, [date])
  const act = (id, action, body) => {
    setBusy(true)
    api.appointmentAction(id, action, body)
      .then(() => flash(action === 'confirm' ? 'ยืนยันนัดแล้ว' : action === 'reject' ? 'ปฏิเสธนัดแล้ว' : 'ยกเลิกนัดแล้ว'))
      .catch((e) => flash({ expired: 'หมดเวลาแล้ว', already_decided: 'มีคนตอบไปแล้ว', busy: 'ช่างคนนี้มีคิวเวลานั้นแล้ว เลือกคนอื่น',
        not_technician: 'เลือกช่างที่รับจองสาขานี้' }[e.body?.error] || e.message))
      .finally(() => { setBusy(false); load() })
  }
  return (
    <>
      <div className="section-title" style={{ ...row, justifyContent: 'space-between' }}>
        <span>นัดหมาย</span>
        <input type="date" aria-label="วันที่นัด" style={{ width: 'auto' }} value={date} onChange={(e) => setDate(e.target.value || bkkToday())} />
      </div>
      {list && list.length === 0 && <div className="meta" style={{ margin: '0 4px 12px' }}>ไม่มีนัด</div>}
      {(list || []).map((a) => (
        <div className="li" key={a.id} style={{ opacity: ['pending', 'confirmed'].includes(a.status) ? 1 : 0.55 }}>
          <div className="grow">
            <div className="name">{hm(a.starts_at)}–{hm(a.ends_at)} · {a.customer_name || '-'}</div>
            <div className="meta">
              #{a.id} {a.service_name} · {a.staff_name || "ยังไม่ระบุช่าง"} · {a.location_name}
              {a.customer_phone ? ` · ${a.customer_phone}` : ''} · {STATUS[a.status]}
              {a.status === 'pending' && a.expires_at ? ` (ตอบก่อน ${hm(a.expires_at)})` : ''}
            </div>
          </div>
          {a.status === 'pending' && <>
            {!a.staff_user_id && (
              <select aria-label={`ช่างที่รับ #${a.id}`} style={{ width: 'auto' }} value={pickTech[a.id] || ''}
                onChange={(e) => setPickTech({ ...pickTech, [a.id]: e.target.value })}>
                <option value="">เลือกช่างที่รับ</option>
                {(techs[a.location_id] || []).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            )}
            <button className="btn" style={small} disabled={busy || (!a.staff_user_id && !pickTech[a.id])}
              onClick={() => act(a.id, 'confirm', a.staff_user_id ? undefined : { staff_user_id: Number(pickTech[a.id]) })}>ยืนยัน</button>
            <button className="btn ghost" style={small} disabled={busy} onClick={() => act(a.id, 'reject')}>ปฏิเสธ</button>
          </>}
          {a.status === 'confirmed' && (
            <button className="btn ghost" style={small} disabled={busy} onClick={() => window.confirm(`ยกเลิกนัด #${a.id}?`) && act(a.id, 'cancel')}>ยกเลิก</button>
          )}
        </div>
      ))}
    </>
  )
}

export function CrmSettings({ flash }) {
  const [p, setP] = useState(null)
  const [s, setS] = useState(null)
  const [cred, setCred] = useState({ channel_id: '', channel_secret: '', access_token: '' })
  const [promo, setPromo] = useState({ text: '', service_id: '', within_days: '' })
  // One key per composed promotion: a double click or a retry after a failed
  // send reuses it, so nobody gets the same promotion twice. New text = new key.
  const [promoKey, setPromoKey] = useState(() => crypto.randomUUID())
  const changed = () => { setAudience(null); setPromoKey(crypto.randomUUID()) }
  const [audience, setAudience] = useState(null)
  const [services, setServices] = useState([])
  const load = () => Promise.all([api.platform(), api.bookingSettings()]).then(([pp, ss]) => {
    setP(pp); setS(ss); setCred((c) => ({ ...c, channel_id: pp.customer_line.channel_id || '' }))
  }).catch((e) => flash(e.message))
  useEffect(() => { load(); api.services().then(setServices).catch(() => {}) }, [])
  if (!p || !s) return null

  const saveCred = () => api.updateCustomerLine(cred)
    .then(() => { flash('บันทึก LINE OA ร้านแล้ว'); setCred({ ...cred, channel_secret: '', access_token: '' }); load() })
    .catch((e) => flash(e.status === 503 ? 'เซิร์ฟเวอร์ยังไม่ได้ตั้งกุญแจเข้ารหัส (SETTINGS_ENC_KEY)' : e.message))
  const saveBooking = () => api.updateBookingSettings({ baht_per_point: Number(s.baht_per_point), locations: s.locations })
    .then(() => { flash('บันทึกการจองแล้ว'); load() }).catch((e) => flash(e.message))
  const setLoc = (id, patch) => setS({ ...s, locations: s.locations.map((l) => (l.location_id === id ? { ...l, ...patch } : l)) })
  const promoBody = (dry) => ({
    text: promo.text, dry_run: dry, idempotency_key: promoKey,
    ...(promo.service_id ? { service_id: Number(promo.service_id), within_days: Number(promo.within_days) || undefined } : {}),
  })
  const countPromo = () => api.crmPush(promoBody(true)).then((r) => setAudience(r.recipients)).catch((e) => flash(e.message))
  const sendPromo = () => window.confirm(`ส่งถึง ${audience} คน (นับโควต้า LINE ของร้านตามจำนวนคน)?`) &&
    api.crmPush(promoBody(false)).then((r) => { flash(`ส่งแล้ว ${r.sent} คน`); changed() })
      .catch((e) => flash(e.status === 502 ? `ส่งได้บางส่วน (${e.body?.sent ?? 0} คน) — กดส่งอีกครั้ง จะไม่ซ้ำคนเดิม` : e.message))
  const cl = p.customer_line

  return (
    <>
      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>LINE OA ของร้าน (ลูกค้า: จองคิว / แต้ม)</h3>
        {!p.features.line_booking && <div className="meta" role="alert">ฟีเจอร์ "ลูกค้าจองผ่าน LINE + CRM" ยังปิดอยู่ — บอทจะไม่ตอบลูกค้า</div>}
        <div className="meta">Webhook URL: <span style={{ userSelect: 'all' }}>{window.location.origin}{cl.webhook_path}</span></div>
        <div className="meta">Secret: {cl.has_secret ? 'ตั้งแล้ว' : 'ยังไม่ตั้ง'} · Access token: {cl.has_token ? 'ตั้งแล้ว' : 'ยังไม่ตั้ง'} (เว้นว่าง = ใช้ค่าเดิม)</div>
        <label htmlFor="cl-id">Channel ID</label>
        <input id="cl-id" value={cred.channel_id} onChange={(e) => setCred({ ...cred, channel_id: e.target.value })} />
        <label htmlFor="cl-secret">Channel secret</label>
        <input id="cl-secret" type="password" autoComplete="off" value={cred.channel_secret} onChange={(e) => setCred({ ...cred, channel_secret: e.target.value })} />
        <label htmlFor="cl-token">Channel access token</label>
        <input id="cl-token" type="password" autoComplete="off" value={cred.access_token} onChange={(e) => setCred({ ...cred, access_token: e.target.value })} />
        <button className="btn secondary" style={{ marginTop: 8 }} onClick={saveCred}>บันทึก LINE OA</button>
      </div>

      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>การจองผ่าน LINE</h3>
        {s.locations.map((l) => (
          <div key={l.location_id} style={{ ...row, margin: '6px 0' }}>
            <span style={{ minWidth: 90, fontWeight: 600 }}>{l.name}</span>
            <select aria-label={`โหมดจอง ${l.name}`} style={{ width: 'auto' }} value={l.mode} onChange={(e) => setLoc(l.location_id, { mode: e.target.value })}>
              <option value="direct">จองตรงตามช่องเวลา</option>
              <option value="approval">รอช่างอนุมัติในกลุ่ม</option>
            </select>
            {l.mode === 'approval' && <>
              <input type="number" min="5" max="1440" aria-label={`หมดอายุ (นาที) ${l.name}`} style={{ width: 90 }} value={l.approval_minutes}
                onChange={(e) => setLoc(l.location_id, { approval_minutes: Number(e.target.value) })} /> <span className="meta">นาที</span>
            </>}
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, margin: 0, fontWeight: 500 }}>
              <input type="checkbox" style={{ width: 'auto', margin: 0 }} checked={l.mode === 'approval' || l.notify_staff}
                disabled={l.mode === 'approval'} onChange={(e) => setLoc(l.location_id, { notify_staff: e.target.checked })} />
              แจ้งกลุ่มช่างเมื่อจอง/ยกเลิก
            </label>
            <div style={{ ...row, width: '100%' }}>
              <span className="meta">ช่างที่รับจองสาขานี้ (ไม่เลือก = ทุกคน):</span>
              {s.staff.map((u) => (
                <label key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 4, margin: 0, fontWeight: 500 }}>
                  <input type="checkbox" style={{ width: 'auto', margin: 0 }} checked={l.staff_ids.includes(u.id)}
                    onChange={(e) => setLoc(l.location_id, { staff_ids: e.target.checked ? [...l.staff_ids, u.id] : l.staff_ids.filter((x) => x !== u.id) })} /> {u.name}
                </label>
              ))}
            </div>
          </div>
        ))}
        <div className="meta">แจ้งกลุ่มช่างนับโควต้าบอท owo (ใช้ร่วมทุกร้าน 300/เดือน) ตามจำนวนคนในกลุ่ม ต่อ 1 ข้อความ</div>
        <div style={{ ...row, ...sep }}>
          <label htmlFor="bpp" style={{ margin: 0 }}>ทุกกี่บาทได้ 1 แต้ม</label>
          <input id="bpp" type="number" min="1" style={{ width: 110 }} value={s.baht_per_point} onChange={(e) => setS({ ...s, baht_per_point: e.target.value })} />
        </div>
        <button className="btn secondary" style={{ marginTop: 8 }} onClick={saveBooking}>บันทึกการจอง</button>
      </div>

      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>ส่งโปรโมชันทาง LINE</h3>
        <div className="meta">ส่งเฉพาะลูกค้าที่ยินยอมรับข่าวสาร · นับโควต้า push ของ OA ร้านตามจำนวนคน</div>
        <label htmlFor="promo-text">ข้อความ</label>
        <textarea id="promo-text" rows={3} maxLength={2000} value={promo.text} onChange={(e) => { setPromo({ ...promo, text: e.target.value }); changed() }} />
        <div style={{ ...row, marginTop: 6 }}>
          <select aria-label="เคยใช้บริการ" style={{ flex: 1 }} value={promo.service_id} onChange={(e) => { setPromo({ ...promo, service_id: e.target.value }); changed() }}>
            <option value="">ลูกค้าทุกคน (ที่ยินยอม)</option>
            {services.map((sv) => <option key={sv.id} value={sv.id}>เคยใช้ {sv.name}</option>)}
          </select>
          {promo.service_id && <input type="number" min="1" placeholder="ภายในกี่วัน" aria-label="ภายในกี่วัน" style={{ width: 120 }}
            value={promo.within_days} onChange={(e) => { setPromo({ ...promo, within_days: e.target.value }); changed() }} />}
        </div>
        <div style={{ ...row, marginTop: 8 }}>
          <button className="btn ghost" style={{ width: 'auto' }} disabled={!promo.text.trim()} onClick={countPromo}>นับผู้รับ</button>
          {audience != null && <span className="meta">{audience} คน</span>}
          <button className="btn secondary" style={{ width: 'auto' }} disabled={!audience} onClick={sendPromo}>ส่ง</button>
        </div>
      </div>
    </>
  )
}
