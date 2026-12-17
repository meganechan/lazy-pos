// §LINE-1 owner settings: branches (hours, closed days), feature
// toggles, owo staff bot (bind groups / staff with one-time codes, quota).
import { useState, useEffect } from 'react'
import { api } from './api'

const DAYS = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส']
const FEATURE_LABELS = {
  line_attendance: 'เข้า/ออกงานผ่าน LINE (กลุ่มช่าง)',
  appointments: 'นัดหมาย / ตารางช่าง',
  line_booking: 'ลูกค้าจองผ่าน LINE + CRM',
  ai_call: 'AI รับสายจองคิว',
  line_notify: 'แจ้งเตือน LINE + สรุปยอดสิ้นวัน',
}
const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
// same pattern as the add-on checkboxes in App.jsx (global input/label are block, 100% wide)
const checkLabel = { display: 'flex', alignItems: 'center', gap: 10, margin: '6px 2px', color: 'var(--ink)', fontWeight: 500 }
const checkInput = { width: 'auto', margin: 0 }
const sep = { borderTop: '1px solid var(--line, #eee)', paddingTop: 10, marginTop: 10 }

function LocationEditor({ loc, flash, onSaved }) {
  const [v, setV] = useState(() => ({ ...loc, hours: { ...loc.hours }, closed_dates: [...loc.closed_dates] }))
  const [newDate, setNewDate] = useState('')
  const [busy, setBusy] = useState(false)
  const setDay = (d, patch) => setV((p) => {
    const hours = { ...p.hours }
    if (patch === null) delete hours[d]
    else hours[d] = { open: '11:00', close: null, ...hours[d], ...patch }
    return { ...p, hours }
  })
  const save = () => {
    setBusy(true)
    api.updateLocation(loc.id, {
      name: v.name, hours: v.hours, closed_dates: v.closed_dates, active: v.active,
    })
      .then(() => { flash('บันทึกสาขา ' + v.name + ' แล้ว'); onSaved() })
      .catch((e) => flash('บันทึกไม่สำเร็จ: ' + e.message))
      .finally(() => setBusy(false))
  }
  return (
    <div style={sep}>
      <label htmlFor={`loc-${loc.id}-name`}>ชื่อสาขา {loc.is_default && <span className="meta">(หลัก)</span>}</label>
      <input id={`loc-${loc.id}-name`} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
      <div className="meta" style={{ margin: '8px 0 4px' }}>เวลาเปิด (ไม่ติ๊ก = ปิดวันนั้น · เวลาปิดว่างได้)</div>
      {DAYS.map((label, d) => {
        const h = v.hours[String(d)]
        return (
          <div key={d} style={{ ...row, marginBottom: 4 }}>
            <label style={{ ...checkLabel, width: 64, margin: 0 }}>
              <input type="checkbox" style={checkInput} checked={!!h} onChange={(e) => setDay(String(d), e.target.checked ? {} : null)} /> {label}
            </label>
            {h && <>
              <input type="time" aria-label={`${label} เปิด`} style={{ width: 120 }} value={h.open} onChange={(e) => setDay(String(d), { open: e.target.value })} />
              <span>–</span>
              <input type="time" aria-label={`${label} ปิด`} style={{ width: 120 }} value={h.close || ''} onChange={(e) => setDay(String(d), { close: e.target.value || null })} />
            </>}
          </div>
        )
      })}
      <div className="meta" style={{ margin: '8px 0 4px' }}>วันหยุดพิเศษ</div>
      <div style={row}>
        {v.closed_dates.map((d) => (
          <button key={d} className="btn ghost" style={{ width: 'auto', padding: '4px 10px' }} onClick={() => setV({ ...v, closed_dates: v.closed_dates.filter((x) => x !== d) })}>{d} ✕</button>
        ))}
        <input type="date" aria-label="เพิ่มวันหยุด" style={{ width: 160 }} value={newDate} onChange={(e) => setNewDate(e.target.value)} />
        <button className="btn secondary" style={{ width: 'auto', padding: '6px 12px' }} disabled={!newDate}
          onClick={() => { setV({ ...v, closed_dates: [...new Set([...v.closed_dates, newDate])].sort() }); setNewDate('') }}>เพิ่ม</button>
      </div>
      {!loc.is_default && (
        <label style={checkLabel}><input type="checkbox" style={checkInput} checked={v.active} onChange={(e) => setV({ ...v, active: e.target.checked })} /> เปิดใช้สาขานี้</label>
      )}
      <div className="btn-row"><button className="btn" disabled={busy} onClick={save}>{busy ? 'กำลังบันทึก…' : 'บันทึกสาขา'}</button></div>
    </div>
  )
}

export default function PlatformSettings({ flash }) {
  const [p, setP] = useState(null)
  const [code, setCode] = useState(null) // { command, expires_at, label }
  const [groupLoc, setGroupLoc] = useState('')
  const [newLoc, setNewLoc] = useState('')
  const load = () => api.platform().then(setP).catch(() => flash('โหลดการตั้งค่า LINE/สาขาไม่สำเร็จ'))
  useEffect(() => { load() }, [])
  if (!p) return null

  const locName = (id) => (id ? p.locations.find((l) => l.id === id)?.name || '?' : 'ทั้งร้าน')
  const toggle = (k) => {
    const features = { ...p.features, [k]: !p.features[k] }
    setP({ ...p, features }) // optimistic; reload restores on failure
    api.updateFeatures(features).catch((e) => flash('บันทึกไม่สำเร็จ: ' + e.message)).finally(load)
  }
  const setNotify = (k) => {
    const notify = { ...p.notify, [k]: !p.notify[k] }
    setP({ ...p, notify })
    api.updateNotify(notify).catch((e) => flash('บันทึกไม่สำเร็จ: ' + e.message)).finally(load)
  }
  const makeCode = (body, label) => api.lineBindCode(body)
    .then((r) => setCode({ ...r, label })).catch((e) => flash('สร้างรหัสไม่สำเร็จ: ' + e.message))
  const addLoc = () => api.createLocation({ name: newLoc.trim() })
    .then(() => { setNewLoc(''); load() }).catch((e) => flash('เพิ่มสาขาไม่สำเร็จ: ' + e.message))
  const quota = p.staff_bot.quota

  return (
    <>
      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>ฟีเจอร์ของร้าน</h3>
        {p.feature_keys.map((k) => (
          <label key={k} style={checkLabel}>
            <input type="checkbox" style={checkInput} checked={p.features[k]} onChange={() => toggle(k)} /> {FEATURE_LABELS[k] || k}
          </label>
        ))}
        {p.features.line_notify && (
          <div style={{ marginLeft: 26 }}>
            <div className="meta">สรุปยอดส่งในกลุ่มช่างตอนคนสุดท้ายออกงาน หรือพิมพ์ "สรุปยอด"</div>
            <label style={checkLabel}>
              <input type="checkbox" style={checkInput} checked={p.notify.summary_revenue} onChange={() => setNotify('summary_revenue')} /> แสดงยอดเงินในสรุป
            </label>
            <label style={checkLabel}>
              <input type="checkbox" style={checkInput} checked={p.notify.new_ticket} onChange={() => setNotify('new_ticket')} /> แจ้งคิวใหม่ทุกบิลในกลุ่ม
            </label>
            <div className="meta">แจ้งคิวใหม่กินโควต้าข้อความ: 1 บิล = จำนวนคนในกลุ่ม</div>
          </div>
        )}
      </div>

      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>สาขา</h3>
        <div className="meta">สมาชิก/แต้มใช้ร่วมทุกสาขา · บิล คิว เข้างาน แยกตามสาขา</div>
        {p.locations.map((l) => <LocationEditor key={l.id + ':' + JSON.stringify(l)} loc={l} flash={flash} onSaved={load} />)}
        <div style={{ ...sep, ...row }}>
          <input aria-label="ชื่อสาขาใหม่" placeholder="ชื่อสาขาใหม่" style={{ flex: 1 }} value={newLoc} onChange={(e) => setNewLoc(e.target.value)} />
          <button className="btn secondary" style={{ width: 'auto' }} disabled={!newLoc.trim()} onClick={addLoc}>เพิ่มสาขา</button>
        </div>
      </div>

      <div className="card form-card">
        <h3 style={{ margin: '0 0 8px' }}>บอท LINE พนักงาน (owo)</h3>
        {!p.staff_bot.configured && <div className="meta" role="alert">ระบบยังไม่ได้ตั้งค่าบอทพนักงาน — กลุ่มจะยังไม่ได้รับข้อความ</div>}
        <div className="meta">1) เชิญบอท owo เข้ากลุ่มช่าง 2) สร้างรหัสผูกกลุ่ม แล้วพิมพ์ในกลุ่ม 3) สร้างรหัสให้ช่างแต่ละคนพิมพ์</div>
        {code && (
          <div className="card" style={{ margin: '10px 0', padding: 10 }} role="status">
            <div className="meta">{code.label} · ใช้ได้ครั้งเดียว หมดอายุ {new Date(code.expires_at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}</div>
            <div style={{ fontSize: 22, fontWeight: 700, userSelect: 'all' }}>{code.command}</div>
          </div>
        )}
        <div style={sep}>
          <div style={{ fontWeight: 600 }}>กลุ่มช่าง</div>
          {p.staff_bot.groups.length === 0 ? <div className="meta">ยังไม่มีกลุ่ม</div> : p.staff_bot.groups.map((g) => (
            <div key={g.group_id} style={{ ...row, justifyContent: 'space-between' }}>
              <span>กลุ่ม …{g.group_id.slice(-6)} · {locName(g.location_id)}</span>
              <button className="btn ghost" style={{ width: 'auto', padding: '4px 10px' }}
                onClick={() => api.unbindLineGroup(g.group_id).then(load).catch((e) => flash(e.message))}>ยกเลิกผูก</button>
            </div>
          ))}
          <div style={{ ...row, marginTop: 6 }}>
            <select aria-label="ผูกกลุ่มกับสาขา" style={{ flex: 1 }} value={groupLoc} onChange={(e) => setGroupLoc(e.target.value)}>
              <option value="">ทั้งร้าน (ช่างเลือกสาขาตอนเข้างาน)</option>
              {p.locations.filter((l) => l.active).map((l) => <option key={l.id} value={l.id}>เฉพาะ {l.name}</option>)}
            </select>
            <button className="btn secondary" style={{ width: 'auto' }}
              onClick={() => makeCode({ kind: 'group', location_id: groupLoc || null }, 'พิมพ์ในกลุ่มช่าง')}>สร้างรหัสผูกกลุ่ม</button>
          </div>
        </div>
        <div style={sep}>
          <div style={{ fontWeight: 600 }}>LINE ของช่าง</div>
          {p.staff.length === 0 ? <div className="meta">ยังไม่มีพนักงาน</div> : p.staff.map((s) => (
            <div key={s.id} style={{ ...row, justifyContent: 'space-between', margin: '4px 0' }}>
              <span>{s.name} {s.line_linked ? '✅ ผูกแล้ว' : <span className="meta">ยังไม่ผูก</span>}</span>
              {s.line_linked
                ? <button className="btn ghost" style={{ width: 'auto', padding: '4px 10px' }} onClick={() => api.unlinkStaffLine(s.id).then(load).catch((e) => flash(e.message))}>ยกเลิกผูก</button>
                : <button className="btn secondary" style={{ width: 'auto', padding: '4px 10px' }} onClick={() => makeCode({ kind: 'staff', user_id: s.id }, `ให้ ${s.name} พิมพ์ในกลุ่มหรือแชทบอท`)}>สร้างรหัส</button>}
            </div>
          ))}
        </div>
        <div className="meta" style={sep}>โควต้าข้อความบอท (ใช้ร่วมทุกร้าน) เดือน {quota.month}: <span className="tnum">{quota.recipients}/{quota.limit}</span></div>
      </div>
    </>
  )
}
